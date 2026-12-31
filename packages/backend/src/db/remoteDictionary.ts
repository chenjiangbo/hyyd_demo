import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise'
import { getEnv } from '../env.js'

export interface HuanyuChannelOption {
  id: string
  name: string
}

export interface HuanyuChannelProductOption extends HuanyuChannelOption {
  internalLevelOne: string
  internalLevelTwo: string
  price: string
}

export interface HuanyuHospitalDepartmentOption extends HuanyuChannelOption {
  internalLevelOne: string
  internalLevelTwo: string
}

export interface HuanyuDoctorOption extends HuanyuChannelOption {
  expertLevel: string
}

export interface HuanyuEscortOption extends HuanyuChannelOption {
  escortType: string
  phone: string
  area: string
}

/** 提醒任务使用的远程寰宇订单、陪诊人和客户经理信息。 */
export interface RemoteReminderOrder {
  orderNo: string
  sourceOrderNo: string
  customerName: string
  hospitalName: string
  departmentName: string
  managerName: string
  managerPhone: string
  status: string
  serviceDate: string
  careStartTime: string
  careStartDate: string
  careEndTime: string
  careEndDate: string
}

export interface RemoteEscortReminderDetail {
  detailId: string
  pzrId: string
  serviceDate: string
  phone: string
}

let dictionaryPool: Pool | null = null

function readOnlyPool(): Pool {
  if (dictionaryPool) return dictionaryPool

  const env = getEnv()
  const required = {
    REMOTE_DICT_DB_HOST: env.remoteDictDbHost,
    REMOTE_DICT_DB_PORT: env.remoteDictDbPort,
    REMOTE_DICT_DB_NAME: env.remoteDictDbName,
    REMOTE_DICT_DB_USER: env.remoteDictDbUser,
    REMOTE_DICT_DB_PASSWORD: env.remoteDictDbPassword
  }
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([key]) => key)
  if (missing.length > 0) {
    throw new Error(`远端字典库未配置：缺少 ${missing.join('、')}`)
  }

  const port = Number(env.remoteDictDbPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('REMOTE_DICT_DB_PORT 必须是 1-65535 之间的端口号')
  }

  dictionaryPool = mysql.createPool({
    host: env.remoteDictDbHost,
    port,
    database: env.remoteDictDbName,
    user: env.remoteDictDbUser,
    password: env.remoteDictDbPassword,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
    timezone: '+08:00',
    multipleStatements: false,
    ssl: env.remoteDictDbSsl?.toLowerCase() === 'true' ? { rejectUnauthorized: false } : undefined
  })
  dictionaryPool.on('connection', (connection) => {
    void connection.query("SET time_zone = '+08:00'")
  })
  return dictionaryPool
}

export function getRemoteDictionaryPool(): Pool {
  return readOnlyPool()
}

export async function listHuanyuVisitCities() {
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>({
    sql: `SELECT CAST(X_ID AS CHAR) AS code, TRIM(X_NAME) AS name, TRIM(S_NAME) AS province
            FROM DIM_CSLB
           WHERE X_ID IS NOT NULL AND TRIM(X_NAME) <> '' AND TRIM(S_NAME) <> ''
           ORDER BY S_ID, X_ID`,
    timeout: 3000
  })
  return rows.map(row => ({ code: String(row.code), name: String(row.name), province: String(row.province) }))
}

export async function findHuanyuVisitCity(code: string): Promise<{ name: string; province: string } | undefined> {
  const [[city]] = await readOnlyPool().execute<RowDataPacket[]>({
    sql: `SELECT TRIM(X_NAME) AS name, TRIM(S_NAME) AS province
            FROM DIM_CSLB
           WHERE X_ID = ? AND TRIM(X_NAME) <> '' AND TRIM(S_NAME) <> ''
           LIMIT 1`,
    timeout: 3000
  }, [code])
  return city && { name: String(city.name), province: String(city.province) }
}

export async function findHuanyuHospitalRegions(name: string) {
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>({
    sql: `SELECT DISTINCT CAST(d.id AS CHAR) AS id, d.name, c.X_NAME AS city, c.S_NAME AS province,
      (d.name = ? OR a.DZ_ID IS NOT NULL) AS exact_match
      FROM dim_hy_yywh d
      LEFT JOIN f_hy_yywh h ON h.id = d.id
      LEFT JOIN DIM_CSLB c ON CAST(c.X_ID AS CHAR) = CAST(h.DQ_CS AS CHAR)
        AND CAST(c.S_ID AS CHAR) = CAST(h.DQ_SF AS CHAR)
      LEFT JOIN dim_yydz_20240307 a ON a.ADDRESS = ? AND LEFT(CAST(a.DZ_ID AS CHAR), 4) = CAST(d.id AS CHAR)
      WHERE d.name = ? OR a.DZ_ID IS NOT NULL
        OR (CHAR_LENGTH(?) >= 6 AND RIGHT(d.name, CHAR_LENGTH(?)) = ?)`,
    timeout: 3000
  }, [name, name, name, name, name, name])
  const exact = rows.filter(row => Number(row.exact_match) === 1)
  return (exact.length ? exact : rows).map(row => ({
    id: String(row.id), name: String(row.name), city: String(row.city ?? ''), province: String(row.province ?? '')
  }))
}

export async function listHuanyuOrderStatuses(): Promise<HuanyuChannelOption[]> {
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    "SELECT DISTINCT TRIM(ZT) AS name FROM HY_D_DDZT WHERE ZT IS NOT NULL AND TRIM(ZT) <> '' ORDER BY name"
  )
  return rows.map((row) => ({ id: String(row.name), name: String(row.name) }))
}

/**
 * 提醒不依赖本地寰宇镜像表。订单主信息、客户经理电话直接来自远程库。
 */
export async function findRemoteReminderOrder(sourceOrderNo: string, huanyuOrderNo?: string | null): Promise<RemoteReminderOrder | null> {
  const source = searchTerm(sourceOrderNo)
  const huanyu = searchTerm(huanyuOrderNo)
  if (!source && !huanyu) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(`
    SELECT h.DDBH AS orderNo, h.BDQD_DDBH AS sourceOrderNo, h.JZR_XM AS customerName, h.H_NAME AS hospitalName, h.H_KS AS departmentName,
           h.KHJL AS managerName, u.TEL_ AS managerPhone, h.DD_state AS status,
           h.BBQ_FW AS serviceDate, h.BBQ_FW AS careStartTime, h.DATE_FW AS careStartDate,
           h.BBQ_QDFW AS careEndTime, h.DATE_QDFW AS careEndDate
      FROM HY_FACT_DDCX_NEW h
      LEFT JOIN abi53_eacl_user u ON TRIM(u.CAPTION_) = TRIM(h.KHJL)
     WHERE h.DDBH = ? OR h.BDQD_DDBH = ? OR (? != '' AND h.DDBH = ?)
     ORDER BY CASE WHEN h.DDBH = ? THEN 0 ELSE 1 END, h.xtsj_ DESC
     LIMIT 1`, [huanyu || source, source, huanyu, huanyu, huanyu || source])
  const row = rows[0]
  if (!row) return null
  return {
    orderNo: String(row.orderNo ?? '').trim(), sourceOrderNo: String(row.sourceOrderNo ?? '').trim(),
    customerName: String(row.customerName ?? '').trim(), hospitalName: String(row.hospitalName ?? '').trim(), departmentName: String(row.departmentName ?? '').trim(), managerName: String(row.managerName ?? '').trim(),
    managerPhone: String(row.managerPhone ?? '').trim(), status: String(row.status ?? '').trim(),
    serviceDate: String(row.serviceDate ?? '').trim(), careStartTime: String(row.careStartTime ?? '').trim(), careStartDate: String(row.careStartDate ?? '').trim(),
    careEndTime: String(row.careEndTime ?? '').trim(), careEndDate: String(row.careEndDate ?? '').trim()
  }
}

/** 通过远程陪诊明细 PZR → f_hy_pzr.ID 读取陪诊手机号。 */
export async function listRemoteEscortReminderDetails(orderNo: string): Promise<RemoteEscortReminderDetail[]> {
  const no = searchTerm(orderNo)
  if (!no) return []
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(`
    SELECT p.ZJ AS detailId, p.PZR AS pzrId, p.BBQ_FW AS serviceDate, e.SJ AS phone
      FROM fact_hy_pzrxx p
      LEFT JOIN f_hy_pzr e ON CAST(e.ID AS CHAR) = TRIM(CAST(p.PZR AS CHAR))
     WHERE p.DDBH = ?
     ORDER BY p.xtsj DESC, p.ZJ DESC`, [no])
  return rows.map((row) => ({
    detailId: String(row.detailId ?? '').trim(), pzrId: String(row.pzrId ?? '').trim(),
    serviceDate: String(row.serviceDate ?? '').trim(), phone: String(row.phone ?? '').trim()
  }))
}

/** 按订单和陪诊明细读取提醒展示信息，避免多条陪诊安排之间混用人员。 */
export async function readEscortReminderDisplay(orderNo: string, detailId: string): Promise<{ hospital: string; customer: string; escort: string; phone: string } | null> {
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(`
    SELECT h.JZR_XM AS customer, h.H_NAME AS hospitalValue, yy.name AS hospital,
           pzr.name AS escort, pzr.SJ AS phone
      FROM HY_FACT_DDCX_NEW h
      LEFT JOIN f_hy_yywh yy ON CAST(yy.id AS CHAR) = TRIM(CAST(h.H_NAME AS CHAR))
      LEFT JOIN fact_hy_pzrxx detail ON detail.DDBH = h.DDBH AND CAST(detail.ZJ AS CHAR) = ?
      LEFT JOIN f_hy_pzr pzr ON CAST(pzr.ID AS CHAR) = TRIM(CAST(detail.PZR AS CHAR))
     WHERE h.DDBH = ? LIMIT 1`, [detailId, orderNo])
  const row = rows[0]
  if (!row) return null
  const hospitalValue = String(row.hospitalValue ?? '').trim()
  return {
    customer: String(row.customer ?? '').trim(),
    hospital: String(row.hospital ?? '').trim() || (/^\d+$/.test(hospitalValue) ? '' : hospitalValue),
    escort: String(row.escort ?? '').trim(),
    phone: String(row.phone ?? '').trim()
  }
}

function searchTerm(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : ''
}

/**
 * 本文件的字典查询仅使用固定的参数化 SELECT。
 * 同一连接池也供 huanyuMasterSave 在人工确认保存后写入四类主数据，
 * REMOTE_DICT_DB_USER 需要具备这些目标表的相应写权限。
 */
export async function listHuanyuChannels(rawSearch: unknown, currentId?: unknown): Promise<HuanyuChannelOption[]> {
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name
       FROM dim_hy_qd
      WHERE (? != '' AND (CAST(id AS CHAR) = ? OR name = ?))
         OR (? = '' OR CAST(id AS CHAR) LIKE CONCAT('%', ?, '%') OR name LIKE CONCAT('%', ?, '%'))
      ORDER BY (CASE WHEN ? != '' AND (CAST(id AS CHAR) = ? OR name = ?) THEN 0 ELSE 1 END), id
      LIMIT 100`,
    [current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }))
}

export async function listHuanyuChannelProducts(channelId: unknown, rawSearch: unknown, currentId?: unknown, limit?: 'all'): Promise<HuanyuChannelProductOption[]> {
  let channel = searchTerm(channelId).slice(0, 4)
  if (!channel) return []
  if (!/^\d{4}$/.test(channel)) {
    const [cRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id FROM dim_hy_qd WHERE name = ? OR id = ? LIMIT 1`,
      [channel, channel]
    )
    if (cRows[0]?.id) channel = String(cRows[0].id)
  }
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name, nbyjcp, nbejcp, CPJG AS price
       FROM dim_hy_qd_cp
      WHERE LEFT(CAST(id AS CHAR), 4) = ?
        AND (
          (? != '' AND (CAST(id AS CHAR) = ? OR name = ?))
          OR (? = '' OR name LIKE CONCAT('%', ?, '%'))
        )
      ORDER BY (CASE WHEN ? != '' AND (CAST(id AS CHAR) = ? OR name = ?) THEN 0 ELSE 1 END), id
      ${limit === 'all' ? '' : 'LIMIT 100'}`,
    [channel, current, current, current, search, search, current, current, current]
  )
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    internalLevelOne: String(row.nbyjcp ?? ''),
    internalLevelTwo: String(row.nbejcp ?? ''),
    price: row.price == null ? '' : String(row.price)
  }))
}

/**
 * 按展示名称精确取渠道码值。用于泰康订单自动落寰宇订单时的固定映射，
 * 不使用模糊匹配，避免相近名称被误写入订单。
 */
export async function findHuanyuChannelByName(name: string): Promise<HuanyuChannelOption | null> {
  const target = searchTerm(name)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name
       FROM dim_hy_qd
      WHERE name = ?
      ORDER BY id
      LIMIT 1`,
    [target]
  )
  const row = rows[0]
  return row ? { id: String(row.id), name: String(row.name ?? '') } : null
}

/** 按渠道码值精确读取渠道，用于校验后台保存的业务映射仍指向有效维表项。 */
export async function findHuanyuChannelById(id: string): Promise<HuanyuChannelOption | null> {
  const target = searchTerm(id)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name
       FROM dim_hy_qd
      WHERE CAST(id AS CHAR) = ?
      LIMIT 1`,
    [target]
  )
  const row = rows[0]
  return row ? { id: String(row.id), name: String(row.name ?? '') } : null
}

/** 按渠道和服务项目展示名称精确取服务项目码值；全程只执行参数化 SELECT。 */
export async function findHuanyuChannelProductByName(channelId: string, name: string): Promise<HuanyuChannelProductOption | null> {
  const channel = searchTerm(channelId).slice(0, 4)
  const target = searchTerm(name)
  if (!channel || !target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name, nbyjcp, nbejcp, CPJG AS price
       FROM dim_hy_qd_cp
      WHERE LEFT(CAST(id AS CHAR), 4) = ?
        AND name = ?
      ORDER BY id
      LIMIT 1`,
    [channel, target]
  )
  const row = rows[0]
  return row
    ? {
        id: String(row.id),
        name: String(row.name ?? ''),
        internalLevelOne: String(row.nbyjcp ?? ''),
        internalLevelTwo: String(row.nbejcp ?? ''),
        price: row.price == null ? '' : String(row.price)
      }
    : null
}

/**
 * 按 B 端渠道服务项目码值读取衍生字段。订单详情页加载时使用该方法，
 * 全程为固定、参数化的只读 SELECT。
 */
export async function findHuanyuChannelProductById(id: unknown): Promise<HuanyuChannelProductOption | null> {
  const target = searchTerm(id)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name, nbyjcp, nbejcp, CPJG AS price
       FROM dim_hy_qd_cp
      WHERE CAST(id AS CHAR) = ?
      LIMIT 1`,
    [target]
  )
  const row = rows[0]
  return row
    ? {
        id: String(row.id),
        name: String(row.name ?? ''),
        internalLevelOne: String(row.nbyjcp ?? ''),
        internalLevelTwo: String(row.nbejcp ?? ''),
        price: row.price == null ? '' : String(row.price)
      }
    : null
}

const channelProductMemCache = new Map<string, { item: HuanyuChannelProductOption | null; expiresAt: number }>()

/**
 * 批量按 B 端渠道服务项目码值读取产品维表信息。列表页批量渲染时使用，
 * 内置 10 分钟内存缓存，避免对字典库产生高频重复查询。
 */
export async function findHuanyuChannelProductsByIds(ids: unknown[]): Promise<Map<string, HuanyuChannelProductOption>> {
  const result = new Map<string, HuanyuChannelProductOption>()
  const cleanIds = Array.from(new Set(ids.map(searchTerm).filter(Boolean))) as string[]
  if (cleanIds.length === 0) return result

  const now = Date.now()
  const missingIds: string[] = []
  for (const id of cleanIds) {
    const cached = channelProductMemCache.get(id)
    if (cached && cached.expiresAt > now) {
      if (cached.item) result.set(id, cached.item)
    } else {
      missingIds.push(id)
    }
  }

  if (missingIds.length > 0) {
    try {
      const placeholders = missingIds.map(() => '?').join(', ')
      const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
        `SELECT CAST(id AS CHAR) AS id, name, nbyjcp, nbejcp, CPJG AS price
           FROM dim_hy_qd_cp
          WHERE CAST(id AS CHAR) IN (${placeholders})`,
        missingIds
      )
      const foundIds = new Set<string>()
      for (const row of rows) {
        const item: HuanyuChannelProductOption = {
          id: String(row.id),
          name: String(row.name ?? ''),
          internalLevelOne: String(row.nbyjcp ?? ''),
          internalLevelTwo: String(row.nbejcp ?? ''),
          price: row.price == null ? '' : String(row.price)
        }
        foundIds.add(item.id)
        result.set(item.id, item)
        channelProductMemCache.set(item.id, { item, expiresAt: now + 10 * 60 * 1000 })
      }
      for (const id of missingIds) {
        if (!foundIds.has(id)) {
          channelProductMemCache.set(id, { item: null, expiresAt: now + 2 * 60 * 1000 })
        }
      }
    } catch {
      // 容错处理
    }
  }

  return result
}

/** 按 BD 用户码值精确读取名称，供客户经理字段自动带出。 */
export async function findHuanyuBdUserNameByUserId(userId: string): Promise<string | null> {
  const target = searchTerm(userId)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAPTION_ AS name
       FROM dim_bdyh
      WHERE CAST(userid_ AS CHAR) = ?
      ORDER BY userid_
      LIMIT 1`,
    [target]
  )
  return rows[0] ? String(rows[0].name ?? '').trim() || null : null
}

/** BD 用户字典：userid_ 为码值，CAPTION_ 为展示名；仅支持码值/名称模糊搜索。 */
export async function listHuanyuBdUsers(rawSearch: unknown, currentId?: unknown): Promise<HuanyuChannelOption[]> {
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(userid_ AS CHAR) AS id, CAPTION_ AS name
       FROM dim_bdyh
      WHERE (? != '' AND (CAST(userid_ AS CHAR) = ? OR CAPTION_ = ?))
         OR (? = '' OR CAST(userid_ AS CHAR) LIKE CONCAT('%', ?, '%') OR CAPTION_ LIKE CONCAT('%', ?, '%'))
      ORDER BY (CASE WHEN ? != '' AND (CAST(userid_ AS CHAR) = ? OR CAPTION_ = ?) THEN 0 ELSE 1 END), userid_
      LIMIT 200`,
    [current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }))
}

export async function listHuanyuHospitals(rawSearch: unknown, currentId?: unknown): Promise<HuanyuChannelOption[]> {
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name
       FROM dim_hy_yywh
      WHERE (? != '' AND (CAST(id AS CHAR) = ? OR name = ?))
         OR (? = '' OR CAST(id AS CHAR) LIKE CONCAT('%', ?, '%') OR name LIKE CONCAT('%', ?, '%'))
      ORDER BY (CASE WHEN ? != '' AND (CAST(id AS CHAR) = ? OR name = ?) THEN 0 ELSE 1 END), id`,
    [current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }))
}

export async function listHuanyuHospitalAddresses(hospitalId: unknown, rawSearch: unknown, currentId?: unknown): Promise<HuanyuChannelOption[]> {
  let hospital = searchTerm(hospitalId)
  if (!hospital) return []
  if (!/^\d{4}$/.test(hospital)) {
    const [hRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id FROM dim_hy_yywh WHERE name = ? OR id = ? LIMIT 1`,
      [hospital, hospital]
    )
    if (hRows[0]?.id) hospital = String(hRows[0].id)
  }
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(DZ_ID AS CHAR) AS id, ADDRESS AS name
       FROM dim_yydz_20240307
      WHERE LEFT(CAST(DZ_ID AS CHAR), 4) = ?
        AND (
          (? != '' AND (CAST(DZ_ID AS CHAR) = ? OR ADDRESS = ?))
          OR (? = '' OR CAST(DZ_ID AS CHAR) LIKE CONCAT('%', ?, '%') OR ADDRESS LIKE CONCAT('%', ?, '%'))
        )
      ORDER BY (CASE WHEN ? != '' AND (CAST(DZ_ID AS CHAR) = ? OR ADDRESS = ?) THEN 0 ELSE 1 END), DZ_ID`,
    [hospital, current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }))
}

export async function listHuanyuHospitalDepartments(hospitalId: unknown, rawSearch: unknown, currentId?: unknown): Promise<HuanyuHospitalDepartmentOption[]> {
  let hospital = searchTerm(hospitalId)
  if (!hospital) return []
  if (!/^\d{4}$/.test(hospital)) {
    const [hRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id FROM dim_hy_yywh WHERE name = ? OR id = ? LIMIT 1`,
      [hospital, hospital]
    )
    if (hRows[0]?.id) hospital = String(hRows[0].id)
  }
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(ks.ID AS CHAR) AS id,
            ks.NAME AS name,
            COALESCE(kswh.name, '') AS internalLevelOne,
            COALESCE(xfks.name, '') AS internalLevelTwo
       FROM dim_hy_yy_ks AS ks
       LEFT JOIN dim_hy_kswh AS kswh ON CAST(kswh.id AS CHAR) = CAST(ks.ksdl AS CHAR)
       LEFT JOIN dim_hy_xfks AS xfks ON CAST(xfks.id AS CHAR) = CAST(ks.ksxf AS CHAR)
      WHERE CAST(ks.id_yy AS CHAR) = ?
        AND (
          (? != '' AND (CAST(ks.ID AS CHAR) = ? OR ks.NAME = ?))
          OR (? = '' OR CAST(ks.ID AS CHAR) LIKE CONCAT('%', ?, '%') OR ks.NAME LIKE CONCAT('%', ?, '%'))
        )
      ORDER BY (CASE WHEN ? != '' AND (CAST(ks.ID AS CHAR) = ? OR ks.NAME = ?) THEN 0 ELSE 1 END), ks.ID`,
    [hospital, current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.NAME ?? row.name ?? '').trim(),
    internalLevelOne: String(row.internalLevelOne ?? ''),
    internalLevelTwo: String(row.internalLevelTwo ?? '')
  }))
}

export async function listHuanyuHospitalDoctors(hospitalId: unknown, departmentId: unknown, rawSearch: unknown, currentId?: unknown): Promise<HuanyuDoctorOption[]> {
  let hospital = searchTerm(hospitalId)
  let department = searchTerm(departmentId)
  if (!hospital || !department) return []
  if (!/^\d{4}$/.test(hospital)) {
    const [hRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id FROM dim_hy_yywh WHERE name = ? OR id = ? LIMIT 1`,
      [hospital, hospital]
    )
    if (hRows[0]?.id) hospital = String(hRows[0].id)
  }
  // 若传入的是科室名称而非 8 位科室编码，自动逆查对应的科室 ID
  if (!/^\d{8}$/.test(department)) {
    const [ksRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(ID AS CHAR) AS id FROM dim_hy_yy_ks WHERE id_yy = ? AND (NAME = ? OR id = ?) LIMIT 1`,
      [hospital, department, department]
    )
    if (ksRows[0]?.id) {
      department = String(ksRows[0].id)
    }
  }
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(ID AS CHAR) AS id, NAME AS name, ZC AS expertLevel
       FROM dim_hy_ys
      WHERE CAST(YY AS CHAR) = ?
        AND (CAST(dwks AS CHAR) = ? OR dwks LIKE CONCAT('%', ?, '%'))
        AND (
          (? != '' AND (CAST(ID AS CHAR) = ? OR NAME = ?))
          OR (? = '' OR CAST(ID AS CHAR) LIKE CONCAT('%', ?, '%') OR NAME LIKE CONCAT('%', ?, '%'))
        )
      ORDER BY (CASE WHEN ? != '' AND (CAST(ID AS CHAR) = ? OR NAME = ?) THEN 0 ELSE 1 END), ID`,
    [hospital, department, department, current, current, current, search, search, search, current, current, current]
  )
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.NAME ?? row.name ?? '').trim(),
    expertLevel: String(row.expertLevel ?? '')
  }))
}

export async function listHuanyuEscorts(rawSearch: unknown, currentId?: unknown): Promise<HuanyuEscortOption[]> {
  const search = searchTerm(rawSearch)
  const current = searchTerm(currentId)
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(pzr.id AS CHAR) AS id,
            pzr.name AS name,
            pzr.pzrlx AS escortType,
            pzr.sj AS phone,
            CONCAT(COALESCE(sf.S_NAME, ''), '-', COALESCE(cs.X_NAME, '')) AS area
       FROM dim_hy_pzr AS pzr
       LEFT JOIN (
         SELECT CAST(S_ID AS CHAR) AS S_ID, MAX(S_NAME) AS S_NAME
           FROM DIM_CSLB
          GROUP BY S_ID
       ) AS sf ON CAST(pzr.sf AS CHAR) = sf.S_ID
       LEFT JOIN (
         SELECT CAST(X_ID AS CHAR) AS X_ID, MAX(X_NAME) AS X_NAME
           FROM DIM_CSLB
          GROUP BY X_ID
       ) AS cs ON CAST(pzr.cs AS CHAR) = cs.X_ID
      WHERE (
        (? != '' AND (CAST(pzr.id AS CHAR) = ? OR pzr.name = ?))
        OR (? = '' OR CAST(pzr.id AS CHAR) LIKE CONCAT('%', ?, '%') OR pzr.name LIKE CONCAT('%', ?, '%') OR pzr.sj LIKE CONCAT('%', ?, '%'))
      )
      ORDER BY (CASE WHEN ? != '' AND (CAST(pzr.id AS CHAR) = ? OR pzr.name = ?) THEN 0 ELSE 1 END), pzr.id`,
    [current, current, current, search, search, search, search, current, current, current]
  )
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    escortType: String(row.escortType ?? ''),
    phone: String(row.phone ?? ''),
    area: String(row.area ?? '')
  }))
}

export async function findHuanyuEscortById(idOrName: string): Promise<HuanyuEscortOption | null> {
  const target = searchTerm(idOrName)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(pzr.id AS CHAR) AS id,
            pzr.name AS name,
            pzr.pzrlx AS escortType,
            pzr.sj AS phone,
            CONCAT(COALESCE(sf.S_NAME, ''), '-', COALESCE(cs.X_NAME, '')) AS area
       FROM dim_hy_pzr AS pzr
       LEFT JOIN (
         SELECT CAST(S_ID AS CHAR) AS S_ID, MAX(S_NAME) AS S_NAME
           FROM DIM_CSLB
          GROUP BY S_ID
       ) AS sf ON CAST(pzr.sf AS CHAR) = sf.S_ID
       LEFT JOIN (
         SELECT CAST(X_ID AS CHAR) AS X_ID, MAX(X_NAME) AS X_NAME
           FROM DIM_CSLB
          GROUP BY X_ID
       ) AS cs ON CAST(pzr.cs AS CHAR) = cs.X_ID
      WHERE CAST(pzr.id AS CHAR) = ? OR pzr.name = ?
      LIMIT 1`,
    [target, target]
  )
  const row = rows[0]
  return row ? {
    id: String(row.id),
    name: String(row.name ?? ''),
    escortType: String(row.escortType ?? ''),
    phone: String(row.phone ?? ''),
    area: String(row.area ?? '')
  } : null
}

export async function findHuanyuHospitalById(idOrName: string): Promise<HuanyuChannelOption | null> {
  const target = searchTerm(idOrName)
  if (!target) return null
  // 1. 先按 4 位 ID 精确查
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(id AS CHAR) AS id, name
       FROM dim_hy_yywh
      WHERE CAST(id AS CHAR) = ? OR name = ?
      LIMIT 1`,
    [target, target]
  )
  if (rows[0]) {
    return { id: String(rows[0].id), name: String(rows[0].name ?? '') }
  }

  // 2. 若传入的是名称，尝试全称包含简称查找（例如传入“北京协和医院”匹配到“中国医学科学院北京协和医院”）
  if (target.length >= 4) {
    const [likeRows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id, name
         FROM dim_hy_yywh
        WHERE name LIKE CONCAT('%', ?, '%') OR ? LIKE CONCAT('%', name, '%')
        ORDER BY LENGTH(name) ASC
        LIMIT 1`,
      [target, target]
    )
    if (likeRows[0]) {
      return { id: String(likeRows[0].id), name: String(likeRows[0].name ?? '') }
    }
  }

  return null
}

export async function findHuanyuDepartmentById(id: string): Promise<HuanyuHospitalDepartmentOption | null> {
  const target = searchTerm(id)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(ks.ID AS CHAR) AS id,
            ks.NAME AS name,
            COALESCE(kswh.name, '') AS internalLevelOne,
            COALESCE(xfks.name, '') AS internalLevelTwo
       FROM dim_hy_yy_ks AS ks
       LEFT JOIN dim_hy_kswh AS kswh ON CAST(kswh.id AS CHAR) = CAST(ks.ksdl AS CHAR)
       LEFT JOIN dim_hy_xfks AS xfks ON CAST(xfks.id AS CHAR) = CAST(ks.ksxf AS CHAR)
      WHERE CAST(ks.ID AS CHAR) = ?
      LIMIT 1`,
    [target]
  )
  const row = rows[0]
  return row ? {
    id: String(row.id),
    name: String(row.NAME ?? row.name ?? '').trim(),
    internalLevelOne: String(row.internalLevelOne ?? ''),
    internalLevelTwo: String(row.internalLevelTwo ?? '')
  } : null
}

export async function findHuanyuDoctorById(id: string): Promise<HuanyuDoctorOption | null> {
  const target = searchTerm(id)
  if (!target) return null
  const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
    `SELECT CAST(ID AS CHAR) AS id, NAME AS name, ZC AS expertLevel
       FROM dim_hy_ys
      WHERE CAST(ID AS CHAR) = ?
      LIMIT 1`,
    [target]
  )
  const row = rows[0]
  return row ? {
    id: String(row.id),
    name: String(row.NAME ?? row.name ?? '').trim(),
    expertLevel: String(row.expertLevel ?? '')
  } : null
}

const doctorIdCache = new Map<string, { ids: string[]; expiresAt: number }>()
const deptIdCache = new Map<string, { ids: string[]; expiresAt: number }>()
const hospitalIdCache = new Map<string, { ids: string[]; expiresAt: number }>()
const productIdCache = new Map<string, { ids: string[]; expiresAt: number }>()

/**
 * 按医生名称（模糊/精确）反查所有匹配的医生维表 ID。
 * 供搜索框输入中文时穿透查询底层可能存为医生编码的订单。
 */
export async function findHuanyuDoctorIdsByName(name: string): Promise<string[]> {
  const target = searchTerm(name)
  if (!target) return []
  const now = Date.now()
  const cached = doctorIdCache.get(target)
  if (cached && cached.expiresAt > now) {
    return cached.ids
  }
  try {
    const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(ID AS CHAR) AS id
         FROM dim_hy_ys
        WHERE NAME LIKE CONCAT('%', ?, '%')
        LIMIT 100`,
      [target]
    )
    const ids = Array.from(new Set(rows.map((r) => String(r.id)).filter(Boolean)))
    doctorIdCache.set(target, { ids, expiresAt: now + 5 * 60 * 1000 })
    return ids
  } catch {
    return []
  }
}

/**
 * 按科室名称（模糊/精确）反查所有匹配的科室维表 ID。
 */
export async function findHuanyuDepartmentIdsByName(name: string): Promise<string[]> {
  const target = searchTerm(name)
  if (!target) return []
  const now = Date.now()
  const cached = deptIdCache.get(target)
  if (cached && cached.expiresAt > now) {
    return cached.ids
  }
  try {
    const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(ID AS CHAR) AS id
         FROM dim_hy_yy_ks
        WHERE NAME LIKE CONCAT('%', ?, '%')
        LIMIT 100`,
      [target]
    )
    const ids = Array.from(new Set(rows.map((r) => String(r.id)).filter(Boolean)))
    deptIdCache.set(target, { ids, expiresAt: now + 5 * 60 * 1000 })
    return ids
  } catch {
    return []
  }
}

/**
 * 按医院名称（模糊/精确）反查所有匹配的医院维表 ID。
 */
export async function findHuanyuHospitalIdsByName(name: string): Promise<string[]> {
  const target = searchTerm(name)
  if (!target) return []
  const now = Date.now()
  const cached = hospitalIdCache.get(target)
  if (cached && cached.expiresAt > now) {
    return cached.ids
  }
  try {
    const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id
         FROM dim_hy_yywh
        WHERE name LIKE CONCAT('%', ?, '%')
        LIMIT 100`,
      [target]
    )
    const ids = Array.from(new Set(rows.map((r) => String(r.id)).filter(Boolean)))
    hospitalIdCache.set(target, { ids, expiresAt: now + 5 * 60 * 1000 })
    return ids
  } catch {
    return []
  }
}

/**
 * 按渠道产品/服务项目名称（模糊/精确）反查所有匹配的产品维表 ID。
 */
export async function findHuanyuProductIdsByName(name: string): Promise<string[]> {
  const target = searchTerm(name)
  if (!target) return []
  const now = Date.now()
  const cached = productIdCache.get(target)
  if (cached && cached.expiresAt > now) {
    return cached.ids
  }
  try {
    const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
      `SELECT CAST(id AS CHAR) AS id
         FROM dim_hy_qd_cp
        WHERE name LIKE CONCAT('%', ?, '%')
        LIMIT 100`,
      [target]
    )
    const ids = Array.from(new Set(rows.map((r) => String(r.id)).filter(Boolean)))
    productIdCache.set(target, { ids, expiresAt: now + 5 * 60 * 1000 })
    return ids
  } catch {
    return []
  }
}

const hospitalMemCache = new Map<string, { item: HuanyuChannelOption | null; expiresAt: number }>()
const deptMemCache = new Map<string, { item: HuanyuHospitalDepartmentOption | null; expiresAt: number }>()
const doctorMemCache = new Map<string, { item: HuanyuDoctorOption | null; expiresAt: number }>()

/**
 * 批量按医院 ID 查医院维表信息（带 10 分钟内存缓存）。供列表批量装配使用。
 */
export async function findHuanyuHospitalsByIds(ids: unknown[]): Promise<Map<string, HuanyuChannelOption>> {
  const result = new Map<string, HuanyuChannelOption>()
  const cleanIds = Array.from(new Set(ids.map(searchTerm).filter(Boolean))) as string[]
  if (cleanIds.length === 0) return result

  const now = Date.now()
  const missingIds: string[] = []
  for (const id of cleanIds) {
    const cached = hospitalMemCache.get(id)
    if (cached && cached.expiresAt > now) {
      if (cached.item) result.set(id, cached.item)
    } else {
      missingIds.push(id)
    }
  }

  if (missingIds.length > 0) {
    try {
      const placeholders = missingIds.map(() => '?').join(', ')
      const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
        `SELECT CAST(id AS CHAR) AS id, name
           FROM dim_hy_yywh
          WHERE CAST(id AS CHAR) IN (${placeholders})`,
        missingIds
      )
      const foundIds = new Set<string>()
      for (const row of rows) {
        const item: HuanyuChannelOption = {
          id: String(row.id),
          name: String(row.name ?? '')
        }
        foundIds.add(item.id)
        result.set(item.id, item)
        hospitalMemCache.set(item.id, { item, expiresAt: now + 10 * 60 * 1000 })
      }
      for (const id of missingIds) {
        if (!foundIds.has(id)) {
          hospitalMemCache.set(id, { item: null, expiresAt: now + 2 * 60 * 1000 })
        }
      }
    } catch {
      // 容错处理
    }
  }
  return result
}

/**
 * 批量按科室 ID 查科室维表信息（带 10 分钟内存缓存）。供列表批量装配使用。
 */
export async function findHuanyuDepartmentsByIds(ids: unknown[]): Promise<Map<string, HuanyuHospitalDepartmentOption>> {
  const result = new Map<string, HuanyuHospitalDepartmentOption>()
  const cleanIds = Array.from(new Set(ids.map(searchTerm).filter(Boolean))) as string[]
  if (cleanIds.length === 0) return result

  const now = Date.now()
  const missingIds: string[] = []
  for (const id of cleanIds) {
    const cached = deptMemCache.get(id)
    if (cached && cached.expiresAt > now) {
      if (cached.item) result.set(id, cached.item)
    } else {
      missingIds.push(id)
    }
  }

  if (missingIds.length > 0) {
    try {
      const placeholders = missingIds.map(() => '?').join(', ')
      const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
        `SELECT CAST(ks.ID AS CHAR) AS id,
                ks.NAME AS name,
                COALESCE(kswh.name, '') AS internalLevelOne,
                COALESCE(xfks.name, '') AS internalLevelTwo
           FROM dim_hy_yy_ks AS ks
           LEFT JOIN dim_hy_kswh AS kswh ON CAST(kswh.id AS CHAR) = CAST(ks.ksdl AS CHAR)
           LEFT JOIN dim_hy_xfks AS xfks ON CAST(xfks.id AS CHAR) = CAST(ks.ksxf AS CHAR)
          WHERE CAST(ks.ID AS CHAR) IN (${placeholders})`,
        missingIds
      )
      const foundIds = new Set<string>()
      for (const row of rows) {
        const item: HuanyuHospitalDepartmentOption = {
          id: String(row.id),
          name: String(row.NAME ?? row.name ?? '').trim(),
          internalLevelOne: String(row.internalLevelOne ?? ''),
          internalLevelTwo: String(row.internalLevelTwo ?? '')
        }
        foundIds.add(item.id)
        result.set(item.id, item)
        deptMemCache.set(item.id, { item, expiresAt: now + 10 * 60 * 1000 })
      }
      for (const id of missingIds) {
        if (!foundIds.has(id)) {
          deptMemCache.set(id, { item: null, expiresAt: now + 2 * 60 * 1000 })
        }
      }
    } catch {
      // 容错处理
    }
  }
  return result
}

/**
 * 批量按医生 ID 查医生维表信息（带 10 分钟内存缓存）。供列表批量装配使用。
 */
export async function findHuanyuDoctorsByIds(ids: unknown[]): Promise<Map<string, HuanyuDoctorOption>> {
  const result = new Map<string, HuanyuDoctorOption>()
  const cleanIds = Array.from(new Set(ids.map(searchTerm).filter(Boolean))) as string[]
  if (cleanIds.length === 0) return result

  const now = Date.now()
  const missingIds: string[] = []
  for (const id of cleanIds) {
    const cached = doctorMemCache.get(id)
    if (cached && cached.expiresAt > now) {
      if (cached.item) result.set(id, cached.item)
    } else {
      missingIds.push(id)
    }
  }

  if (missingIds.length > 0) {
    try {
      const placeholders = missingIds.map(() => '?').join(', ')
      const [rows] = await readOnlyPool().execute<RowDataPacket[]>(
        `SELECT CAST(ID AS CHAR) AS id, NAME AS name, ZC AS expertLevel
           FROM dim_hy_ys
          WHERE CAST(ID AS CHAR) IN (${placeholders})`,
        missingIds
      )
      const foundIds = new Set<string>()
      for (const row of rows) {
        const item: HuanyuDoctorOption = {
          id: String(row.id),
          name: String(row.NAME ?? row.name ?? '').trim(),
          expertLevel: String(row.expertLevel ?? '')
        }
        foundIds.add(item.id)
        result.set(item.id, item)
        doctorMemCache.set(item.id, { item, expiresAt: now + 10 * 60 * 1000 })
      }
      for (const id of missingIds) {
        if (!foundIds.has(id)) {
          doctorMemCache.set(id, { item: null, expiresAt: now + 2 * 60 * 1000 })
        }
      }
    } catch {
      // 容错处理
    }
  }
  return result
}


