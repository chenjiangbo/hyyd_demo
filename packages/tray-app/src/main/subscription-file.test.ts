import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readSubscriptionFile } from './subscription-file'

test('preserves a corrupted subscription file and starts with no subscriptions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'subscription-test-'))
  try {
    const file = join(dir, 'subscriptions.json')
    writeFileSync(file, Buffer.from([0, 0]))
    const result = readSubscriptionFile(file)
    assert.deepEqual(result.value, [])
    assert.ok(result.backupPath)
    assert.deepEqual(readFileSync(result.backupPath), Buffer.from([0, 0]))
    assert.deepEqual(readSubscriptionFile(file).value, [])
    writeFileSync(file, '[{"id":1}]')
    assert.deepEqual(readSubscriptionFile(file).value, [{ id: 1 }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
