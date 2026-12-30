import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const bundle = readFileSync(new URL('../dist/hyhomeCalculation.global.js', import.meta.url), 'utf8')
const origin = 'http://abi.example.test'
const formalSave = 'action=savedata&type=db&submittype=submit'

function createReportPage() {
  const messages = []
  const logs = []
  let onMessage
  const window = {
    addEventListener(name, handler) { if (name === 'message') onMessage = handler },
    postMessage(message) { messages.push(message) }
  }
  class Xhr {
    static DONE = 4
    readyState = 0
    responseType = ''
    listeners = []
    open(_method, path) {
      this.responseURL = origin + path
      this.readyState = 1
      this.dispatch('readystatechange')
    }
    addEventListener(type, listener, capture = false) { this.listeners.push({ type, listener, capture }) }
    removeEventListener(type, listener, capture = false) {
      this.listeners = this.listeners.filter(entry => entry.type !== type || entry.listener !== listener || entry.capture !== capture)
    }
    dispatch(type) {
      const listeners = this.listeners.filter(entry => entry.type === type)
      for (const entry of listeners.filter(entry => entry.capture)) entry.listener({ type })
      if (type === 'readystatechange') this.onreadystatechange?.()
      for (const entry of listeners.filter(entry => !entry.capture && this.listeners.includes(entry))) entry.listener({ type })
    }
    send() {}
    finish(dataStatus, event = 'readystatechange') {
      this.readyState = Xhr.DONE
      this.status = 200
      this.responseText = JSON.stringify({ status: 200, data: { status: dataStatus } })
      this.dispatch(event)
      if (this.readyState === Xhr.DONE && event !== 'loadend') this.dispatch('loadend')
    }
    abort() {
      this.readyState = 0
      this.status = 0
      this.responseText = ''
    }
  }
  runInNewContext(bundle, {
    window, XMLHttpRequest: Xhr, URL, URLSearchParams, location: new URL(origin),
    console: { info(...args) { logs.push(args) } }
  })
  function start(body = formalSave, xhr = new Xhr()) {
    xhr.open('POST', '/abi/eform/report.do')
    xhr.send(body)
    return xhr
  }
  onMessage({ source: window, origin, data: { source: 'HYYD_HYHOME_CALCULATION', type: 'dajia-monitor', monitor: 'test-monitor' } })
  return { start, messages, logs }
}

test('ABI 在原回调回收 XHR 前，扩展读到正式保存结果', () => {
  const { start, messages, logs } = createReportPage()
  const xhr = start()
  xhr.onreadystatechange = () => xhr.abort()
  xhr.finish('OK')
  assert.equal(xhr.readyState, 0)
  assert.deepEqual(messages.map(message => message.type), ['dajia-saved'])
  assert.ok(logs.some(([, label, data]) => label === '收到正式保存响应' && data.event === 'readystatechange'))
})

test('ABI 保存通知去重，兼容 loadend，跳过缓存保存和业务失败', () => {
  const { start, messages } = createReportPage()
  start('action=savedata&type=cache').finish('OK')
  start().finish('ERROR')
  assert.equal(messages.length, 0)
  start().finish('OK')
  assert.equal(messages.length, 1)
  start().finish('OK', 'loadend')
  assert.equal(messages.length, 2)
})

test('ABI 未派发插件可读的完成事件时，在回收已完成 XHR 前读取响应', () => {
  const { start, messages, logs } = createReportPage()
  const xhr = start()
  xhr.readyState = 4
  xhr.status = 200
  xhr.responseText = JSON.stringify({ status: 200, data: { status: 'OK' } })
  xhr.abort()
  xhr.abort()
  assert.equal(xhr.readyState, 0)
  assert.deepEqual(messages.map(message => message.type), ['dajia-saved'])
  assert.ok(logs.some(([, label, data]) => label === '收到正式保存响应' && data.event === 'before-abort'))

  const cancelled = start()
  cancelled.abort()
  assert.equal(messages.length, 1)
})
