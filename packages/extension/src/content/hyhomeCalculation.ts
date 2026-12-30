// 在页面上下文记录寰宇报表计算参数，并调用页面自身的计算任务。
(() => {
  const source = 'HYYD_HYHOME_CALCULATION'
  const trace = (stage: string) => window.postMessage({ source, type: 'trace', stage }, location.origin)
  const saveLog = '[大家养老 ABI 保存]'
  const keys = ['taskid', '_srcrptid', '_srccell', '_srcgridid', 'iscondition', 'hiddencalcparams', 'drillpath', 'bi_calc_dont_save_result', '@DDBH1', '@tk', 'hiddendrillpath', 'rptid']
  const originalOpen = XMLHttpRequest.prototype.open
  const originalSend = XMLHttpRequest.prototype.send
  const originalAbort = XMLHttpRequest.prototype.abort
  const done = XMLHttpRequest.DONE
  const requests = new WeakMap<XMLHttpRequest, { method: string; url: string }>()
  const pendingSaves = new WeakMap<XMLHttpRequest, { readResponse: (event: string) => void; stop: () => void }>()
  let dajiaMonitor: string | null = null
  XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
    pendingSaves.get(this)?.stop()
    requests.set(this, { method: method.toUpperCase(), url: String(url) })
    return (originalOpen as Function).call(this, method, url, ...rest)
  } as typeof XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.abort = function () {
    const save = pendingSaves.get(this)
    if (save) {
      // ABI 会在自己的回调中调用 abort() 回收已完成的 XHR，响应在原生调用前仍可读取。
      if (this.readyState === done) save.readResponse('before-abort')
      else save.stop()
    }
    return originalAbort.call(this)
  }
  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    try {
      const request = requests.get(this)
      const url = new URL(request?.url ?? '', location.href)
      const monitor = dajiaMonitor
      const isReportRequest = monitor && request?.method === 'POST' && url.origin === location.origin &&
        url.pathname === '/abi/eform/report.do'
      if (isReportRequest && typeof body !== 'string') {
        console.info(saveLog, '收到报表请求，发送体类型不符合现有识别条件', { bodyType: typeof body })
      }
      if (isReportRequest && typeof body === 'string') {
        const params = new URLSearchParams(body)
        const isSave = params.get('action') === 'savedata'
        const writesDatabase = params.get('type') === 'db'
        const isSubmit = params.get('submittype') === 'submit'
        if (isSave) console.info(saveLog, '捕获报表保存请求', { writesDatabase, isSubmit })
        if (isSave && writesDatabase && isSubmit) {
          const stopWatching = () => {
            pendingSaves.delete(this)
            this.removeEventListener('readystatechange', onComplete, true)
            this.removeEventListener('loadend', onComplete)
          }
          const readSaveResponse = (event: string) => {
            if (requests.get(this) !== request) { stopWatching(); return }
            stopWatching()
            const sameMonitor = dajiaMonitor === monitor
            console.info(saveLog, '收到正式保存响应', {
              event, httpStatus: this.status, responseType: this.responseType, sameMonitor
            })
            if (!sameMonitor || this.status !== 200) return
            try {
              const responseUrl = new URL(this.responseURL || url.href)
              if (responseUrl.origin !== url.origin || responseUrl.pathname !== url.pathname) {
                console.info(saveLog, '响应地址与保存请求不一致')
                return
              }
              const result = this.responseType === 'json' ? this.response : JSON.parse(this.responseText)
              const responseOk = result?.status === 200
              const dataOk = result?.data?.status === 'OK'
              console.info(saveLog, '正式保存响应校验', { responseOk, dataOk })
              if (responseOk && dataOk) {
                window.postMessage({ source, type: 'dajia-saved', monitor }, location.origin)
                console.info(saveLog, '已向内容脚本发出保存成功通知')
              }
            } catch { console.info(saveLog, '读取或转发正式保存响应失败') }
          }
          const onComplete = (event: Event) => {
            if (event.type !== 'readystatechange' || this.readyState === done) readSaveResponse(event.type)
          }
          pendingSaves.set(this, { readResponse: readSaveResponse, stop: stopWatching })
          this.addEventListener('readystatechange', onComplete, true)
          this.addEventListener('loadend', onComplete)
        }
      }
      if (url.origin === location.origin && url.pathname.endsWith('/reqmgr.do') && typeof body === 'string') {
        const params = new URLSearchParams(body)
        if (params.get('action') === 'calc' && params.has('@DDBH1') && params.has('rptid')) {
          trace('捕获到订单计算请求')
          const values = Object.fromEntries(keys.filter((key) => params.has(key)).map((key) => [key, params.get(key)!]))
          window.postMessage({ source, type: 'capture', values }, location.origin)
        }
      } else if (url.origin === location.origin && url.pathname.endsWith('/reqmgr.do') && typeof body !== 'string') trace('计算请求的格式不是文本')
    } catch { /* 不影响页面原有请求 */ }
    try {
      return originalSend.call(this, body)
    } catch (error) {
      pendingSaves.get(this)?.stop()
      throw error
    }
  }
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== source) return
    if (event.data.type === 'dajia-monitor') {
      dajiaMonitor = typeof event.data.monitor === 'string' ? event.data.monitor : null
      if (dajiaMonitor) console.info(saveLog, '页面已开启正式保存监听')
      return
    }
    if (event.data.type !== 'recalculate') return
    const values = event.data.values as Record<string, string>
    const orderNo = event.data.orderNo as string
    if (!values || !/^[A-Za-z0-9-]{6,64}$/.test(orderNo) || values['@DDBH1'] !== orderNo || values.rptid !== event.data.detailResourceId) { trace('重算参数校验失败'); return }
    try {
      trace('详情页收到重算指令')
      const page = window as any
      if (typeof page.createCalcReqTask !== 'function') throw new Error('页面不支持报表计算')
      const task = page.createCalcReqTask()
      let finished = false
      const fail = () => { if (finished) return; finished = true; trace('报表计算超时或未返回结果'); try { task.cancel?.() } catch { /* 任务可能已经结束 */ }; window.postMessage({ source, type: 'failure' }, location.origin) }
      const timeout = window.setTimeout(fail, 15000)
      for (const key of keys) if (key !== 'rptid' && typeof values[key] === 'string') task.setProperty(key, values[key])
      task.setCalcReportId(values.rptid)
      task.setResultTarget('none')
      task.setOnFinish((result: { getId?: () => unknown }) => {
        if (finished) return
        const id = result?.getId?.()
        if (typeof id !== 'string' || !id) { window.clearTimeout(timeout); fail(); return }
        finished = true
        window.clearTimeout(timeout)
        trace('计算返回新报表ID')
        const next = new URL(location.href)
        next.searchParams.set('resid', id)
        next.searchParams.delete('calcnow')
        location.assign(next.href)
      })
      trace('开始执行报表计算')
      task.execute()
    } catch (error) { trace('调用报表计算时报错'); console.error('[寰宇订单刷新] 报表计算失败', error); window.postMessage({ source, type: 'failure' }, location.origin) }
  })
})()
