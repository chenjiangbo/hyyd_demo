import { errorText, object, type JsonObject } from '../pinganHealth/types';
import {
  AIA_API, AIA_COLLECT_ALARM, AIA_COLLECT_MINUTES, AIA_PAGE, AIA_PAUSED_KEY, AIA_PROBE_ALARM,
  AIA_PROBE_ENABLED_KEY, AIA_PROBE_MINUTES, AIA_PROBE_STATUS_KEY, AIA_STATES, AIA_STATUS_KEY,
  aiaListBody, aiaPage, aiaTaskNo, isAiaState, isAiaTaskPage, type AiaCollectionStatus, type AiaProbeStatus
} from './collection';
import { saveAiaEvent, saveAiaOrder, saveAiaRun, type AiaOrderResult, type AiaRunLog } from './localStore';
import { AiaSessionError, aiaSource, readAiaAccount, readAiaAuthorization, type AiaSession } from './source';

const sessionKey = 'aiaTaskSession';
const collectNextKey = 'aiaCollectionNext';
type Backend = (path: string, init: RequestInit) => Promise<unknown>;

async function settings() {
  const values = await chrome.storage.local.get([AIA_PAUSED_KEY, AIA_PROBE_ENABLED_KEY]);
  return { collect: values[AIA_PAUSED_KEY] === false, probe: values[AIA_PROBE_ENABLED_KEY] === true };
}

async function getSession(): Promise<AiaSession | undefined> {
  return (await chrome.storage.session.get(sessionKey))[sessionKey];
}

function saveCollection(status: AiaCollectionStatus) {
  return chrome.storage.local.set({ [AIA_STATUS_KEY]: status });
}

function saveDebug(record: Promise<void>) {
  return record.catch(() => { console.warn('[友邦] 本地采集记录保存失败'); });
}

async function saveProbe(status: AiaProbeStatus, source: 'probe' | 'session' = 'probe') {
  const update = chrome.storage.local.set({ [AIA_PROBE_STATUS_KEY]: status });
  if (status.state === 'waiting') return update;
  await Promise.all([update, saveDebug(saveAiaEvent({ ...status, at: status.at ?? new Date().toISOString(), source }))]);
}

export function registerAiaCollection(backend: Backend): void {
  const ownNonces = new Set<string>();
  const observed = new Map<string, { token: string; nonce: string; documentId: string }>();
  const source = aiaSource(ownNonces);
  const filter: chrome.webRequest.RequestFilter = { urls: [AIA_API + 'list*'], types: ['xmlhttprequest'] };
  let collecting = false;
  let probing = false;

  async function updateSchedule() {
    const flags = await settings();
    const active = await getSession();
    if (!active) {
      await Promise.all([chrome.alarms.clear(AIA_COLLECT_ALARM), chrome.alarms.clear(AIA_PROBE_ALARM)]);
      if (flags.collect && !collecting) {
        const previous = (await chrome.storage.local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY] as AiaCollectionStatus | undefined;
        await saveCollection({ orderCount: 0, errorCount: 0, ...previous, state: 'waiting', error: undefined });
      }
      return;
    }
    for (const [enabled, name, minutes] of [
      [flags.collect, AIA_COLLECT_ALARM, AIA_COLLECT_MINUTES],
      [flags.probe, AIA_PROBE_ALARM, AIA_PROBE_MINUTES]
    ] as const) {
      if (!enabled) await chrome.alarms.clear(name);
      else if ((await chrome.alarms.get(name))?.periodInMinutes !== minutes) {
        await chrome.alarms.create(name, { periodInMinutes: minutes });
      }
    }
  }

  async function forgetSession(id: string, probeStatus: AiaProbeStatus, source: 'probe' | 'session' = 'session') {
    await navigator.locks.request(sessionKey, async () => {
      if ((await getSession())?.id !== id) return;
      await chrome.storage.session.remove(sessionKey);
      await updateSchedule();
      await saveProbe(probeStatus, source);
    });
  }

  async function attach(tabId: number, { documentId, token, nonce }: { documentId: string; token: string; nonce: string }) {
    await navigator.locks.request(sessionKey, async () => {
      const flags = await settings();
      if (!flags.collect && !flags.probe) return;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!isAiaTaskPage(tab?.url)) return;
      const authorization = await readAiaAuthorization(tabId, documentId, nonce);
      const existing = await getSession();
      const sameSession = existing?.tabId === tabId && existing.documentId === documentId && existing.token === token;
      await chrome.storage.session.set({ [sessionKey]: {
        id: sameSession ? existing.id : crypto.randomUUID(), tabId, documentId, token, authorization, observedAt: Date.now()
      } satisfies AiaSession });
      if (flags.probe) {
        await chrome.alarms.clear(AIA_PROBE_ALARM);
        await saveProbe({ state: 'waiting' });
      }
      await updateSchedule();
    });
    await collect();
  }

  async function collect() {
    if (collecting) return;
    collecting = true;
    let active: AiaSession | undefined;
    let stage = '识别登录账号';
    try {
      if (!(await settings()).collect) return;
      active = await getSession();
      if (!active) return;
      const userId = await readAiaAccount(active);
      stage = '安排采集';
      const now = Date.now();
      const next = (await chrome.storage.session.get(collectNextKey))[collectNextKey] as Record<string, number> | undefined;
      if ((next?.[userId] ?? 0) > now) return;
      if ((await getSession())?.id !== active.id || !(await settings()).collect) return;
      const when = now + AIA_COLLECT_MINUTES * 60_000;
      await chrome.storage.session.set({ [collectNextKey]: { ...next, [userId]: when } });
      await chrome.alarms.create(AIA_COLLECT_ALARM, { when, periodInMinutes: AIA_COLLECT_MINUTES });
      await capture(active, userId, now);
    } catch (error) {
      const message = errorText(error);
      if (active && error instanceof AiaSessionError) await forgetSession(active.id, { state: 'expired', error: message });
      await saveDebug(saveAiaEvent({ at: new Date().toISOString(), source: 'collection', stage, state: 'error', error: message }));
      await saveCollection({ state: error instanceof AiaSessionError ? 'waiting' : 'error', orderCount: 0,
        errorCount: 1, error: message });
    } finally {
      collecting = false;
    }
  }

  async function capture(active: AiaSession, userId: string, now: number) {
    const runId = crypto.randomUUID();
    const submit = (path: string, payload: JsonObject) => backend('/api/v1/aia/' + path, {
      method: 'POST', body: JSON.stringify({ ...payload, runId, userId }), signal: AbortSignal.timeout(20_000)
    });
    const startedAt = new Date(now).toISOString();
    const status: AiaCollectionStatus = { state: 'running', orderCount: 0, errorCount: 0, startedAt };
    const pageReads: AiaRunLog['pageReads'] = [];
    const errors: AiaRunLog['errors'] = [];
    let stage = '启动采集批次';
    let taskNo: string | undefined;
    let started = false;
    const checkpoint = (finishedAt?: string) => Promise.all([
      saveCollection(status), saveDebug(saveAiaRun({ ...status, runId, userId, startedAt, finishedAt, pageReads, errors }))
    ]);
    const fail = (error: unknown) => {
      status.errorCount++;
      status.error = errorText(error);
      errors.push({ at: new Date().toISOString(), stage, message: status.error,
        taskStatus: status.taskStatus, page: status.page, taskNo });
    };
    const mayContinue = async () => {
      if (!(await settings()).collect) { status.state = 'paused'; return false; }
      if ((await getSession())?.id !== active.id) throw new AiaSessionError('友邦登录或任务页已切换');
      return true;
    };

    await checkpoint();
    try {
      await submit('runs/start', {});
      started = true;
      const seen = new Set<string>();
      for (const taskStatus of AIA_STATES) {
        let pages = 1;
        for (let page = 1; page <= pages && await mayContinue(); page++) {
          status.taskStatus = taskStatus;
          status.page = page;
          stage = '查询任务列表';
          taskNo = undefined;
          try {
            const list = aiaPage(await source(active, { list: aiaListBody(taskStatus, page) }), page);
            pages = list.pages;
            status.pages = pages;
            pageReads.push({ at: new Date().toISOString(), taskStatus, page, pages, recordCount: list.records.length });
            for (const value of list.records) {
              stage = '读取列表记录';
              taskNo = undefined;
              if (!(await mayContinue())) break;
              try {
                const listJson = object(value);
                taskNo = aiaTaskNo(listJson.taskNo);
                if (listJson.status !== taskStatus || seen.has(taskNo)) continue;
                const order: AiaOrderResult = { runId, userId, taskNo, status: taskStatus, listJson,
                  capturedAt: new Date().toISOString(), uploaded: false };
                let included = true;
                try {
                  stage = '查询订单详情';
                  const detailJson = object(await source(active, { taskNo }));
                  if (detailJson.taskNo !== taskNo || detailJson.caseNo !== listJson.caseNo) {
                    throw new Error('友邦详情与列表的任务或案件编号不一致');
                  }
                  if (!isAiaState(detailJson.status)) { included = false; continue; }
                  order.status = detailJson.status;
                  order.detailJson = detailJson;
                  if (!(await mayContinue())) break;
                  stage = '上传订单到后台';
                  const result = object(await submit('orders', { listJson, detailJson }));
                  if (result.saved !== true) throw new Error('后台未确认友邦任务写入');
                  order.uploaded = true;
                  seen.add(taskNo);
                  status.orderCount++;
                } finally {
                  if (included) await saveDebug(saveAiaOrder(order));
                }
              } catch (error) {
                if (error instanceof AiaSessionError) throw error;
                fail(error);
              }
            }
          } catch (error) {
            if (error instanceof AiaSessionError) throw error;
            fail(error);
          }
          await checkpoint();
        }
        if (status.state === 'paused') break;
      }
      if (status.state === 'running') status.state = status.errorCount
        ? status.orderCount ? 'partial_failure' : 'error' : 'completed';
    } catch (error) {
      fail(error);
      status.state = status.orderCount ? 'partial_failure' : 'error';
      if (error instanceof AiaSessionError) await forgetSession(active.id, { state: 'expired', error: status.error });
    }
    if (started) {
      stage = '完成采集批次';
      taskNo = undefined;
      try {
        await submit('runs/finish', { state: status.state, orderCount: status.orderCount, errorCount: status.errorCount });
      } catch (error) {
        fail(error);
        status.state = status.orderCount ? 'partial_failure' : 'error';
      }
    }
    await checkpoint(new Date().toISOString());
  }

  async function probe() {
    if (probing) return;
    probing = true;
    try {
      if (!(await settings()).probe) return;
      const active = await getSession();
      if (!active) return;
      const at = new Date().toISOString();
      try {
        await source(active, { list: aiaListBody('01', 1), probe: true });
        const current = await getSession();
        if (current?.id === active.id && current.observedAt === active.observedAt && (await settings()).probe) {
          await saveProbe({ state: 'success', at, since: active.observedAt });
        }
      } catch (error) {
        const message = errorText(error);
        if (error instanceof AiaSessionError) await forgetSession(active.id, { state: 'expired', at, error: message }, 'probe');
        else if ((await getSession())?.id === active.id && (await settings()).probe) {
          await saveProbe({ state: 'error', at, error: message });
        }
      }
    } finally {
      probing = false;
    }
  }

  chrome.webRequest.onBeforeSendHeaders.addListener(details => {
    if (details.tabId < 0 || details.frameId !== 0 || details.method !== 'POST' ||
      details.initiator !== new URL(AIA_PAGE).origin || new URL(details.url).pathname !== new URL(AIA_API + 'list').pathname) return;
    const token = details.requestHeaders?.find(header => header.name.toLowerCase() === 'token')?.value;
    const nonce = details.requestHeaders?.find(header => header.name.toLowerCase() === 'x-ca-nonce')?.value;
    if (token && /^[!-~]{1,4096}$/.test(token) && nonce && !ownNonces.has(nonce) && details.documentId) {
      observed.set(details.requestId, { token, nonce, documentId: details.documentId });
    }
  }, filter, ['requestHeaders']);
  chrome.webRequest.onCompleted.addListener(details => {
    const request = observed.get(details.requestId);
    observed.delete(details.requestId);
    if (request && details.statusCode === 200) {
      void attach(details.tabId, request).catch(error => saveDebug(saveAiaEvent({ at: new Date().toISOString(),
        source: 'session', stage: '读取页面会话', state: 'error', error: errorText(error) })));
    }
  }, filter);
  chrome.webRequest.onErrorOccurred.addListener(details => { observed.delete(details.requestId); }, filter);
  chrome.webRequest.onBeforeRedirect.addListener(details => { observed.delete(details.requestId); }, filter);

  async function tabDeparted(tabId: number) {
    const active = await getSession();
    if (active?.tabId === tabId) await forgetSession(active.id, { state: 'expired', error: '友邦任务页已离开' });
  }
  chrome.tabs.onRemoved.addListener(tabId => void tabDeparted(tabId).catch(() => undefined));
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.url && !isAiaTaskPage(change.url)) void tabDeparted(tabId).catch(() => undefined);
  });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === AIA_COLLECT_ALARM) void collect().catch(() => undefined);
    if (alarm.name === AIA_PROBE_ALARM) void probe().catch(() => undefined);
  });

  async function settingsChanged() {
    await navigator.locks.request(sessionKey, async () => {
      const flags = await settings();
      if (!flags.collect && !flags.probe) await chrome.storage.session.remove(sessionKey);
      await updateSchedule();
    });
    await collect();
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[AIA_PAUSED_KEY] || changes[AIA_PROBE_ENABLED_KEY])) {
      void settingsChanged().catch(() => undefined);
    }
  });
  void updateSchedule().catch(() => undefined);
}
