import { createDecipheriv } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { credentialsFromEnv, DajiaError, readKey, type Credentials } from './protocol.js'

const SETTINGS_KEY = 'dajia_pension_credentials'
const inboundKeys = ['accessKey', 'signingKey', 'aesKey'] as const
export const credentialKeys = [...inboundKeys, 'openApiTicket', 'callbackSecureKey', 'callbackUrl', 'callbackSystemCode'] as const
const defaultCallbackSystemCode = 'huanyu'

const callbackHosts = new Set(['shipeuat.djbx.com', 'shipe.djbx.com'])
const callbackPath = '/djp-hipe-open-api/rights/receive/service/record'

export function normalizeCallbackUrl(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || !callbackHosts.has(url.hostname) || url.port ||
        url.username || url.password || url.search || url.hash) return
    if (url.pathname.replace(/\/$/, '') === '/djp-hipe-open-api') url.pathname = callbackPath
    if (url.pathname === callbackPath) return url.href
  } catch {
    return
  }
}

const inboundSchema = z.object({
  accessKey: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  signingKey: z.string().regex(/^[a-f0-9]{64}$/i),
  aesKey: z.string().regex(/^[a-f0-9]{32}$/i)
}).strict()
const callbackValue = z.string().min(1).max(512)
  .refine(value => value === value.trim() && !/[\x00-\x1f\x7f]/.test(value))
export const credentialPatchSchema = inboundSchema.extend({
  openApiTicket: callbackValue,
  callbackSystemCode: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  callbackSecureKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).refine(value =>
    Buffer.from(value, 'base64').toString('base64') === value),
  callbackUrl: z.string().max(512).transform((value, ctx) => {
    const url = normalizeCallbackUrl(value)
    if (url) return url
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '请输入大家养老的 HTTPS 回传地址' })
    return z.NEVER
  })
}).partial()
type CredentialPatch = z.infer<typeof credentialPatchSchema>
type SettingsClient = PrismaClient | Prisma.TransactionClient

function environmentConfig(): CredentialPatch {
  const env = {
    accessKey: process.env.DAJIA_ACCESS_KEY, signingKey: process.env.DAJIA_SIGNING_KEY, aesKey: process.env.DAJIA_AES_KEY
  }
  const config: CredentialPatch = {}
  for (const key of inboundKeys) {
    const value = credentialPatchSchema.shape[key].safeParse(env[key])
    if (value.success && value.data !== undefined) config[key] = value.data
  }
  return config
}

function parseStoredConfig(value: unknown): CredentialPatch {
  // 保留已有记录的读取兼容，旧签名密钥不参与新版回传。
  const plain = credentialPatchSchema.extend({ callbackSigningKey: callbackValue.optional() })
    .transform(({ callbackSigningKey, ...config }) => config).safeParse(value)
  if (plain.success) return plain.data

  // 已有的旧版密文配置仍可读取；下次从后台保存时写入新格式。
  const legacy = z.object({ sealed: z.string() }).strict().safeParse(value)
  if (!legacy.success) throw new DajiaError('500', 'CREDENTIAL_CONFIG_UNREADABLE')
  const master = readKey(process.env.DAJIA_CONFIG_MASTER_KEY, 32)
  if (!master) throw new DajiaError('500', 'CREDENTIAL_MASTER_KEY_MISSING')
  try {
    const packed = Buffer.from(legacy.data.sealed, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', master, packed.subarray(0, 12), { authTagLength: 16 })
    decipher.setAuthTag(packed.subarray(-16))
    const plaintext = Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()])
    return inboundSchema.extend({ storageKey: z.string().optional() }).transform(({ accessKey, signingKey, aesKey }) =>
      ({ accessKey, signingKey, aesKey })).parse(JSON.parse(plaintext.toString('utf8')))
  } catch {
    throw new DajiaError('500', 'CREDENTIAL_CONFIG_UNREADABLE')
  }
}

async function readConfig(client: SettingsClient): Promise<{ config: CredentialPatch; updatedAt: string | null }> {
  const [row] = await client.$queryRaw<Array<{ value: unknown; updated_at: Date }>>`
    SELECT value, updated_at FROM sys_settings WHERE key = ${SETTINGS_KEY}
  `
  if (!row) return { config: {}, updatedAt: null }
  return { config: parseStoredConfig(row.value), updatedAt: row.updated_at.toISOString() }
}

function runtimeCredentials(config: CredentialPatch) {
  return credentialsFromEnv({
    DAJIA_ACCESS_KEY: config.accessKey, DAJIA_SIGNING_KEY: config.signingKey, DAJIA_AES_KEY: config.aesKey
  })
}

export async function loadDajiaCredentials(prisma: PrismaClient): Promise<Credentials> {
  const { config } = await readConfig(prisma)
  const credentials = runtimeCredentials({ ...environmentConfig(), ...config })
  if (!credentials) throw new DajiaError('500', 'DAJIA_CREDENTIALS_NOT_CONFIGURED')
  return credentials
}

export async function loadDajiaCallbackConfig(prisma: PrismaClient) {
  const { config: { callbackUrl, openApiTicket, callbackSecureKey, callbackSystemCode = defaultCallbackSystemCode } } = await readConfig(prisma)
  if (!callbackUrl || !openApiTicket || !callbackSecureKey) return null
  return { url: callbackUrl, ticket: openApiTicket, key: Buffer.from(callbackSecureKey, 'base64'), systemCode: callbackSystemCode }
}

export async function credentialStatus(prisma: PrismaClient) {
  try {
    const { config: stored, updatedAt } = await readConfig(prisma)
    const config = { callbackSystemCode: defaultCallbackSystemCode, ...environmentConfig(), ...stored }
    const { callbackSecureKey, ...values } = config
    return {
      editable: true, updatedAt, ready: Boolean(runtimeCredentials(config)),
      configured: Object.fromEntries(credentialKeys.map(key => [key, Boolean(config[key])])),
      values,
      error: null
    }
  } catch (error) {
    if (!(error instanceof DajiaError)) throw error
    return {
      editable: false, updatedAt: null, ready: false,
      configured: Object.fromEntries(credentialKeys.map(key => [key, false])),
      values: {},
      error: error.reason
    }
  }
}

export async function saveCredentialConfig(prisma: PrismaClient, patch: CredentialPatch) {
  if (!Object.values(patch).some(Boolean)) throw new DajiaError('400', 'NO_CREDENTIAL_CHANGES')
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${SETTINGS_KEY}, 0))`
    const { config } = await readConfig(tx)
    const includesInbound = inboundKeys.some(key => patch[key] !== undefined)
    // 单独修改回传凭证时，入站环境配置继续从环境变量读取。
    const merged = includesInbound ? { ...environmentConfig(), ...config, ...patch } : { ...config, ...patch }
    if (includesInbound && !runtimeCredentials(merged)) throw new DajiaError('400', 'INCOMPLETE_CREDENTIALS')
    await tx.$executeRaw`
      INSERT INTO sys_settings (key, value, updated_at)
      VALUES (${SETTINGS_KEY}, ${JSON.stringify(merged)}::jsonb, CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `
  })
  return credentialStatus(prisma)
}

