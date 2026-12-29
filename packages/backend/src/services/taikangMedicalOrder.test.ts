import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { PrismaClient } from '@prisma/client'
import type { Client } from 'minio'
import type { Pool } from 'mysql2/promise'
import { prepareTaikangMedicalOrder, writeTaikangMedicalOrder } from './taikangMedicalOrder.js'

const config = { baseUrl: 'https://test.example/v1', apiKey: 'key', model: 'model', timeoutMs: 5000 }
const result = (text: string) => new Response(JSON.stringify({ model: 'model', choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }))
const structure = (description: string) => JSON.stringify({ medical_description: description, conditions: [], medical_events: [], medical_resources: [], source_documents: [{ image_id: '5:1', document_type: '病历', document_date: null }], uncertain_items: [] })
function fixtures(type = '41') {
  const record = { orderId: 5, fileId: '1', fileType: type, mimeType: 'image/jpeg', minioBucket: 'b', minioKey: 'k', byteSize: 5 }
  const prisma = { $queryRaw: async () => [{ id: 5, sourceOrderNo: 'source', detailFingerprint: 'fingerprint' }], orderAttachment: { findMany: async () => [record] } } as unknown as PrismaClient
  const minio = { getObject: async () => Readable.from([Buffer.from('image')]) } as unknown as Client
  return { prisma, minio }
}

test('从订单附件读取后生成描述，写入时检查原值并回读', async () => {
  const { prisma, minio } = fixtures()
  let calls = 0
  const request: typeof fetch = async () => result(++calls === 1 ? '病历原文' : structure('病历描述'))
  const prepared = await prepareTaikangMedicalOrder(prisma, minio, 'abi', { ocr: config, summary: config }, request)
  assert.equal(prepared.summary, '病历描述')
  assert.equal(calls, 2)
  let stored: string | null = null; let committed = false; let updateSql = ''
  const connection = {
    beginTransaction: async () => {}, commit: async () => { committed = true }, rollback: async () => {}, release: () => {},
    execute: async (sql: string, params: string[]) => {
      if (sql.startsWith('UPDATE')) { updateSql = sql; stored = params[0]; return [{ affectedRows: 1 }] }
      return [[{ taikang_medical_description: stored }]]
    }
  }
  const pool = { getConnection: async () => connection } as unknown as Pool
  await writeTaikangMedicalOrder(prisma, minio, pool, { orderNo: 'abi', sourceFingerprint: prepared.sourceFingerprint, summary: prepared.summary, expectedPrevious: null })
  assert.equal(stored, '病历描述'); assert.equal(committed, true); assert.doesNotMatch(updateSql, /updated_at/)
})

test('存在未确认的附件类别时不调用模型', async () => {
  const { prisma, minio } = fixtures('5000')
  let called = false
  const request: typeof fetch = async () => { called = true; return result('unexpected') }
  await assert.rejects(prepareTaikangMedicalOrder(prisma, minio, 'abi', { ocr: config, summary: config }, request), /5000.*待核实/)
  assert.equal(called, false)
})

test('已确认与待核实分类同时存在时处理 41 并记录 5000 数量', async () => {
  const { prisma, minio } = fixtures()
  const existing = await prisma.orderAttachment.findMany({})
  ;(prisma.orderAttachment.findMany as any) = async () => [...existing, { ...existing[0], fileType: '5000', fileId: '2' }]
  let calls = 0
  const request: typeof fetch = async () => result(++calls === 1 ? '病历原文' : structure('病历描述'))
  const prepared = await prepareTaikangMedicalOrder(prisma, minio, 'abi', { ocr: config, summary: config }, request)
  assert.equal(prepared.unconfirmedCount, 1)
  assert.equal(prepared.images.length, 1)
  assert.equal(calls, 2)
})

test('ABI 字段被修改时回滚，不覆盖已有描述', async () => {
  const { prisma, minio } = fixtures()
  let calls = 0
  const request: typeof fetch = async () => result(++calls === 1 ? '原文' : structure('描述'))
  const prepared = await prepareTaikangMedicalOrder(prisma, minio, 'abi', { ocr: config, summary: config }, request)
  let rolledBack = false, updated = false
  const connection = {
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => { rolledBack = true }, release: () => {},
    execute: async (sql: string) => { if (sql.startsWith('UPDATE')) updated = true; return [[{ taikang_medical_description: '已有描述' }]] }
  }
  await assert.rejects(writeTaikangMedicalOrder(prisma, minio, { getConnection: async () => connection } as unknown as Pool, { orderNo: 'abi', sourceFingerprint: prepared.sourceFingerprint, summary: prepared.summary, expectedPrevious: null }), /已被修改/)
  assert.equal(updated, false)
  assert.equal(rolledBack, true)
})
