import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const bundle = readFileSync(new URL('../dist/hyhomeDetector.global.js', import.meta.url), 'utf8')

for (const failure of ['missing runtime id', 'synchronous send failure']) {
  test(`ABI 探针在扩展重载后停止监听 (${failure})`, async () => {
    const origin = 'http://abi.example.test'
    const intervals = new Map()
    const notices = []
    let invalidated = false
    let disconnected = false
    let sends = 0
    const window = Object.assign(new EventTarget(), {
      setInterval(callback, delay) {
        intervals.set(delay, callback)
        return delay
      },
      clearInterval(id) { intervals.delete(id) },
      postMessage(message) { notices.push(message) }
    })
    const report = { innerText: '订单号：HYYD12345678', querySelectorAll: () => [] }
    class Document extends EventTarget {}
    const document = Object.assign(new Document(), {
      scripts: [{ textContent: 'var g_srcresid = "detail";' }],
      querySelector: () => report,
      querySelectorAll: () => [],
      documentElement: {}
    })
    runInNewContext(bundle, {
      window, document, Document, URL, AbortController, performance,
      location: new URL(origin),
      crypto: { getRandomValues: values => values.fill(1) },
      MutationObserver: class {
        observe() {}
        disconnect() { disconnected = true }
      },
      chrome: {
        storage: {
          local: { get: async () => ({ hyhomeManagedSiteV2: [{ origin, listResourceId: 'list', detailResourceId: 'detail' }] }) },
          onChanged: { addListener() {} }
        },
        runtime: {
          get id() { return invalidated && failure === 'missing runtime id' ? undefined : 'test-extension' },
          onMessage: { addListener() {} },
          sendMessage() {
            sends++
            if (invalidated) throw new Error('Extension context invalidated.')
            return Promise.resolve({ enabled: true })
          }
        }
      }
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(notices.at(-1)?.monitor, '1-1-1-1')
    assert.equal(intervals.size, 2)
    invalidated = true
    intervals.get(1000)()
    const sendsAfterReload = sends
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(sends, sendsAfterReload)
    assert.equal(intervals.size, 0)
    assert.equal(disconnected, true)
    assert.equal(notices.at(-1)?.monitor, null)
  })
}
