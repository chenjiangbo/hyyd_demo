import {
  errorText, feedbackWindow, HEALTH_AUDIT_ORIGIN, HEALTH_DETAIL_PATH, HEALTH_LIST_PATH, HEALTH_ORIGIN,
  HEALTH_LOGIN_KEY, HEALTH_PAUSED_KEY, HEALTH_POLL_INTERVAL_MS, HEALTH_STATUS_KEY, identifier, isHealthPage, object,
  type JsonObject
} from './types';
import { saveHealthRecord } from './localStore';

type SourceSession = { userId: string; headers: Record<string, string>; fromPage?: boolean };
type Lease = { runId: string; tabId: number; documentId?: string; startedAt: string; windowStart: string; windowEnd: string };
type Backend = (path: string, init: RequestInit) => Promise<unknown>;
const scopeKey = (tabId: number) => `pinganHealthSource:${tabId}`;
const leaseKey = (userId: string) => `pinganHealthLease:${userId}`;
const tabRunKey = (tabId: number) => `pinganHealthRun:${tabId}`;
const scheduleKey = (userId: string) => `pinganHealthNext:${userId}`;
const listRoute = { urls: [HEALTH_ORIGIN + HEALTH_LIST_PATH], types: ['xmlhttprequest'] as const };
const sourceHeaders = new Set([
  'accept', 'appid', 'authtoken', 'env', 'orgid', 'requestid', 'serverchannel',
  'token', 'userid', 'username', 'userno', 'usertype'
]);
const auditPath = '/mhis-audit/sop/task_flow/api/';
// Workbench headers observed for the院端 application. A native list request takes precedence when available.
const workbenchHeaders = {
  accept: 'application/json',
  appid: '2f59c73e-3099-4f00-9c22-2e3f6ae773e5',
  env: 'micro-app',
  orgid: '0|d012b72d-3ad5-4c6c-ae3e-a0bc305c2135',
  usertype: '1rF#@:e'
};

function loginFromPage(value: unknown): SourceSession | undefined {
  if (!value) return;
  const login = object(value);
  const token = login.token;
  if (typeof token !== 'string' || !/^[!-~]{1,2048}$/.test(token)) return;
  const userId = identifier(login.userId);
  const username = typeof login.username === 'string' && /^[ -~]{0,120}$/.test(login.username) ? login.username : '';
  return { userId, fromPage: true, headers: { ...workbenchHeaders, authtoken: token, token, username } };
}

function logEvent(runId: string, userId: string, action: string, data: JsonObject = {}) {
  return saveHealthRecord('events', {
    ...data, id: crypto.randomUUID(), runId, userId, action, at: new Date().toISOString()
  });
}

function auditHeaders(session: SourceSession) {
  return {
    accept: 'application/json',
    authtoken: session.headers.authtoken,
    h5version: '2025.09.11',
    operatingsystem: 'null',
    version: 'null',
    usertype: 'g4&B3$F!',
    noncestr: crypto.randomUUID().replaceAll('-', '').slice(0, 10),
    timestamp: Date.now().toString()
  };
}

async function sourceRequest(url: string, headers: Record<string, string>, body?: JsonObject) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(25_000)
  });
  if (!response.ok) throw new Error(`平安健康险返回 HTTP ${response.status}`);
  const result = object(await response.json());
  if (result.code !== 0 || result.ok !== true) {
    const code = typeof result.code === 'number' ? `（${result.code}）` : '';
    throw new Error(`平安健康险接口返回失败${code}`);
  }
  return result.data;
}

export function registerHealthCollection(backend: Backend): void {
  // Keep session headers inside the extension service worker and trusted session storage.
  // Native list requests supply the workbench's exact headers when the user opens the list.
  const observed = new Map<string, { userId: string; headers?: Record<string, string> }>();
  const filter: chrome.webRequest.RequestFilter = { ...listRoute, types: [...listRoute.types] };
  chrome.webRequest.onBeforeRequest.addListener(details => {
    if (details.tabId < 0 || details.method !== 'POST' || details.initiator !== HEALTH_ORIGIN) return;
    const bytes = details.requestBody?.raw?.[0]?.bytes;
    if (!bytes) return;
    try {
      const body = object(JSON.parse(new TextDecoder().decode(bytes)));
      if (body.ivTaskStatus === '1006') observed.set(details.requestId, { userId: identifier(body.userId) });
    } catch { /* ignore requests without a workbench account */ }
  }, filter, ['requestBody']);
  chrome.webRequest.onBeforeSendHeaders.addListener(details => {
    const item = observed.get(details.requestId);
    if (!item) return;
    item.headers = Object.fromEntries((details.requestHeaders ?? [])
      .filter(h => sourceHeaders.has(h.name.toLowerCase()) && typeof h.value === 'string')
      .map(h => [h.name.toLowerCase(), h.value!]));
  }, filter, ['requestHeaders']);
  chrome.webRequest.onErrorOccurred.addListener(details => { observed.delete(details.requestId); }, filter);
  chrome.webRequest.onBeforeRedirect.addListener(details => { observed.delete(details.requestId); }, filter);
  chrome.webRequest.onCompleted.addListener(details => {
    const item = observed.get(details.requestId);
    observed.delete(details.requestId);
    if (details.statusCode !== 200 || !item?.headers?.authtoken) return;
    void attachSession(details.tabId, { userId: item.userId, headers: item.headers }).catch(console.warn);
  }, filter);

  async function attachSession(tabId: number, session: SourceSession) {
    const key = scopeKey(tabId);
    const current = (await chrome.storage.session.get(key))[key] as SourceSession | undefined;
    if (current && current.userId !== session.userId) await clearTab(tabId);
    await chrome.storage.session.set({ [key]: session });
    await publishLogin(tabId, session.userId);
    await chrome.tabs.sendMessage(tabId, { type: 'PINGAN_HEALTH_SESSION_READY' }).catch(() => undefined);
  }

  async function publishLogin(tabId: number, userId: string) {
    const login = (await chrome.storage.session.get(HEALTH_LOGIN_KEY))[HEALTH_LOGIN_KEY];
    if (login?.tabId !== tabId || login?.userId !== userId) {
      await chrome.storage.session.set({ [HEALTH_LOGIN_KEY]: { tabId, userId } });
    }
  }

  async function clearTab(tabId: number) {
    const key = tabRunKey(tabId);
    const userId = (await chrome.storage.session.get(key))[key] as string | undefined;
    const lease = userId && (await chrome.storage.session.get(leaseKey(userId)))[leaseKey(userId)] as Lease | undefined;
    await chrome.storage.session.remove([key, scopeKey(tabId)]);
    const login = (await chrome.storage.session.get(HEALTH_LOGIN_KEY))[HEALTH_LOGIN_KEY];
    if (login?.tabId === tabId) await chrome.storage.session.remove(HEALTH_LOGIN_KEY);
    if (userId && lease && lease.tabId === tabId) {
      await chrome.storage.session.remove([leaseKey(userId), scheduleKey(userId)]);
      const status = (await chrome.storage.local.get(HEALTH_STATUS_KEY))[HEALTH_STATUS_KEY];
      const result = {
        state: 'error', orderCount: status?.runId === lease.runId ? status.orderCount ?? 0 : 0,
        errorCount: (status?.runId === lease.runId ? status.errorCount ?? 0 : 0) + 1,
        error: '采集页面已关闭或刷新'
      };
      await Promise.allSettled([
        write('runs/finish', userId, lease.runId, result),
        saveHealthRecord('runs', { ...result, userId, runId: lease.runId, startedAt: lease.startedAt,
          windowStart: lease.windowStart, windowEnd: lease.windowEnd,
          completedAt: new Date().toISOString() }),
        logEvent(lease.runId, userId, 'interrupted', { error: result.error })
      ]);
    }
  }
  chrome.tabs.onRemoved.addListener(tabId => { void clearTab(tabId).catch(console.warn); });
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    // A child frame may change the tab's loading status while the collector's document is still active.
    if (change.url && !isHealthPage(change.url)) {
      void clearTab(tabId).catch(console.warn);
    }
  });

  function write(path: string, userId: string, runId: string, body: JsonObject) {
    return backend(`/api/v1/pingan-health/${path}`, {
      method: 'POST', body: JSON.stringify({ ...body, userId, runId }), signal: AbortSignal.timeout(25_000)
    });
  }

  async function handle(message: JsonObject, tabId: number, documentId?: string) {
    const key = scopeKey(tabId);
    let session = (await chrome.storage.session.get(key))[key] as SourceSession | undefined;
    const paused = (await chrome.storage.local.get(HEALTH_PAUSED_KEY))[HEALTH_PAUSED_KEY] !== false;
    if (message.action === 'begin') {
      const pageSession = loginFromPage(object(message.body ?? {}).login);
      if (documentId && session) {
        const active = (await chrome.storage.session.get(leaseKey(session.userId)))[leaseKey(session.userId)] as Lease | undefined;
        if (active?.tabId === tabId && active.documentId && active.documentId !== documentId) {
          await clearTab(tabId);
          session = undefined;
        }
      }
      if (session && ((pageSession && session.userId !== pageSession.userId) || (!pageSession && session.fromPage))) {
        await clearTab(tabId);
        session = undefined;
      }
      if (pageSession && (!session || session.headers.authtoken !== pageSession.headers.authtoken)) {
        session = pageSession;
        await chrome.storage.session.set({ [key]: session });
      }
      if (session) await publishLogin(tabId, session.userId);
    }
    if (!session) {
      if (message.action === 'begin') return paused ? null : { waiting: true };
      throw new Error('平安健康险登录会话已失效');
    }
    const { userId } = session;
    const leaseName = leaseKey(userId);
    const next = scheduleKey(userId);
    if (message.action === 'begin') {
      if (paused) return null;
      return navigator.locks.request(leaseName, async () => {
        const state = await chrome.storage.session.get([leaseName, next]);
        const now = Date.now();
        if (state[leaseName] || (state[next] as number | undefined ?? 0) > now) return null;
        const window = feedbackWindow(new Date(now));
        const lease: Lease = { ...window, runId: crypto.randomUUID(), tabId, documentId, startedAt: new Date(now).toISOString() };
        const run = { ...window, runId: lease.runId, userId, startedAt: lease.startedAt };
        try {
          await saveHealthRecord('runs', { ...run, state: 'running', orderCount: 0, errorCount: 0 });
          await write('runs/start', userId, lease.runId, window);
        } catch (error) {
          await chrome.storage.session.set({ [next]: now + 120_000 });
          const failure = { ...run, state: 'error', error: errorText(error), orderCount: 0, errorCount: 1,
            completedAt: new Date().toISOString() };
          await Promise.allSettled([saveHealthRecord('runs', failure), logEvent(lease.runId, userId, 'start', { error: failure.error })]);
          await chrome.storage.local.set({ [HEALTH_STATUS_KEY]: failure });
          return null;
        }
        await chrome.storage.session.set({
          [leaseName]: lease, [next]: now + HEALTH_POLL_INTERVAL_MS, [tabRunKey(tabId)]: userId
        });
        return { ...window, runId: lease.runId, userId };
      });
    }

    const lease = (await chrome.storage.session.get(leaseName))[leaseName] as Lease | undefined;
    if (!lease || lease.tabId !== tabId || lease.runId !== message.runId || lease.documentId !== documentId) {
      throw new Error('平安健康险采集批次已结束或账号已切换');
    }
    const body = object(message.body ?? {});
    if (message.action === 'finish') {
      const record = { ...body, userId, runId: lease.runId, startedAt: lease.startedAt,
        windowStart: lease.windowStart, windowEnd: lease.windowEnd, completedAt: new Date().toISOString() };
      try {
        await saveHealthRecord('runs', record);
        return await write('runs/finish', userId, lease.runId, body);
      } catch (error) {
        const failure = errorText(error);
        await Promise.allSettled([
          saveHealthRecord('runs', { ...record, state: 'error', error: failure, errorCount: Number(body.errorCount ?? 0) + 1 }),
          logEvent(lease.runId, userId, 'finish', { error: failure })
        ]);
        throw error;
      }
      finally { await chrome.storage.session.remove([leaseName, tabRunKey(tabId)]); }
    }
    if (message.action === 'event') return logEvent(lease.runId, userId, 'collection', body);
    if (paused) throw new Error('平安健康险采集已暂停');

    switch (message.action) {
      case 'page': {
        const { handlerIds: _handlerIds, sequence, ...page } = body;
        await saveHealthRecord('pages', { ...page, pageNum: sequence ?? page.pageNum, sourcePageNum: page.sourcePageNum ?? page.pageNum,
          userId, runId: lease.runId, capturedAt: new Date().toISOString() });
        return write('pages', userId, lease.runId, body);
      }
      case 'order': {
        const record = { ...body, userId, runId: lease.runId, capturedAt: new Date().toISOString() };
        let uploaded = false;
        let skipped = false;
        try {
          const result = object(await write('orders', userId, lease.runId, body));
          skipped = result.saved === false;
          uploaded = !skipped;
          return result;
        } finally {
          if (!skipped) await saveHealthRecord('orders', { ...record, uploaded });
        }
      }
      case 'list': {
        const stage = body.stage;
        const early = stage === 'pending' || stage === 'working';
        const serviceParentType = early ? (body.serviceParentType === 'HC' ? 'HC' : 'C') : '';
        const dates = stage === 'pending'
          ? { orderCreateDateBegin: body.dateBegin, orderCreateDateEnd: body.dateEnd }
          : stage === 'working'
            ? { dispatchDateStart: body.dateBegin, dispatchDateEnd: body.dateEnd }
            : { orderCreateDateBegin: '', orderCreateDateEnd: '', dispatchDateStart: '', dispatchDateEnd: '',
                feedbackDateBegin: body.feedbackDateBegin, feedbackDateEnd: body.feedbackDateEnd };
        return sourceRequest(HEALTH_ORIGIN + HEALTH_LIST_PATH, session.headers, {
          ivTaskStatus: early ? '1004' : '1006',
          ...(early ? { appReceiveFlag: stage === 'pending' ? 'N' : 'Y' } : {}),
          pahOrderNo: '', policyOrderNo: '', subContractNo: '', clientName: '',
          contactMobile: '', serviceParentType, serviceChildType: early ? [] : '', serviceItemCode: early ? [] : '',
          hospitalCountry: '', hospitalProvince: '', hospitalCity: '',
          ...dates,
          pageNum: body.pageNum, pageSize: 10, userId
        });
      }
      case 'detail':
        return sourceRequest(HEALTH_ORIGIN + HEALTH_DETAIL_PATH, session.headers, {
          pahOrderNo: identifier(body.pahOrderNo), isViewOnly: body.stage === 'pending' || body.stage === 'working' ? 'false' : false
        });
      case 'tasks':
        return sourceRequest(HEALTH_AUDIT_ORIGIN + auditPath + 'task/listTask?' +
          new URLSearchParams({ orderId: identifier(body.pahOrderNo) }), auditHeaders(session));
      case 'feedback':
        return sourceRequest(HEALTH_AUDIT_ORIGIN + auditPath + 'feedback/listFeedback?' +
          new URLSearchParams({ segmentId: identifier(body.segmentId) }), auditHeaders(session));
      case 'feedbackFields':
        return sourceRequest(HEALTH_AUDIT_ORIGIN + auditPath + 'feedback/fieldRealTimeDataByFeedbackId',
          auditHeaders(session), { feedbackId: identifier(body.feedbackId) });
      default:
        throw new Error('未知的平安健康险采集操作');
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const tabId = sender.tab?.id;
    if (message?.type !== 'PINGAN_HEALTH_COLLECTION' || tabId == null || !sender.url || sender.frameId !== 0) return;
    if (!isHealthPage(sender.url) &&
        (message.action !== 'finish' || new URL(sender.url).origin !== HEALTH_ORIGIN)) return;
    void handle(message, tabId, sender.documentId).then(data => respond({ ok: true, data }),
      error => respond({ ok: false, error: errorText(error) }));
    return true;
  });
}
