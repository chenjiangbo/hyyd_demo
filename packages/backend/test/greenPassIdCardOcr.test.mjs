import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const remote = require('../dist/huanyuMysqlPush.js')
const gateway = require('../dist/llm/gatewayClient.js')
const { diagnoseGreenPassIdCardOcr, runGreenPassIdCardOcr } =
  require('../dist/services/greenPassIdCardOcr.js')

const orderId = 1424
const prefix = '00000019900101001'
const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const documentNo = prefix + '10X98765432'[weights.reduce((sum, weight, index) =>
  sum + weight * Number(prefix[index]), 0) % 11]
const name = 'Test Patient'
const configuredModel = 'test-vision-model'

function prepare(t, { existing = '', content = JSON.stringify({ name, idNumber: documentNo }) } = {}) {
  const oldKey = process.env.HYYD_VLM_API_KEY
  process.env.HYYD_VLM_API_KEY = 'test-key'
  t.after(() => {
    if (oldKey === undefined) delete process.env.HYYD_VLM_API_KEY
    else process.env.HYYD_VLM_API_KEY = oldKey
  })

  t.mock.method(remote, 'readRemoteOrderIdentity', async () => ({ name, documentType: '', documentNo: existing }))
  const remoteWrite = t.mock.method(remote, 'updateRemoteOrderIdentity', async () => true)
  t.mock.method(gateway, 'resolveVisionModel', () => configuredModel)
  const model = t.mock.method(gateway, 'visionChat', async () => ({ content, model: configuredModel }))
  const attachment = { fileType: '40', mimeType: 'image/jpeg', byteSize: 3, minioBucket: 'test' }
  const claim = t.mock.fn(async () => [{ claimed_at: '2026-12-03 12:00:00.123456' }])
  const saveState = t.mock.fn(async () => 1)
  const prisma = {
    order: { findUnique: async () => ({
      source: 'taikang', sourceCategory: 'taikang_green', huanyuOrderNo: 'HY-TEST',
      sourceOrderNo: 'TK-TEST', customerName: name, rawJson: {},
      detailJson: { recommendations: { cardId: '*'.repeat(16) + documentNo.slice(-2) } }
    }) },
    orderAttachment: { findMany: async () => [
      { ...attachment, id: 10, minioKey: 'empty' },
      { ...attachment, id: 11, minioKey: 'image' }
    ] },
    $queryRaw: claim,
    $executeRaw: saveState
  }
  const minio = { getObject: async (_bucket, key) => Readable.from(key === 'empty' ? [] : [Buffer.from('img')]) }
  return { prisma, minio, remoteWrite, model, claim, saveState }
}

test('diagnosis validates an already-filled order without exposing the number or writing', async t => {
  const { prisma, minio, remoteWrite, model, claim, saveState } = prepare(t, { existing: documentNo })
  assert.deepEqual(await diagnoseGreenPassIdCardOcr(prisma, minio, orderId), {
    status: 'validated', reasonCode: null, modelName: configuredModel, modelAttachmentIds: [11]
  })
  assert.equal(model.mock.calls[0].arguments[2].length, 1)
  assert.equal(remoteWrite.mock.callCount(), 0)
  assert.equal(claim.mock.callCount(), 0)
  assert.equal(saveState.mock.callCount(), 0)
})

test('normal job saves an approved number and records only model metadata', async t => {
  const { prisma, minio, remoteWrite, saveState } = prepare(t)
  await runGreenPassIdCardOcr(prisma, minio, orderId)
  assert.equal(remoteWrite.mock.callCount(), 1)
  assert.equal(remoteWrite.mock.calls[0].arguments[3], documentNo)
  assert.deepEqual(saveState.mock.calls[0].arguments.slice(1), [
    'saved', null, configuredModel, '[11]', orderId, '2026-12-03 12:00:00.123456'
  ])
})

test('a rejected job records the exact reason without attempting a remote write', async t => {
  const { prisma, minio, remoteWrite, saveState } = prepare(t, {
    content: JSON.stringify({ name, idNumber: 'invalid' })
  })
  await runGreenPassIdCardOcr(prisma, minio, orderId)
  assert.equal(remoteWrite.mock.callCount(), 0)
  assert.deepEqual(saveState.mock.calls[0].arguments.slice(1, 5), [
    'rejected', 'invalid_document_number', configuredModel, '[11]'
  ])
})
