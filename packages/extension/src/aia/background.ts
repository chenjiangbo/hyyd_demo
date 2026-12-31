import { errorText, object, type JsonObject } from '../pinganHealth/types';
import {
  AIA_API, AIA_COLLECT_ALARM, AIA_COLLECT_MINUTES, AIA_PAGE, AIA_PAUSED_KEY, AIA_PROBE_ALARM,
  AIA_PROBE_ENABLED_KEY, AIA_STATES, AIA_STATUS_KEY,
  aiaListBody, aiaPage, aiaTaskNo, isAiaAppPage, isAiaState, type AiaCollectionStatus, type AiaState
} from './collection';
import { saveAiaEvent, saveAiaOrder, saveAiaRun, type AiaOrderResult, type AiaRunLog } from './localStore';
import { createAiaProbe } from './probe';
import { AiaDetailResponseError, AiaSessionError, aiaSource, findAiaPageSession, readAiaAccount, readAiaAuthorization,
  refreshAiaSession, sameAiaSession, type AiaSession } from './source';

const sessionKey = 'aiaTaskSession';
const rejectedSessionKey = 'aiaRejectedCollectionSession';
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

export function registerAiaCollection(backend: Backend): void {
  const ownNonces = new Set<string>();
  const observed = new Map<string, { token: string; nonce: string; documentId: string }>();
  const source = aiaSource(ownNonces);
  const loginProbe = createAiaProbe(source, getSession);
  const filter: chrome.webRequest.RequestFilter = { urls: [AIA_API + 'list*', AIA_API + 'queryMessageList*'], types: ['xmlhttprequest'] };
  let collecting = false;
  let collectAgain = false;

  async function updateSchedule() {
    const flags = await settings();
    const active = await getSession();
    if (!active) {
      await chrome.alarms.clear(AIA_COLLECT_ALARM);
      if (flags.collect && !collecting) {
        const previous = (await chrome.storage.local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY] as AiaCollectionStatus | undefined;
        await saveCollection({ orderCount: 0, errorCount: 0, ...previous, state: 'waiting', error: undefined });
      }
      return;
    }
    if (!flags.collect) await chrome.alarms.clear(AIA_COLLECT_ALARM);
  }

  async function rememberSession(observed: AiaSession, previous?: AiaSession) {
    const rejected = (await chrome.storage.session.get(rejectedSessionKey))[rejectedSessionKey];
    if (sameAiaSession(rejected, observed)) return previous;
    const active = previous?.tabId === observed.tabId ? refreshAiaSession(previous, observed) : observed;
    if (active !== previous) await chrome.storage.session.set({ [sessionKey]: active });
    return active;
  }

  async function resolveCollectionSession() {
    return navigator.locks.request(sessionKey, async () => {
      const previous = await getSession();
      const observed = await findAiaPageSession(previous?.tabId);
      return observed ? rememberSession(observed, previous) : previous;
    });
  }

  async function forgetSession(id: string, error: string, rejected = false) {
    await navigator.locks.request(sessionKey, async () => {
      const active = await getSession();
      if (active?.id !== id) return;
      if (rejected) {
        const { tabId, documentId, token } = active;
        await chrome.storage.session.set({ [rejectedSessionKey]: { tabId, documentId, token } });
      }
      await chrome.storage.session.remove(sessionKey);
      await updateSchedule();
      await saveDebug(saveAiaEvent({ source: 'session', state: 'expired', at: new Date().toISOString(), error }));
    });
  }

  async function attach(tabId: number, { documentId, token, nonce }: { documentId: string; token: string; nonce: string }) {
    const active = await navigator.locks.request(sessionKey, async () => {
      const flags = await settings();
      if (!flags.collect && !flags.probe) return;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!isAiaAppPage(tab?.url)) return;
      const authorization = await readAiaAuthorization(tabId, documentId, nonce);
      return rememberSession({ id: crypto.randomUUID(), tabId, documentId, token, authorization, observedAt: Date.now() },
        await getSession());
    });
    if (active) void loginProbe.identify(active).catch(() => undefined);
    await collect();
  }

  async function collect() {
    if (collecting) { collectAgain = true; return; }
    collecting = true;
    let active: AiaSession | undefined;
    let stage = '识别登录账号';
    try {
      if (!(await settings()).collect) return;
      active = await resolveCollectionSession();
      if (!active) {
        await updateSchedule();
        return;
      }
      const userId = await readAiaAccount(active);
      stage = '安排采集';
      const now = Date.now();
      const next = (await chrome.storage.session.get(collectNextKey))[collectNextKey] as Record<string, number> | undefined;
      if ((await getSession())?.id !== active.id || !(await settings()).collect) return;
      const dueAt = next?.[userId] ?? 0;
      if (dueAt > now) {
        const alarm = await chrome.alarms.get(AIA_COLLECT_ALARM);
        if (alarm?.periodInMinutes !== AIA_COLLECT_MINUTES || Math.abs(alarm.scheduledTime - dueAt) >= 1000) {
          await chrome.alarms.create(AIA_COLLECT_ALARM, { when: dueAt, periodInMinutes: AIA_COLLECT_MINUTES });
        }
        return;
      }
      const when = now + AIA_COLLECT_MINUTES * 60_000;
      await chrome.storage.session.set({ [collectNextKey]: { ...next, [userId]: when } });
      await chrome.alarms.create(AIA_COLLECT_ALARM, { when, periodInMinutes: AIA_COLLECT_MINUTES });
      const interrupted = await capture(active, userId, now);
      if (interrupted) {
        const nextByUser = (await chrome.storage.session.get(collectNextKey))[collectNextKey] as Record<string, number> | undefined;
        if (nextByUser?.[userId] === when) {
          delete nextByUser[userId];
          await chrome.storage.session.set({ [collectNextKey]: nextByUser });
        }
      }
    } catch (error) {
      const message = errorText(error);
      if (active && error instanceof AiaSessionError) await forgetSession(active.id, message, true);
      await saveDebug(saveAiaEvent({ at: new Date().toISOString(), source: 'collection', stage, state: 'error', error: message }));
      await saveCollection({ state: error instanceof AiaSessionError ? 'waiting' : 'error', orderCount: 0,
        errorCount: 1, error: message });
    } finally {
      collecting = false;
      if (collectAgain) {
        collectAgain = false;
        void collect().catch(() => undefined);
      }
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
    let interrupted = false;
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
      if ((await getSession())?.id !== active.id) throw new AiaSessionError('友邦登录会话已切换');
      return true;
    };
    const readDetail = async (taskNo: string, taskStatus: AiaState) => {
      try {
        return object(await source(active, { taskNo }));
      } catch (error) {
        if (!(error instanceof AiaDetailResponseError) || !(await mayContinue())) throw error;
        try {
          await source(active, { list: aiaListBody(taskStatus, 1), probe: 'collection' });
        } catch (checkError) {
          const message = `${error.message}，列表复查失败：${errorText(checkError)}`;
          if (checkError instanceof AiaSessionError) throw new AiaSessionError(message);
          throw new Error(message);
        }
        throw new Error(`${error.message}，列表复查仍可访问`);
      }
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
                  const detailJson = await readDetail(taskNo, taskStatus);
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
      if (error instanceof AiaSessionError) {
        interrupted = true;
        await forgetSession(active.id, status.error ?? '友邦登录会话失效', true);
      }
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
    return interrupted;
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
    if (details.tabId >= 0 && details.frameId === 0 && details.method === 'POST' && details.statusCode === 200 &&
        details.initiator === new URL(AIA_PAGE).origin && details.url.split('?')[0] === AIA_API + 'queryMessageList') {
      void loginProbe.identify().catch(() => undefined);
      void collect().catch(() => undefined);
      return;
    }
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
    if (active?.tabId === tabId) await forgetSession(active.id, '原友邦标签页已关闭或离开友邦系统');
  }
  function onTabDeparted(tabId: number) {
    void tabDeparted(tabId).catch(() => undefined);
    void loginProbe.tabDeparted(tabId).catch(() => undefined);
  }
  chrome.tabs.onRemoved.addListener(onTabDeparted);
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.url && !isAiaAppPage(change.url)) onTabDeparted(tabId);
    if ((change.url || change.status === 'complete') && isAiaAppPage(change.url ?? tab.url)) {
      void loginProbe.identify().catch(() => undefined);
      void collect().catch(() => undefined);
    }
  });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === AIA_COLLECT_ALARM) void collect().catch(() => undefined);
    if (alarm.name === AIA_PROBE_ALARM) void loginProbe.tick().catch(() => undefined);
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
    if (area === 'local' && changes[AIA_PROBE_ENABLED_KEY]) void loginProbe.settingsChanged().catch(() => undefined);
  });
  void settingsChanged().catch(() => undefined);
  void loginProbe.identify().catch(() => undefined);
}
