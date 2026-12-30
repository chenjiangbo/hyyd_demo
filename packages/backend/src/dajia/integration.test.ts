import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import cookie from '@fastify/cookie'
import fastify from 'fastify'
import mysql from 'mysql2/promise'
import { createShanghaiPrismaClient } from '../db/shanghaiPrisma.js'
import { createHuanyuOrderOnMysql } from '../huanyuMysqlPush.js'
import { createDajiaAbiOrderWriter } from './abiOrder.js'
import { syncDajiaAbiOrder } from './abiStatus.js'
import { processDajiaCallback } from './callback.js'
import { createDajiaRemote } from './mysql.js'
import { DAJIA_H5_API, DAJIA_LINK, DAJIA_SYNC, DajiaError, digest, preferredTimeMinFor, shanghaiString, type Credentials } from './protocol.js'
import { registerDajiaAdminRoutes, registerDajiaRoutes } from './routes.js'

const pg = process.env.DAJIA_TEST_POSTGRES_URL
const mysqlUrl = process.env.DAJIA_TEST_MYSQL_URL

test('大家养老意向时间按北京时间和服务项计算最早可选日期', () => {
  const beforeMidnight = new Date('2026-12-22T15:59:59Z')
  const afterMidnight = new Date('2026-12-22T16:00:00Z')
  const cases = [
    ['DBX11061004', '30', '31'],
    ['DBX11061005', '30', '31'],
    ['DBX11061007', '30', '31'],
    ['DBX04011001', '26', '27'],
    ['DBX11081002', '24', '25'],
    ['DBX10051004', '27', '28']
  ]
  for (const [code, earlyDay, lateDay] of cases) {
    assert.equal(preferredTimeMinFor(code, beforeMidnight), `2026-12-${earlyDay}T00:00:00`)
    assert.equal(preferredTimeMinFor(code, afterMidnight), `2026-12-${lateDay}T00:00:00`)
  }
})

test('大家养老报备、双库确认、一次性链接和申请额度', { skip: !pg || !mysqlUrl }, async () => {
  assert.equal(new URL(pg!).hostname, '127.0.0.1')
  assert.equal(new URL(mysqlUrl!).hostname, '127.0.0.1')
  process.env.DATABASE_URL = pg
  const credentials: Credentials = {
    accessKey: 'dajia-test', aesKey: randomBytes(16), signKey: randomBytes(32)
  }
  Object.assign(process.env, {
    DAJIA_ACCESS_KEY: credentials.accessKey, DAJIA_AES_KEY: credentials.aesKey.toString('hex'),
    DAJIA_SIGNING_KEY: credentials.signKey.toString('hex'),
    DAJIA_H5_ORIGIN: 'http://localhost:5175', NODE_ENV: 'test'
  })

  const prisma = createShanghaiPrismaClient()
  let applicationNoCollision: string | undefined
  let discardedApplicationNo: string | undefined
  prisma.$use((params, next) => {
    if (params.model === 'DajiaApplication' && params.action === 'create' && applicationNoCollision) {
      discardedApplicationNo = params.args.data.applicationNo
      params.args.data.applicationNo = applicationNoCollision
      applicationNoCollision = undefined
    }
    return next(params)
  })
  const app = fastify()
  const mysqlAddress = new URL(mysqlUrl!)
  const remote = createDajiaRemote({
    remoteDictDbHost: mysqlAddress.hostname, remoteDictDbPort: mysqlAddress.port || '3306',
    remoteDictDbName: decodeURIComponent(mysqlAddress.pathname.slice(1)),
    remoteDictDbUser: decodeURIComponent(mysqlAddress.username),
    remoteDictDbPassword: decodeURIComponent(mysqlAddress.password)
  })
  const mysqlRead = mysql.createPool(mysqlUrl!)
  let timeoutOnce = false
  let loseAbiConfirmationOnce = false
  let rejectAbiInsertOnce = false
  let abiInsertAttempts = 0
  let removeCredentialFixture = false
  const writeAbiOrder = createDajiaAbiOrderWriter({
    connect: () => mysqlRead.getConnection(),
    findChannel: async id => ['0012', '0099'].includes(id) ? { id, name: '测试渠道 ' + id } : null,
    listProducts: async () => [{
      id: '0012001', name: '预约挂号', internalLevelOne: '', internalLevelTwo: '', price: '88.00'
    }],
    insert: async (row, db) => {
      abiInsertAttempts++
      if (rejectAbiInsertOnce) {
        rejectAbiInsertOnce = false
        throw Object.assign(new Error('测试：MySQL 尚未写入订单'), { code: 'ER_LOCK_DEADLOCK' })
      }
      await createHuanyuOrderOnMysql(row, db)
      if (loseAbiConfirmationOnce) {
        loseAbiConfirmationOnce = false
        throw Object.assign(new Error('测试：MySQL 已落库但响应超时'), { code: 'ETIMEDOUT' })
      }
    }
  })
  const write = async (...args: Parameters<typeof remote.write>) => {
    if (timeoutOnce) {
      timeoutOnce = false
      return args[1].step('mysql_connect', () => { throw new DajiaError('504', 'MYSQL_CONNECT_TIMEOUT') })
    }
    return remote.write(...args)
  }

  function request(path: string, body: unknown) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-128-gcm', credentials.aesKey, iv)
    const params = Buffer.concat([iv, cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]).toString('base64')
    const noncestr = randomBytes(5).toString('hex')
    const timestamp = Date.now().toString()
    const text = ['POST', path, credentials.accessKey, timestamp, noncestr, params].join('\n')
    const signature = createHmac('sha256', credentials.signKey).update(text).digest('base64')
    return { method: 'POST' as const, url: path, headers: { accessKey: credentials.accessKey, timestamp, noncestr, signature }, payload: { params } }
  }

  try {
    const [existingSettings] = await prisma.$queryRaw<Array<{ found: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM sys_settings WHERE key = 'dajia_pension_credentials') AS found
    `
    assert.equal(existingSettings.found, false, '使用未配置密钥的独立测试库')
    await app.register(cookie)
    registerDajiaRoutes(app, prisma, { ...remote, write }, writeAbiOrder)
    registerDajiaAdminRoutes(app, prisma)
    const report = {
      rightsNo: randomUUID(), packageCode: 'QYCP001003', status: 1,
      serviceStartTime: shanghaiString(new Date(Date.now() - 60_000)).slice(0, 19),
      serviceEndTime: shanghaiString(new Date(Date.now() + 3600_000)).slice(0, 19),
      idCardType: '1', idCardNo: 'E00000000', name: '测试客户', phone: '13800000000'
    }
    const beforeInitialInvalid = await prisma.$queryRaw`SELECT last_value, is_called FROM dajia_pension_pcc_seq`
    for (const payload of [{ ...report, status: 0 }, { rightsNo: report.rightsNo, status: 0 }]) {
      const invalid = await app.inject(request(DAJIA_SYNC, payload))
      assert.equal(invalid.statusCode, 200)
      assert.deepEqual(invalid.json(), { code: '404', message: '权益不存在，无法办理失效', data: null })
    }
    for (const name of [undefined, null, '', '  ']) {
      const missingName = await app.inject(request(DAJIA_SYNC, { ...report, name }))
      assert.equal(missingName.json().code, '400', missingName.body)
    }
    const legacyReport = await app.inject(request(DAJIA_SYNC, {
      ...report, rightsNo: undefined, thirdUniqueId: report.rightsNo
    }))
    assert.equal(legacyReport.json().code, '400', legacyReport.body)
    assert.equal(await prisma.dajiaRight.count({ where: { thirdUniqueId: report.rightsNo } }), 0)
    assert.deepEqual(await prisma.$queryRaw`SELECT last_value, is_called FROM dajia_pension_pcc_seq`, beforeInitialInvalid)
    const [invalidRemoteRows] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT pcc_id FROM dajia_pension_rights WHERE third_unique_id = ?', [report.rightsNo])
    assert.equal(invalidRemoteRows.length, 0)

    const first = request(DAJIA_SYNC, report)
    const wrongSignature = 'A'.repeat(43) + '='
    const rejected = await app.inject({ ...first, headers: { ...first.headers, signature: wrongSignature } })
    assert.equal(rejected.json().code, '300')
    const rejectedAudit = await prisma.dajiaAudit.findFirstOrThrow({
      where: { event: 'RIGHTS_SYNC', code: '300', requestData: { path: ['authHeaders', 'noncestr'], equals: first.headers.noncestr } }
    })
    assert.deepEqual((rejectedAudit.requestData as { authHeaders: unknown }).authHeaders, {
      accessKey: first.headers.accessKey, timestamp: first.headers.timestamp, noncestr: first.headers.noncestr,
      signature: wrongSignature
    })

    const invalidLink = request(DAJIA_LINK, {})
    const invalidLinkResponse = await app.inject({
      ...invalidLink, headers: { noncestr: invalidLink.headers.noncestr, timestamp: invalidLink.headers.timestamp, signature: 'bad' }
    })
    assert.equal(invalidLinkResponse.json().code, '300')
    const invalidLinkAudit = await prisma.dajiaAudit.findFirstOrThrow({
      where: { event: 'H5_LINK', code: '300', requestData: { path: ['authHeaders', 'noncestr'], equals: invalidLink.headers.noncestr } }
    })
    assert.deepEqual((invalidLinkAudit.requestData as { authHeaders: unknown }).authHeaders, {
      accessKey: '未传', timestamp: invalidLink.headers.timestamp, noncestr: invalidLink.headers.noncestr, signature: 'bad'
    })

    timeoutOnce = true
    const timedOut = await app.inject(first)
    assert.deepEqual(timedOut.json(), { code: '504', message: '报备处理超时，请稍后重试', data: null })
    const local = await prisma.dajiaRight.findUniqueOrThrow({ where: { thirdUniqueId: report.rightsNo } })
    assert.equal(local.syncedRevision, 0n)
    assert.equal(local.nextSyncAt, null)
    const [beforeRetry] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT pcc_id FROM dajia_pension_rights WHERE third_unique_id = ?', [report.rightsNo])
    assert.equal(beforeRetry.length, 0)
    assert.equal((await app.inject(first)).json().code, '300')
    const retry = await app.inject(request(DAJIA_SYNC, report))
    assert.equal(retry.json().code, '200', retry.body)
    assert.deepEqual(retry.json().data, { pccId: local.pccId, rightsNo: report.rightsNo })
    const duplicateReport = await app.inject(request(DAJIA_SYNC, report))
    assert.deepEqual(duplicateReport.json(), retry.json())
    assert.equal((await prisma.dajiaRight.findUniqueOrThrow({ where: { id: local.id } })).revision, 1n)
    assert.match(local.pccId, /^PCC[0-9]{16}$/)
    const [remoteRows] = await mysqlRead.query<mysql.RowDataPacket[]>('SELECT * FROM dajia_pension_rights WHERE third_unique_id = ?', [report.rightsNo])
    assert.equal(remoteRows[0]?.pcc_id, local.pccId)
    assert.equal(local.idCardNo, report.idCardNo)
    assert.equal(remoteRows[0]?.id_card_no, report.idCardNo)
    assert.equal(remoteRows[0]?.customer_name, report.name)
    assert.equal(remoteRows[0]?.customer_phone, report.phone)
    assert.equal((await app.inject(request(DAJIA_SYNC, { rightsNo: report.rightsNo, name: null, phone: null }))).json().code, '409')
    const conflictAudit = await prisma.dajiaAudit.findFirstOrThrow({
      where: { thirdUniqueId: report.rightsNo, code: '409' }, orderBy: { id: 'desc' }
    })
    const conflictStep = (conflictAudit.steps as Array<{ reason?: string; conflictFields?: string[] }>)
      .find(step => step.reason === 'IMMUTABLE_FIELD_MISMATCH')
    assert.deepEqual(conflictStep?.conflictFields, ['name', 'phone'])

    const remoteLock = await mysqlRead.getConnection()
    const extension = {
      rightsNo: report.rightsNo, serviceEndTime: shanghaiString(new Date(Date.now() + 7200_000)).slice(0, 19)
    }
    try {
      await remoteLock.beginTransaction()
      await remoteLock.query('SELECT revision FROM dajia_pension_rights WHERE third_unique_id = ? FOR UPDATE', [report.rightsNo])
      const blocked = await app.inject(request(DAJIA_SYNC, extension))
      assert.equal(blocked.json().code, '504', blocked.body)
      const pending = await prisma.dajiaRight.findUniqueOrThrow({ where: { thirdUniqueId: report.rightsNo } })
      assert.equal(pending.revision, 2n)
      assert.equal(pending.syncedRevision, 1n)
      assert.equal(pending.nextSyncAt, null)
    } finally {
      await remoteLock.rollback()
      remoteLock.release()
    }
    const repaired = await app.inject(request(DAJIA_SYNC, extension))
    assert.equal(repaired.json().code, '200', repaired.body)
    assert.equal(repaired.json().data.pccId, local.pccId)
    const [updatedRemote] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT pcc_id, revision, customer_name, customer_phone FROM dajia_pension_rights WHERE third_unique_id = ?',
      [report.rightsNo])
    assert.equal(updatedRemote.length, 1)
    assert.equal(String(updatedRemote[0]?.revision), '2')
    assert.equal(updatedRemote[0]?.pcc_id, local.pccId)
    assert.equal(updatedRemote[0]?.customer_name, report.name)
    assert.equal(updatedRemote[0]?.customer_phone, report.phone)

    const linkRequest = {
      rightsNo: report.rightsNo, packageCode: report.packageCode,
      idCardNo: report.idCardNo, idCardType: 1, serviceCode: 'DBX11061005'
    }
    for (const [overrides, code] of [
      [{ idCardNo: undefined }, '400'],
      [{ idCardType: undefined }, '400'],
      [{ idCardNo: undefined, idCardType: undefined, customerId: 'a'.repeat(32) }, '400'],
      [{ idCardNo: 'E00000001' }, '403'],
      [{ idCardType: '0' }, '403'],
      [{ serviceCode: 'DBX10051004' }, '403']
    ] as const) {
      const result = await app.inject(request(DAJIA_LINK, { ...linkRequest, ...overrides }))
      assert.equal(result.json().code, code, result.body)
    }
    const issue = async (input = linkRequest) => {
      const beforeRequest = Date.now()
      const result = await app.inject(request(DAJIA_LINK, input))
      assert.equal(result.json().code, '200', result.body)
      const { url, expiresAt } = result.json().data
      assert.match(expiresAt, /^\d{13}$/)
      assert.ok(Number(expiresAt) >= beforeRequest + 5 * 60_000)
      assert.ok(Number(expiresAt) <= Date.now() + 5 * 60_000)
      return new URL(url).searchParams.get('ticket')!
    }
    const origin = 'http://localhost:5175'
    const exchange = (ticket: string) => app.inject({
      method: 'POST', url: DAJIA_H5_API + '/exchange', payload: { ticket }, headers: { origin }
    })
    const ticket1 = await issue()
    const ticket2 = await issue()
    assert.equal(await prisma.dajiaApplication.count({ where: { rightId: local.id } }), 0)
    const [one, two] = await Promise.all([exchange(ticket1), exchange(ticket1)])
    assert.deepEqual([one.statusCode, two.statusCode].sort(), [200, 410])
    const opened = one.statusCode === 200 ? one : two
    assert.equal(opened.cookies[0].maxAge, 3600)
    const redeemed = await prisma.dajiaTicket.findUniqueOrThrow({ where: { id: digest(ticket1) } })
    const liveSession = await prisma.dajiaSession.findUniqueOrThrow({ where: { id: digest(opened.cookies[0].value) } })
    assert.equal(liveSession.expiresAt.getTime() - redeemed.redeemedAt!.getTime(), 60 * 60_000)
    const issued = await prisma.dajiaAudit.findMany({
      where: { thirdUniqueId: report.rightsNo, event: 'H5_LINK', code: '200' }, orderBy: { id: 'asc' }
    })
    const linkId = (issued[0].requestData as { linkId: string }).linkId
    assert.match(linkId, /^DL-[a-f0-9]{32}$/)
    assert.notEqual(linkId, (issued[1].requestData as { linkId: string }).linkId)
    const linked = await app.inject('/api/v1/admin/dajia-pension/logs?linkId=' + linkId)
    assert.equal(linked.statusCode, 200, linked.body)
    assert.deepEqual(linked.json().data.map((row: { event: string; code: string }) => row.event + ':' + row.code).sort(),
      ['H5_EXCHANGE:200', 'H5_EXCHANGE:410', 'H5_LINK:200'])
    assert.equal(linked.body.includes(ticket1), false)
    const opened2 = await exchange(ticket2)
    assert.equal(opened2.statusCode, 200, opened2.body)
    const expiredTicket = await issue()
    await prisma.dajiaTicket.update({ where: { id: digest(expiredTicket) }, data: { expiresAt: new Date(Date.now() - 1000) } })
    assert.equal((await exchange(expiredTicket)).statusCode, 410)
    const cookieOf = (value: typeof one) => value.cookies[0].name + '=' + value.cookies[0].value
    const cookie1 = cookieOf(opened)
    const cookie2 = cookieOf(opened2)
    const form = async (cookieValue: string) => {
      const response = await app.inject({ url: DAJIA_H5_API + '/session', headers: { cookie: cookieValue } })
      assert.equal(response.statusCode, 200, response.body)
      return response.json().data
    }
    const form1 = await form(cookie1)
    const form2 = await form(cookie2)
    assert.equal(form1.name, report.name)
    assert.equal(form1.idCardType, '护照')
    assert.equal(form1.idCardNo, report.idCardNo)
    await prisma.dajiaTicket.update({ where: { id: digest(ticket1) }, data: { expiresAt: new Date(Date.now() - 1000) } })
    assert.equal((await form(cookie1)).sessionRef, form1.sessionRef)
    const description = '测试疾病描述'
    const submit = (cookieValue: string, sessionRef: string, diseaseDescription = description, name?: string) => app.inject({
      method: 'POST', url: DAJIA_H5_API + '/applications', headers: { cookie: cookieValue, origin },
      payload: { sessionRef, name, phone: report.phone, diseaseDescription }
    })
    const missingDescription = await submit(cookie1, form1.sessionRef, '  ')
    assert.equal(missingDescription.statusCode, 400, missingDescription.body)
    assert.equal(missingDescription.json().message, '请填写疾病描述')
    assert.equal(await prisma.dajiaApplication.count({ where: { rightId: local.id } }), 0)
    const [application1, application2] = await Promise.all([
      submit(cookie1, form1.sessionRef, description, '前端另传的姓名'),
      submit(cookie2, form2.sessionRef, description, '前端另传的姓名')
    ])
    assert.deepEqual([application1.statusCode, application2.statusCode].sort(), [200, 403])
    const winner = application1.statusCode === 200
    const placed = winner ? application1 : application2
    const storedApplication = await prisma.dajiaApplication.findUniqueOrThrow({ where: { id: placed.json().data.applicationId } })
    const applicationNo = placed.json().data.applicationNo
    assert.match(applicationNo, /^DJYL-\d{8}-[0-9A-HJKMNP-TV-Z]{8}$/)
    assert.equal(applicationNo, storedApplication.applicationNo)
    const receivedOrderNo = storedApplication.abiOrderNo
    assert.ok(receivedOrderNo)
    assert.match(receivedOrderNo, /^HYYD\d{16}$/)
    assert.equal(placed.json().data.abiOrderNo, receivedOrderNo)
    const submittedForm = await form(winner ? cookie1 : cookie2)
    assert.equal(submittedForm.serviceName, '预约挂号')
    assert.equal(submittedForm.abiOrderNo, receivedOrderNo)
    assert.equal(submittedForm.applicationNo, applicationNo)
    assert.equal(storedApplication.contactName, report.name)
    assert.equal(storedApplication.contactPhone, report.phone)
    assert.equal(storedApplication.idCardType, '护照')
    assert.equal(storedApplication.idCardNo, report.idCardNo)
    assert.equal(storedApplication.diseaseDescription, description)
    assert.ok(storedApplication.abiConfirmedAt)
    const repeated = await submit(winner ? cookie1 : cookie2, winner ? form1.sessionRef : form2.sessionRef)
    assert.deepEqual(repeated.json(), placed.json())
    const exhausted = await app.inject(request(DAJIA_LINK, linkRequest))
    assert.equal(exhausted.json().code, '403')
    const changeStatus = (id: string, status: string) => app.inject({
      method: 'PUT', url: '/api/v1/admin/dajia-pension/applications/' + id + '/status', payload: { status }
    })
    await mysqlRead.execute("UPDATE HY_FACT_DDCX_NEW SET DD_state = '无责取消' WHERE DDBH = ?", [receivedOrderNo])
    await Promise.all([
      syncDajiaAbiOrder(prisma, app.log, receivedOrderNo, 'ABI_REPORT', mysqlRead),
      syncDajiaAbiOrder(prisma, app.log, receivedOrderNo, 'PET_FILL', mysqlRead)
    ])
    assert.equal((await prisma.dajiaApplication.findUniqueOrThrow({ where: { id: storedApplication.id } })).status, 'CANCEL')
    const cancelled = await changeStatus(placed.json().data.applicationId, 'CANCEL')
    assert.equal(cancelled.json().code, '200', cancelled.body)
    assert.equal(cancelled.json().data.status, 'CANCEL')
    await issue()
    const accepted = await submit(winner ? cookie2 : cookie1, winner ? form2.sessionRef : form1.sessionRef)
    assert.equal(accepted.statusCode, 200, accepted.body)
    const acceptedOrderNo = accepted.json().data.abiOrderNo
    await mysqlRead.execute("UPDATE HY_FACT_DDCX_NEW SET DD_state = '爽约(80%)' WHERE DDBH = ?", [acceptedOrderNo])
    await syncDajiaAbiOrder(prisma, app.log, acceptedOrderNo, 'PET_FILL', mysqlRead)
    assert.equal((await prisma.dajiaApplication.findUniqueOrThrow({ where: { abiOrderNo: acceptedOrderNo } })).status, 'ABNORMAL_CANCEL')
    const abnormallyCancelled = await changeStatus(accepted.json().data.applicationId, 'ABNORMAL_CANCEL')
    assert.equal(abnormallyCancelled.json().code, '200', abnormallyCancelled.body)
    assert.equal(abnormallyCancelled.json().data.status, 'ABNORMAL_CANCEL')
    assert.equal((await app.inject(request(DAJIA_LINK, linkRequest))).json().code, '403')

    const twoUseReport = { ...report, rightsNo: randomUUID(), packageCode: 'QYCP001004' }
    const twoUseLink = { ...linkRequest, rightsNo: twoUseReport.rightsNo, packageCode: twoUseReport.packageCode }
    assert.equal((await app.inject(request(DAJIA_SYNC, twoUseReport))).json().code, '200')
    let completedOrderNo = ''
    for (let use = 0; use < 2; use++) {
      const opened = await exchange(await issue(twoUseLink))
      assert.equal(opened.statusCode, 200, opened.body)
      const sessionCookie = cookieOf(opened)
      const result = await submit(sessionCookie, (await form(sessionCookie)).sessionRef)
      assert.equal(result.statusCode, 200)
      completedOrderNo = result.json().data.abiOrderNo
    }
    assert.equal((await app.inject(request(DAJIA_LINK, twoUseLink))).json().code, '403')
    await mysqlRead.execute("UPDATE HY_FACT_DDCX_NEW SET DD_state = '已完成' WHERE DDBH = ?", [completedOrderNo])
    await syncDajiaAbiOrder(prisma, app.log, completedOrderNo, 'ABI_REPORT', mysqlRead)
    const incomplete = await prisma.dajiaApplication.findUniqueOrThrow({ where: { abiOrderNo: completedOrderNo } })
    assert.equal(incomplete.status, 'SUBMITTED')
    await mysqlRead.execute('INSERT INTO fact_hy_pzrxx (DDBH, PZR, BBQ_FW, ZJ, xtsj) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)', [
      completedOrderNo, '', '20261218 16:30:00', completedOrderNo + '1', '1',
      completedOrderNo, '', '20261219 08:00:00', completedOrderNo + '2', '2'
    ])
    await syncDajiaAbiOrder(prisma, app.log, completedOrderNo, 'PET_FILL', mysqlRead)
    assert.equal((await prisma.dajiaApplication.findUniqueOrThrow({ where: { id: incomplete.id } })).status, 'CONSUMED')
    const [completedTask] = await prisma.$queryRaw<Array<{ usedDate: string }>>`
      SELECT used_date::text AS "usedDate" FROM dajia_pension_callback_jobs
      WHERE application_id = ${incomplete.id}::uuid AND event_status = 'CONSUMED'
    `
    assert.equal(completedTask.usedDate, '2026-12-19')

    const recoveredReport = { ...report, rightsNo: randomUUID() }
    const recoveredLink = { ...linkRequest, rightsNo: recoveredReport.rightsNo }
    assert.equal((await app.inject(request(DAJIA_SYNC, recoveredReport))).json().code, '200')
    const firstCookie = cookieOf(await exchange(await issue(recoveredLink)))
    const recoveredForm = await form(firstCookie)
    const hospital = '客户填写的医院'
    const department = '客户填写的科室'
    const details = {
      sessionRef: recoveredForm.sessionRef, name: report.name, phone: report.phone,
      diseaseDescription: description, preferredHospital: hospital, preferredDepartment: department,
      preferredTime: recoveredForm.preferredTimeMin as string, examinationItem: '客户填写的检查', requestRemark: '客户填写的备注'
    }
    assert.ok(details.preferredTime?.endsWith('T00:00:00'))
    const tooEarly = await app.inject({
      method: 'POST', url: DAJIA_H5_API + '/applications', headers: { cookie: firstCookie, origin },
      payload: { ...details, preferredTime: shanghaiString(new Date()).slice(0, 19).replace(' ', 'T') }
    })
    assert.equal(tooEarly.statusCode, 400, tooEarly.body)
    assert.equal(tooEarly.json().data.preferredTimeMin, details.preferredTime)
    assert.ok(tooEarly.json().message.includes(details.preferredTime.slice(0, 10)))
    assert.equal(await prisma.dajiaApplication.count({ where: { sessionRef: recoveredForm.sessionRef } }), 0)
    loseAbiConfirmationOnce = true
    applicationNoCollision = applicationNo
    const abiAttemptsBefore = abiInsertAttempts
    const interrupted = await app.inject({
      method: 'POST', url: DAJIA_H5_API + '/applications', headers: { cookie: firstCookie, origin }, payload: details
    })
    assert.equal(interrupted.statusCode, 504, interrupted.body)
    const pendingApplication = await prisma.dajiaApplication.findUniqueOrThrow({ where: { sessionRef: recoveredForm.sessionRef } })
    assert.ok(discardedApplicationNo, '首次取号确实触发了唯一索引冲突')
    assert.notEqual(pendingApplication.applicationNo, discardedApplicationNo)
    assert.notEqual(pendingApplication.applicationNo, applicationNo)
    assert.equal(pendingApplication.abiConfirmedAt, null)
    assert.equal(pendingApplication.preferredHospital, hospital)
    assert.equal(pendingApplication.preferredDepartment, department)
    const pendingForm = await form(firstCookie)
    assert.equal(pendingForm.applicationId, null)
    assert.equal(pendingForm.applicationNo, null)
    assert.equal(pendingForm.abiOrderNo, null)
    assert.equal(pendingForm.orderPending, true)
    await prisma.dajiaSession.update({
      where: { publicRef: recoveredForm.sessionRef }, data: { expiresAt: new Date(Date.now() - 1000) }
    })
    const resumedCookie = cookieOf(await exchange(await issue(recoveredLink)))
    const resumedForm = await form(resumedCookie)
    assert.equal(resumedForm.applicationId, null)
    assert.equal(resumedForm.preferredHospital, hospital)
    assert.equal(resumedForm.preferredTime, details.preferredTime)
    assert.notEqual(resumedForm.sessionRef, recoveredForm.sessionRef)
    const resumed = await submit(resumedCookie, resumedForm.sessionRef)
    assert.equal(resumed.statusCode, 200, resumed.body)
    assert.equal(resumed.json().data.applicationId, pendingApplication.id)
    assert.equal(resumed.json().data.applicationNo, pendingApplication.applicationNo)
    assert.equal(resumed.json().data.abiOrderNo, pendingApplication.abiOrderNo)
    assert.equal(abiInsertAttempts, abiAttemptsBefore + 1)
    assert.equal(await prisma.dajiaApplication.count({ where: { rightId: pendingApplication.rightId } }), 1)
    const [abiRows] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT * FROM HY_FACT_DDCX_NEW WHERE BDQD_DDBH = ?', [pendingApplication.applicationNo]
    )
    assert.equal(abiRows.length, 1)
    const [abi] = abiRows
    assert.equal(abi.BDQD_DDBH, resumed.json().data.applicationNo)
    assert.equal(abi.DDBH, resumed.json().data.abiOrderNo)
    assert.equal(abi.BDQD, '0012')
    assert.equal(abi.KHJL, '无')
    assert.equal(abi.BDQD_FWXM, '0012001')
    assert.equal(abi.expectedHospital, hospital)
    assert.equal(abi.expectedDepartment, department)
    assert.equal(abi.H_NAME, null)
    assert.equal(abi.H_KS, null)
    assert.ok(abi.JZR_BZ.includes(details.preferredTime.replace('T', ' ')))
    assert.match(abi.JZR_BZ, /客户填写的检查/)
    assert.match(abi.JZR_BZ, /客户填写的备注/)
    assert.equal((await app.inject(request(DAJIA_LINK, recoveredLink))).json().code, '403')
    const auditOfRetry = await prisma.dajiaAudit.findMany({
      where: { thirdUniqueId: recoveredReport.rightsNo, event: { in: ['H5_SESSION', 'H5_SUBMIT'] } }
    })
    assert.equal(JSON.stringify(auditOfRetry.map(row => row.responseData)).includes(hospital), false)

    const retryReport = { ...report, rightsNo: randomUUID() }
    const retryLink = { ...linkRequest, rightsNo: retryReport.rightsNo }
    assert.equal((await app.inject(request(DAJIA_SYNC, retryReport))).json().code, '200')
    const retryCookie = cookieOf(await exchange(await issue(retryLink)))
    const retryForm = await form(retryCookie)
    rejectAbiInsertOnce = true
    const failedAbiInsert = await submit(retryCookie, retryForm.sessionRef)
    assert.equal(failedAbiInsert.statusCode, 503, failedAbiInsert.body)
    const pendingRetry = await prisma.dajiaApplication.findUniqueOrThrow({ where: { sessionRef: retryForm.sessionRef } })
    assert.equal(pendingRetry.abiConfirmedAt, null)
    const [missingAbi] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT DDBH FROM HY_FACT_DDCX_NEW WHERE BDQD_DDBH = ?', [pendingRetry.applicationNo]
    )
    assert.equal(missingAbi.length, 0)
    try {
      await prisma.$executeRaw`
        UPDATE taikang_huanyu_channel_mappings SET enabled = false WHERE business_key = 'dajia_pension'
      `
      const beforeDisabledSubmit = abiInsertAttempts
      const disabled = await submit(retryCookie, retryForm.sessionRef)
      assert.equal(disabled.statusCode, 503, disabled.body)
      assert.equal(abiInsertAttempts, beforeDisabledSubmit)
      await prisma.$executeRaw`
        UPDATE taikang_huanyu_channel_mappings
        SET huanyu_channel_id = '0099', enabled = true WHERE business_key = 'dajia_pension'
      `
      const retries = await Promise.all([submit(retryCookie, retryForm.sessionRef), submit(retryCookie, retryForm.sessionRef)])
      for (const result of retries) {
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().data.applicationId, pendingRetry.id)
        assert.equal(result.json().data.applicationNo, pendingRetry.applicationNo)
      }
    } finally {
      await prisma.$executeRaw`
        UPDATE taikang_huanyu_channel_mappings
        SET huanyu_channel_id = '0012', enabled = true WHERE business_key = 'dajia_pension'
      `
    }
    const [singleAbi] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT DDBH, BDQD FROM HY_FACT_DDCX_NEW WHERE BDQD_DDBH = ?', [pendingRetry.applicationNo]
    )
    assert.deepEqual(singleAbi.map(order => [order.DDBH, order.BDQD]), [[pendingRetry.abiOrderNo, '0099']])
    assert.equal(await prisma.dajiaApplication.count({ where: { rightId: pendingRetry.rightId } }), 1)

    const examinationReport = { ...report, rightsNo: randomUUID(), packageCode: 'QYCP001007' }
    const examinationLink = {
      ...linkRequest, rightsNo: examinationReport.rightsNo,
      packageCode: examinationReport.packageCode, serviceCode: 'DBX04011001'
    }
    assert.equal((await app.inject(request(DAJIA_SYNC, examinationReport))).json().code, '200')
    const examination = await exchange(await issue(examinationLink))
    assert.equal(examination.statusCode, 200, examination.body)
    const examinationCookie = cookieOf(examination)
    const examinationApplication = await submit(examinationCookie, (await form(examinationCookie)).sessionRef, '')
    assert.equal(examinationApplication.statusCode, 200, examinationApplication.body)
    assert.equal((await prisma.dajiaApplication.findUniqueOrThrow({
      where: { id: examinationApplication.json().data.applicationId }
    })).diseaseDescription, null)
    const [examOrders] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT BDQD_FWXM, DDJE, JZR_BZ FROM HY_FACT_DDCX_NEW WHERE BDQD_DDBH = ?',
      [examinationApplication.json().data.applicationNo]
    )
    assert.equal(examOrders[0].BDQD_FWXM, null)
    assert.equal(examOrders[0].DDJE, null)
    assert.match(examOrders[0].JZR_BZ, /检查加急.*DBX04011001/)

    const bundleReport = { ...report, rightsNo: randomUUID(), packageCode: 'QYCP002001' }
    assert.equal((await app.inject(request(DAJIA_SYNC, bundleReport))).json().code, '200')
    const consultationLink = {
      ...linkRequest, rightsNo: bundleReport.rightsNo, packageCode: bundleReport.packageCode, serviceCode: 'DBX10051004'
    }
    const consultation = await exchange(await issue(consultationLink))
    assert.equal(consultation.statusCode, 200, consultation.body)
    const consultationCookie = cookieOf(consultation)
    const consultationForm = await form(consultationCookie)
    assert.equal(consultationForm.serviceName, '远程会诊')
    const consultationApplication = await submit(consultationCookie, consultationForm.sessionRef)
    assert.equal(consultationApplication.statusCode, 200, consultationApplication.body)
    const savedConsultation = await prisma.dajiaApplication.findUniqueOrThrow({
      where: { id: consultationApplication.json().data.applicationId }
    })
    assert.equal(savedConsultation.serviceCode, 'DBX10051004')
    assert.equal((await app.inject(request(DAJIA_LINK, consultationLink))).json().code, '403')
    await issue({ ...consultationLink, serviceCode: 'DBX11061007' })
    await issue({ ...consultationLink, serviceCode: 'DBX04011001' })

    const oldReport = { ...report, rightsNo: randomUUID() }
    assert.equal((await app.inject(request(DAJIA_SYNC, oldReport))).json().code, '200')
    await prisma.dajiaRight.update({ where: { thirdUniqueId: oldReport.rightsNo }, data: { customerName: null } })
    const oldCookie = cookieOf(await exchange(await issue({ ...linkRequest, rightsNo: oldReport.rightsNo })))
    const oldForm = await form(oldCookie)
    assert.equal(oldForm.name, null)
    const missingName = await submit(oldCookie, oldForm.sessionRef)
    assert.equal(missingName.statusCode, 400, missingName.body)
    assert.equal(missingName.json().message, '请填写就诊人姓名')
    const filledName = '旧权益补填姓名'
    const oldApplication = await submit(oldCookie, oldForm.sessionRef, description, filledName)
    assert.equal(oldApplication.statusCode, 200, oldApplication.body)
    assert.equal((await prisma.dajiaApplication.findUniqueOrThrow({
      where: { id: oldApplication.json().data.applicationId }
    })).contactName, filledName)

    const invalidate = await app.inject(request(DAJIA_SYNC, { rightsNo: report.rightsNo, status: 0 }))
    assert.equal(invalidate.json().code, '200', invalidate.body)
    assert.equal(invalidate.json().data.pccId, local.pccId)
    const [invalidatedRemote] = await mysqlRead.query<mysql.RowDataPacket[]>(
      'SELECT status FROM dajia_pension_rights WHERE third_unique_id = ?', [report.rightsNo])
    assert.equal(invalidatedRemote[0]?.status, 0)
    assert.equal((await app.inject(request(DAJIA_SYNC, { rightsNo: report.rightsNo, status: 1 }))).json().code, '410')
    const logs = JSON.stringify(await prisma.dajiaAudit.findMany({
      where: { thirdUniqueId: report.rightsNo },
      select: { requestData: true, responseData: true, steps: true }
    }))
    for (const sensitive of [ticket1, ticket2, report.idCardNo, report.phone, report.name, first.headers.signature, description]) {
      assert.equal(logs.includes(sensitive), false)
    }
    assert.match(logs, /MYSQL_CONNECT_TIMEOUT/)

    const adminPath = '/api/v1/admin/dajia-pension/credentials'
    const adminHeaders = { 'x-dajia-admin': 'credentials' }
    const newSigningKey = randomBytes(32)
    delete process.env.DAJIA_CONFIG_MASTER_KEY
    const noHeader = await app.inject({ method: 'PUT', url: adminPath, payload: { signingKey: newSigningKey.toString('hex') } })
    assert.equal(noHeader.statusCode, 403)
    assert.equal((await app.inject({ url: adminPath })).statusCode, 403)
    const callbackConfig = {
      openApiTicket: 'ticket-' + randomUUID(),
      callbackSecureKey: randomBytes(32).toString('base64'),
      callbackUrl: 'https://shipeuat.djbx.com/djp-hipe-open-api/rights/receive/service/record',
      callbackSystemCode: 'huanyu-test'
    }
    const inboundEnv = ['DAJIA_ACCESS_KEY', 'DAJIA_SIGNING_KEY', 'DAJIA_AES_KEY']
      .map(key => ({ key, value: process.env[key]! }))
    for (const { key } of inboundEnv) delete process.env[key]
    const callbackSaved = await app.inject({ method: 'PUT', url: adminPath, headers: adminHeaders, payload: callbackConfig })
    for (const { key, value } of inboundEnv) process.env[key] = value
    removeCredentialFixture = callbackSaved.statusCode === 200
    assert.equal(callbackSaved.statusCode, 200, callbackSaved.body)
    assert.deepEqual(callbackSaved.json().data.configured, {
      accessKey: false, signingKey: false, aesKey: false, openApiTicket: true, callbackSecureKey: true, callbackUrl: true,
      callbackSystemCode: true
    })
    assert.equal(callbackSaved.json().data.ready, false)
    const [callbackSettings] = await prisma.$queryRaw<Array<{ value: unknown }>>`SELECT value FROM sys_settings WHERE key = 'dajia_pension_credentials'`
    assert.deepEqual(callbackSettings.value, callbackConfig)
    assert.equal((await app.inject({ url: adminPath, headers: adminHeaders })).json().data.ready, true)

    const saved = await app.inject({
      method: 'PUT', url: adminPath, headers: adminHeaders, payload: { signingKey: newSigningKey.toString('hex') }
    })
    assert.equal(saved.statusCode, 200, saved.body)
    const status = await app.inject({ url: adminPath, headers: adminHeaders })
    assert.equal(status.headers['cache-control'], 'no-store')
    assert.equal(saved.headers['cache-control'], 'no-store')
    assert.equal(status.json().data.ready, true)
    assert.equal(status.json().data.editable, true)
    const [settings] = await prisma.$queryRaw<Array<{ value: unknown }>>`SELECT value FROM sys_settings WHERE key = 'dajia_pension_credentials'`
    assert.deepEqual(settings.value, {
      accessKey: credentials.accessKey, signingKey: newSigningKey.toString('hex'), aesKey: credentials.aesKey.toString('hex'),
      ...callbackConfig
    })
    const { callbackSecureKey, ...visibleSettings } = settings.value as typeof callbackConfig
    assert.deepEqual(status.json().data.values, visibleSettings)
    assert.deepEqual(saved.json().data.values, visibleSettings)

    const [submittedJob] = await prisma.$queryRaw<Array<{ state: string; attempts: number }>>`
      SELECT state, attempts FROM dajia_pension_callback_jobs WHERE application_id = ${storedApplication.id}::uuid AND event_status = 'SUBMITTED'
    `
    assert.deepEqual(submittedJob, { state: 'PENDING', attempts: 0 })
    const beforeSubmitted = await app.inject('/api/v1/admin/dajia-pension/callbacks?applicationNo=' + storedApplication.applicationNo)
    const cancelJob = beforeSubmitted.json().data.filter((row: { eventStatus: string }) => row.eventStatus === 'CANCEL')
    assert.equal(cancelJob.length, 1)
    assert.equal(cancelJob[0].waitingForSubmitted, true)
    // 在独立测试库中优先处理本次验证的任务。
    await prisma.$executeRaw`
      UPDATE dajia_pension_callback_jobs SET next_attempt_at = CASE
        WHEN event_status = 'CANCEL' THEN TIMESTAMP '1999-01-01' ELSE TIMESTAMP '2000-01-01' END
      WHERE application_id = ${storedApplication.id}::uuid
    `
    function readCallbackRequest(url: unknown, init: RequestInit | undefined, eventStatus = 'SUBMITTED', completed = false) {
      assert.equal(url, callbackConfig.callbackUrl)
      assert.equal(init?.redirect, 'manual')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('X-System-Code'), callbackConfig.callbackSystemCode)
      const body = String(init?.body)
      const signText = callbackConfig.openApiTicket + headers.get('noncestr') + headers.get('timestamp') + body
      const signature = createHash('sha256').update(signText).digest('base64').replaceAll('+', '-').replaceAll('/', '_')
      assert.equal(headers.get('signature'), signature)
      const packet = Buffer.from(JSON.parse(body).encryptData, 'base64')
      const decoder = createDecipheriv('aes-256-gcm', Buffer.from(callbackSecureKey, 'base64'), packet.subarray(0, 12))
      decoder.setAuthTag(packet.subarray(-16))
      const plain = JSON.parse(Buffer.concat([decoder.update(packet.subarray(12, -16)), decoder.final()]).toString())
      assert.equal(plain.systemCode, callbackConfig.callbackSystemCode)
      assert.equal(plain.transNo, completed ? incomplete.applicationNo : storedApplication.applicationNo)
      assert.equal(plain.rightsNo, completed ? twoUseReport.rightsNo : report.rightsNo)
      assert.equal(plain.productDutyCode, 'DBX11061005')
      assert.equal(plain.status, eventStatus)
      assert.equal('usedNum' in plain, false)
      assert.deepEqual(plain.customerInfo, { name: report.name, idType: report.idCardType, idNo: report.idCardNo })
      assert.equal(JSON.parse(plain.extJson).serviceName, '预约挂号')
      assert.equal(plain.usedDate, eventStatus === 'CONSUMED' ? '2026-12-19' : undefined)
      return headers.get('noncestr')
    }
    let firstNonce: string | null = null
    await processDajiaCallback(prisma, app.log, async (url, init) => {
      firstNonce = readCallbackRequest(url, init)
      return new Response('', { status: 504 })
    })
    const review = await app.inject('/api/v1/admin/dajia-pension/callbacks?applicationNo=' + storedApplication.applicationNo)
    assert.equal(review.json().data.find((row: { eventStatus: string }) => row.eventStatus === 'SUBMITTED').state, 'UNKNOWN')
    const retryPath = '/api/v1/admin/dajia-pension/callbacks/retry'
    const retryRequest = { method: 'POST' as const, url: retryPath, headers: { 'x-dajia-admin': 'callback' } }
    const retryPayload = { applicationNo: storedApplication.applicationNo, state: 'UNKNOWN' }
    assert.equal((await app.inject({ ...retryRequest, payload: retryPayload })).statusCode, 409)
    assert.equal((await app.inject({ ...retryRequest, payload: { ...retryPayload, confirmedNotReceived: true } })).statusCode, 200)
    await prisma.$executeRaw`
      UPDATE dajia_pension_callback_jobs SET next_attempt_at = TIMESTAMP '2000-01-01' WHERE application_id = ${storedApplication.id}::uuid
    `
    await processDajiaCallback(prisma, app.log, async (url, init) => {
      assert.notEqual(readCallbackRequest(url, init), firstNonce)
      return Response.json({ success: true, code: 'H-0001', data: 'partner-record-test' })
    })
    const successful = await app.inject('/api/v1/admin/dajia-pension/callbacks?applicationNo=' + storedApplication.applicationNo)
    const submitted = successful.json().data.find((row: { eventStatus: string }) => row.eventStatus === 'SUBMITTED')
    assert.equal(submitted.state, 'SUCCEEDED')
    assert.equal(submitted.attempts, 2)
    assert.equal(submitted.recordId, 'partner-record-test')
    await prisma.$executeRaw`
      UPDATE dajia_pension_callback_jobs SET next_attempt_at = TIMESTAMP '2000-01-01'
      WHERE application_id = ${storedApplication.id}::uuid AND event_status = 'CANCEL'
    `
    await processDajiaCallback(prisma, app.log, async (url, init) => {
      readCallbackRequest(url, init, 'CANCEL')
      return Response.json({ success: true, code: 'H-0001', data: 'partner-cancel-test' })
    })
    const [cancelledTask] = await prisma.$queryRaw<Array<{ state: string; recordId: string }>>`
      SELECT state, partner_record_id AS "recordId" FROM dajia_pension_callback_jobs
      WHERE application_id = ${storedApplication.id}::uuid AND event_status = 'CANCEL'
    `
    assert.deepEqual(cancelledTask, { state: 'SUCCEEDED', recordId: 'partner-cancel-test' })
    await prisma.$executeRaw`
      UPDATE dajia_pension_callback_jobs SET next_attempt_at = TIMESTAMP '2000-01-01'
      WHERE application_id = ${incomplete.id}::uuid
    `
    for (const status of ['SUBMITTED', 'CONSUMED']) {
      await processDajiaCallback(prisma, app.log, async (url, init) => {
        readCallbackRequest(url, init, status, true)
        return Response.json({ success: true, code: 'H-0001', data: 'partner-completed-test' })
      })
    }
    const [completedCallback] = await prisma.$queryRaw<Array<{ state: string }>>`
      SELECT state FROM dajia_pension_callback_jobs WHERE application_id = ${incomplete.id}::uuid AND event_status = 'CONSUMED'
    `
    assert.equal(completedCallback.state, 'SUCCEEDED')
    const credentialAudit = await prisma.dajiaAudit.findMany({
      where: { event: 'CREDENTIAL_UPDATE' }, select: { steps: true, requestData: true, responseData: true }
    })
    const output = JSON.stringify(credentialAudit)
    for (const value of [credentials.accessKey, credentials.aesKey.toString('hex'),
      credentials.signKey.toString('hex'), newSigningKey.toString('hex'), ...Object.values(callbackConfig)]) {
      assert.equal(output.includes(value), false)
    }
    assert.equal((await app.inject(request(DAJIA_SYNC, { rightsNo: report.rightsNo }))).json().code, '300')
    credentials.signKey = newSigningKey
    assert.equal((await app.inject(request(DAJIA_SYNC, { rightsNo: report.rightsNo }))).json().code, '200')
  } finally {
    await app.close()
    await mysqlRead.end()
    await remote.close()
    if (removeCredentialFixture) await prisma.$executeRaw`DELETE FROM sys_settings WHERE key = 'dajia_pension_credentials'`
    await prisma.$disconnect()
  }
})
