import { HYHOME_CONFIG_KEY, normalizeHyhomeSites, siteForUrl } from '../hyhomeConfig'

type PageKind = 'list' | 'detail' | 'other'
const sourceIdPattern = /\bvar\s+g_srcresid\s*=\s*["']([^"']+)["']/m
let pageKind: PageKind | null = null
let detailHeartbeat: number | null = null
let focusHeartbeat: number | null = null
let scheduledScan: number | null = null
let lastDetailOrderNo: string | null | undefined
let site = siteForUrl(normalizeHyhomeSites(null), location.href)
let dajiaWatch: { orderNo: string; monitor: string; enabled: boolean } | undefined
let retryDajiaCheckAfter = 0
const pageListeners = new AbortController()
const saveLog = '[大家养老 ABI 保存]'

function clearDajiaWatch() {
  if (dajiaWatch) window.postMessage({ source: 'HYYD_HYHOME_CALCULATION', type: 'dajia-monitor', monitor: null }, location.origin)
  dajiaWatch = undefined
}

function stopHeartbeats() {
  if (detailHeartbeat !== null) window.clearInterval(detailHeartbeat)
  if (focusHeartbeat !== null) window.clearInterval(focusHeartbeat)
  detailHeartbeat = focusHeartbeat = null
}

function stopDetector() {
  if (pageListeners.signal.aborted) return
  pageListeners.abort()
  observer.disconnect()
  stopHeartbeats()
  if (scheduledScan !== null) window.clearTimeout(scheduledScan)
  scheduledScan = null
  clearDajiaWatch()
}

function extensionContextActive() {
  if (pageListeners.signal.aborted) return false
  try {
    if (chrome.runtime?.id) return true
  } catch { /* 扩展重载后旧页面的 API 可能已失效。 */ }
  stopDetector()
  return false
}

async function sendPageEvent(data: { kind: string; [key: string]: unknown }): Promise<{ enabled?: boolean; ok?: boolean } | undefined> {
  if (!extensionContextActive()) return
  try {
    return await chrome.runtime.sendMessage({ type: 'HYHOME_PAGE_EVENT', ...data })
  } catch (error) {
    // 上下文失效时 sendMessage 可能同步抛错，普通通信失败仍可随下一次心跳重试。
    if (/extension context invalidated/i.test(String(error))) stopDetector()
    else extensionContextActive()
  }
}

function watchDajiaOrder(orderNo: string | null, resourceId: string | null) {
  if (!extensionContextActive()) return
  if (orderNo && dajiaWatch?.orderNo === orderNo) return
  clearDajiaWatch()
  if (!orderNo || !resourceId || resourceId !== site?.detailResourceId || Date.now() < retryDajiaCheckAfter) return
  const monitor = crypto.getRandomValues(new Uint32Array(4)).join('-')
  const watch = { orderNo, monitor, enabled: false }
  dajiaWatch = watch
  void sendPageEvent({ kind: 'dajia-check', formOrderNo: orderNo, resourceId })
    .then((result) => {
      if (dajiaWatch !== watch) return
      if (typeof result?.enabled !== 'boolean') { retryDajiaCheckAfter = Date.now() + 5_000; clearDajiaWatch(); return }
      watch.enabled = result.enabled
      if (watch.enabled) {
        console.info(saveLog, '订单具备监听资格', { orderNo: watch.orderNo })
        window.postMessage({ source: 'HYYD_HYHOME_CALCULATION', type: 'dajia-monitor', monitor: watch.monitor }, location.origin)
      }
    })
}

function sourceResourceId(): string | null {
  for (const script of document.scripts) {
    const match = script.textContent?.match(sourceIdPattern)
    if (match) return match[1]
  }
  return null
}

function send(kind: PageKind | 'selected' | 'leave', orderNo?: string, channelOrderNo?: string): void {
  const formOrderNo = kind === 'detail' ? readDetailOrderNo() : undefined
  void sendPageEvent({ kind, orderNo, channelOrderNo, formOrderNo, at: performance.timeOrigin + performance.now() })
}

function readDetailOrderNo(): string | null {
  const report = document.querySelector('#reportbody')
  if (!report) return null
  const candidates = new Set<string>()
  const roots: ParentNode[] = [report]
  const seen = new Set<ParentNode>()
  while (roots.length > 0) {
    const root = roots.shift()!
    if (root === document && candidates.size > 0) continue
    if (seen.has(root)) continue
    seen.add(root)
    for (const label of root.querySelectorAll<HTMLElement>('td,th,label,span,div')) {
      if ((label.textContent ?? '').replace(/[\s:：]/g, '') !== '订单号') continue
      if (label.getClientRects().length === 0) continue
      // 表格标签常被 span/div 包住，先找到所属单元格，再读紧邻的值单元格。
      const labelCell = label.closest('td,th')
      const valueCell = labelCell?.nextElementSibling ?? label.nextElementSibling
      if (!valueCell || valueCell.getClientRects().length === 0) continue
      const value = (valueCell.querySelector('input') as HTMLInputElement | null)?.value ?? valueCell.textContent ?? ''
      const normalized = value.replace(/\s/g, '').trim()
      if (/^[A-Za-z0-9-]{6,64}$/.test(normalized)) candidates.add(normalized)
    }
    if (candidates.size === 0) {
      const visibleText = root instanceof Document ? root.body?.innerText : (root as HTMLElement).innerText
      for (const match of (visibleText ?? '').matchAll(/(?:^|\n)\s*订单号[\s:：]+([A-Za-z0-9-]{6,64})(?=\s|$)/g)) {
        candidates.add(match[1])
      }
    }
    // 少数报表把内容写入 reportbody 下的子 frame；只读取同源内容。
    for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe')) {
      try {
        if (frame.contentDocument) roots.push(frame.contentDocument)
      } catch { /* 跨域 frame 不可读，保持校验失败 */ }
    }
    if (root === report) roots.push(document)
  }
  return candidates.size === 1 ? [...candidates][0] : null
}

function scan(): void {
  if (!extensionContextActive()) return
  if (!site) {
    clearDajiaWatch()
    pageKind = null
    stopHeartbeats()
    return
  }
  const resourceId = sourceResourceId()
  const next: PageKind = resourceId === site.detailResourceId &&
    document.querySelector('#reportbody') !== null
      ? 'detail'
      : resourceId === site.listResourceId ? 'list' : 'other'
  if (next !== pageKind) {
    pageKind = next
    lastDetailOrderNo = next === 'detail' ? readDetailOrderNo() : undefined
    send(next)
  } else if (next === 'detail') {
    const currentOrderNo = readDetailOrderNo()
    if (currentOrderNo !== lastDetailOrderNo) {
      lastDetailOrderNo = currentOrderNo
      send('detail')
    }
  }
  if (pageListeners.signal.aborted) return
  if (next === 'detail' && detailHeartbeat === null) {
    detailHeartbeat = window.setInterval(() => {
      send('detail')
      watchDajiaOrder(readDetailOrderNo(), sourceResourceId())
    }, 5_000)
    focusHeartbeat = window.setInterval(() => {
      void sendPageEvent({ kind: 'focus-check' })
    }, 1_000)
  } else if (next !== 'detail' && detailHeartbeat !== null) {
    stopHeartbeats()
  }
  if (next === 'detail') watchDajiaOrder(lastDetailOrderNo ?? null, resourceId)
  else clearDajiaWatch()
}

document.addEventListener('click', (event) => {
  const link = (event.target as Element | null)?.closest('a')
  if (!link || link.textContent?.trim() !== '订单维护') return
  const row = link.closest('tr')
  const orderNo = row?.querySelector('[id^="GRID1.A"]')?.textContent?.trim()
  const channelOrderNo = row?.querySelector('[id^="GRID1.D"]')?.textContent?.trim()
  if (orderNo && /^[A-Za-z0-9-]{6,64}$/.test(orderNo)) send('selected', orderNo, channelOrderNo ?? '')
}, { capture: true, signal: pageListeners.signal })

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'HYYD_HYHOME_CALCULATION') return
  if (event.data?.type === 'capture' && pageKind === 'list') void sendPageEvent({ kind: 'calculation', values: event.data.values })
  if (event.data?.type === 'failure' && pageKind === 'detail') void sendPageEvent({ kind: 'refresh-failed' })
  if (event.data?.type === 'trace') void sendPageEvent({ kind: 'trace', stage: event.data.stage })
  if (event.data.type !== 'dajia-saved') return
  const watch = dajiaWatch
  const sameMonitor = Boolean(watch?.enabled && watch.monitor === event.data.monitor)
  const isDetail = pageKind === 'detail'
  const sameOrder = Boolean(watch && sameMonitor && isDetail && readDetailOrderNo() === watch.orderNo)
  console.info(saveLog, '内容脚本收到保存通知', { sameMonitor, isDetail, sameOrder })
  if (!watch || !sameMonitor || !sameOrder) return
  const orderNo = watch.orderNo
  console.info(saveLog, '向扩展后台转发保存通知', { orderNo })
  void sendPageEvent({ kind: 'dajia-saved', formOrderNo: orderNo, resourceId: sourceResourceId() }).then(result => {
    console.info(saveLog, '扩展后台消息应答', { orderNo, received: result?.ok === true })
  })
}, { signal: pageListeners.signal })

window.addEventListener('pagehide', () => {
  clearDajiaWatch()
  if (pageKind === 'detail') send('leave')
  stopHeartbeats()
}, { signal: pageListeners.signal })

function onConfigChanged(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (!extensionContextActive()) return
  if (area !== 'local' || !changes[HYHOME_CONFIG_KEY]) return
  clearDajiaWatch()
  site = siteForUrl(normalizeHyhomeSites(changes[HYHOME_CONFIG_KEY].newValue), location.href)
  scan()
}

function onExtensionMessage(message: { type?: string; orderNo?: string; detailResourceId?: string; values?: Record<string, string> }, _sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) {
  if (!extensionContextActive()) return
  if (message?.type === 'HYHOME_RESET_MASTER_DATA') {
    if (pageKind !== 'detail') { sendResponse({ resetButton: 'not-detail' }); return }
    if (!message.orderNo || readDetailOrderNo() !== message.orderNo) { sendResponse({ resetButton: 'order-mismatch' }); return }
    const elements = [...document.querySelectorAll<HTMLElement>('button, input[type="button"], input[type="submit"], a, [role="button"]')]
    const matches = elements.filter((element) => {
      const label = element instanceof HTMLInputElement ? element.value : element.textContent ?? ''
      return label.trim() === '重置维表' && element.getClientRects().length > 0
    })
    if (matches.length === 1) {
      try { matches[0].click(); sendResponse({ resetButton: 'clicked' }) }
      catch { sendResponse({ resetButton: 'click-error' }) }
    }
    else { console.warn('[寰宇订单刷新] 未找到唯一可见的重置维表按钮，继续刷新订单'); sendResponse({ resetButton: matches.length === 0 ? 'not-found' : 'multiple' }) }
    return
  }
  if (message?.type === 'HYHOME_REFRESH_ORDER_FORM' && pageKind === 'detail') {
    if (!message.orderNo || !site || readDetailOrderNo() !== message.orderNo || message.detailResourceId !== site.detailResourceId || !message.values) { console.warn('[寰宇订单刷新] 详情页校验失败，未发起计算'); return }
    window.postMessage({ source: 'HYYD_HYHOME_CALCULATION', type: 'recalculate', orderNo: message.orderNo, detailResourceId: site.detailResourceId, values: message.values }, location.origin)
  }
}
const observer = new MutationObserver(() => {
  if (scheduledScan !== null) return
  scheduledScan = window.setTimeout(() => { scheduledScan = null; scan() }, 100)
})
observer.observe(document.documentElement, { childList: true, subtree: true })

async function startDetector() {
  if (!extensionContextActive()) return
  try {
    chrome.storage.onChanged.addListener(onConfigChanged)
    chrome.runtime.onMessage.addListener(onExtensionMessage)
    const stored = await chrome.storage.local.get(HYHOME_CONFIG_KEY)
    site = siteForUrl(normalizeHyhomeSites(stored[HYHOME_CONFIG_KEY]), location.href)
    scan()
  } catch (error) {
    if (/extension context invalidated/i.test(String(error))) stopDetector()
    else if (extensionContextActive()) console.warn('[寰宇订单识别] 初始化失败', error)
  }
}

void startDetector()
