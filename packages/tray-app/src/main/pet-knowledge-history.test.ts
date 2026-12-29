import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PetKnowledgeHistory } from './pet-knowledge-history'

test('会话重启后可读取并按员工与服务器隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hyyd-knowledge-'))
  try {
    const path = join(dir, 'history.sqlite')
    let store = new PetKnowledgeHistory(path)
    const session = store.create('employee-a', 'https://one')
    session.title = '测试问题'
    session.agentSessionId = 'agent-session'
    session.messages = [{ role: 'user', text: '测试问题', status: 'complete' }, { role: 'assistant', text: '回答', status: 'complete' }]
    store.save('employee-a', 'https://one', session)
    assert.deepEqual(store.list('employee-b', 'https://one'), [])
    assert.deepEqual(store.list('employee-a', 'https://two'), [])
    assert.throws(() => store.delete('employee-b', 'https://one', session.id), /对话不存在/)
    store.close()
    store = new PetKnowledgeHistory(path)
    const saved = store.list('employee-a', 'https://one')
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0].messages, session.messages)
    assert.equal(saved[0].agentSessionId, 'agent-session')
    store.delete('employee-a', 'https://one', session.id)
    assert.deepEqual(store.list('employee-a', 'https://one'), [])
    store.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
