import mysql, { type PoolConnection, type RowDataPacket } from 'mysql2/promise'
import type { DajiaRight, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import type { AppEnv } from '../env.js'
import { errorCode, type DajiaAudit } from './audit.js'
import { DajiaError, shanghaiString } from './protocol.js'

const COLUMNS = [
  'pcc_id', 'package_code', 'package_name', 'contract_calculation_items', 'status', 'service_start_time', 'service_end_time', 'id_card_type',
  'id_card_no', 'customer_name', 'customer_phone', 'revision', 'created_at', 'updated_at', 'synced_at'
]
const TABLE = 'dajia_pension_rights'
const TIMEOUT = 3000

interface RemoteRow extends RowDataPacket {
  pcc_id: string
  revision: string
}

export function createDajiaRemote(env: Pick<AppEnv, 'remoteDictDbHost' | 'remoteDictDbPort' | 'remoteDictDbName' |
  'remoteDictDbUser' | 'remoteDictDbPassword' | 'remoteDictDbSsl'>) {
  const port = Number(env.remoteDictDbPort)
  const configured = env.remoteDictDbHost && env.remoteDictDbName && env.remoteDictDbUser &&
    env.remoteDictDbPassword !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535
  const pool = configured ? mysql.createPool({
    host: env.remoteDictDbHost, port, database: env.remoteDictDbName,
    user: env.remoteDictDbUser, password: env.remoteDictDbPassword,
    connectionLimit: 6, waitForConnections: false, connectTimeout: TIMEOUT,
    timezone: '+08:00', supportBigNumbers: true, bigNumberStrings: true,
    ssl: env.remoteDictDbSsl?.toLowerCase() === 'true' ? { rejectUnauthorized: true } : undefined
  }) : undefined

  async function step<T>(audit: DajiaAudit, label: string, fn: () => Promise<T>, deadlineReached: () => boolean) {
    return audit.step(label, async () => {
      try {
        return await fn()
      } catch (error) {
        if (error instanceof DajiaError) throw error
        const code = errorCode(error)
        const timedOut = deadlineReached() || code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT' ||
          code === 'ER_LOCK_WAIT_TIMEOUT'
        throw new DajiaError(timedOut ? '504' : '503', label.toUpperCase(), code)
      }
    })
  }

  async function write(right: DajiaRight, audit: DajiaAudit) {
    let connection: PoolConnection | undefined
    let committed = false
    const deadline = Date.now() + TIMEOUT
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new DajiaError('504', 'MYSQL_DEADLINE'))
      }, TIMEOUT)
    })
    const deadlineReached = () => timedOut || Date.now() >= deadline
    const bounded = <T>(action: () => Promise<T>) => Promise.race([action(), expired])
    try {
      connection = await step(audit, 'mysql_connect', () => bounded(async () => {
        if (!pool) throw new DajiaError('503', 'MYSQL_NOT_CONFIGURED')
        const active = await pool.getConnection()
        if (deadlineReached()) {
          active.destroy()
          throw new DajiaError('504', 'MYSQL_CONNECT_TIMEOUT')
        }
        return active
      }), deadlineReached)
      const db = connection
      const query = (sql: string) => {
        if (deadlineReached()) throw new DajiaError('504', 'MYSQL_DEADLINE')
        return { sql, timeout: Math.max(1, deadline - Date.now()) }
      }
      const revision = await step(audit, 'mysql_write', () => bounded(async () => {
        await db.query(query('START TRANSACTION'))
        const [[remote]] = await db.query<RemoteRow[]>(
          query('SELECT pcc_id, revision FROM ' + TABLE + ' WHERE third_unique_id = ? FOR UPDATE'), [right.thirdUniqueId]
        )
        if (remote && remote.pcc_id !== right.pccId) throw new DajiaError('503', 'MYSQL_ACCEPTANCE_NUMBER_MISMATCH')
        const stored = remote ? BigInt(remote.revision) : 0n
        if (stored >= right.revision) return stored
        const startTime = shanghaiString(right.serviceStartTime).slice(0, 19)
        const endTime = shanghaiString(right.serviceEndTime).slice(0, 19)
        const updatedAt = shanghaiString(right.updatedAt)
        const syncedAt = shanghaiString(new Date())
        if (remote) {
          await db.query(query('UPDATE ' + TABLE + ' SET package_name = ?, contract_calculation_items = ?, '
            + 'status = ?, service_start_time = ?, service_end_time = ?, '
            + 'revision = ?, updated_at = ?, synced_at = ? WHERE third_unique_id = ?'), [
            right.packageName, right.contractCalculationItems, right.status, startTime, endTime,
            right.revision.toString(), updatedAt, syncedAt, right.thirdUniqueId
          ])
        } else {
          const values = [
            right.pccId, right.packageCode, right.packageName, right.contractCalculationItems,
            right.status, startTime, endTime, right.idCardType, right.idCardNo,
            right.customerName, right.customerPhone, right.revision.toString(), shanghaiString(right.createdAt),
            updatedAt, syncedAt
          ]
          await db.query(query('INSERT INTO ' + TABLE + ' (third_unique_id, ' + COLUMNS.join(', ') + ') VALUES ('
            + Array(values.length + 1).fill('?').join(', ') + ')'), [right.thirdUniqueId, ...values])
        }
        return right.revision
      }), deadlineReached)
      await step(audit, 'mysql_confirm', () => bounded(() => db.query(query('COMMIT'))), deadlineReached)
      committed = true
      return revision
    } finally {
      clearTimeout(timer)
      if (committed) connection?.release()
      else connection?.destroy()
    }
  }

  return { write, close: () => pool?.end() }
}

export type DajiaRemote = ReturnType<typeof createDajiaRemote>

export async function confirmRight(prisma: PrismaClient, remote: DajiaRemote, right: DajiaRight, audit: DajiaAudit) {
  if (right.syncedRevision < right.revision) {
    const revision = await remote.write(right, audit)
    if (revision !== right.revision) throw new DajiaError('409', 'REMOTE_REVISION_SUPERSEDED')
    await audit.step('postgres_confirm', () => prisma.dajiaRight.updateMany({
      where: { id: right.id, revision: right.revision, syncedRevision: { lt: right.revision } },
      data: { syncedRevision: revision, nextSyncAt: null, updatedAt: right.updatedAt }
    }))
  }
  const current = await audit.step('postgres_verify_revision', () => prisma.dajiaRight.findUnique({ where: { id: right.id } }))
  if (current?.revision !== right.revision) throw new DajiaError('409', 'LOCAL_REVISION_SUPERSEDED')
  if (current.syncedRevision !== right.revision) throw new DajiaError('500', 'SYNC_CONFIRMATION_MISSING')
}

export function startDajiaMaintenance(prisma: PrismaClient, logger: FastifyBaseLogger) {
  let running = false
  let cleanupAfter = 0
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      const now = new Date()
      if (now.getTime() >= cleanupAfter) {
        await prisma.dajiaNonce.deleteMany({ where: { expiresAt: { lt: now } } })
        await prisma.dajiaTicket.deleteMany({ where: { expiresAt: { lt: now } } })
        await prisma.dajiaSession.deleteMany({ where: { expiresAt: { lt: now } } })
        await prisma.$executeRaw`DELETE FROM dajia_pension_audit WHERE created_at < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai') - INTERVAL '6 months'`
        cleanupAfter = now.getTime() + 60 * 60_000
      }
    } catch (error) {
      logger.error({ databaseCode: errorCode(error) }, '大家养老过期数据清理失败')
    } finally {
      running = false
    }
  }, 5000)
  timer.unref()
  return () => clearInterval(timer)
}

