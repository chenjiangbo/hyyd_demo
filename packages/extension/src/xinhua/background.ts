import { errorText, identifier, object } from '../pinganHealth/types';
import {
  isTargetState, XINHUA_ALARM, XINHUA_PAGE, XINHUA_PAUSED_KEY,
  XINHUA_PERIOD_MINUTES, XINHUA_STATUS_KEY, xinhuaOrder, xinhuaWindow, type XinhuaStatus
} from './collection';
import { saveXinhuaOrder, saveXinhuaRun, type XinhuaRunLog } from './localStore';

const listPath = '/adminapi/orderIntent/sp/getPageList';
const detailPath = '/adminapi/orderIntent/detail';
const logsPath = '/adminapi/orderIntent/log/list';
const pageSize = 20;
type Backend = (path: string, init: RequestInit) => Promise<unknown>;

class XinhuaSessionError extends Error {}

function isOrdersPage(url: string | undefined) {
  return url?.split(/[?#]/, 1)[0] === XINHUA_PAGE;
}

async function isPaused() {
  return (await chrome.storage.local.get(XINHUA_PAUSED_KEY))[XINHUA_PAUSED_KEY] !== false;
}

function saveStatus(status: XinhuaStatus) {
  return chrome.storage.local.set({ [XINHUA_STATUS_KEY]: status });
}

function sourceForTab(tabId: number) {
  let documentId: string | undefined;
  return async (path: string, params: Record<string, string>) => {
    const query = new URLSearchParams({ ...params, requestId: crypto.randomUUID() });
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, ...(documentId ? { documentIds: [documentId] } : {}) },
      world: 'MAIN',
      args: [XINHUA_PAGE, path + '?' + query.toString()],
      func: async (page, url) => {
        if (location.origin + location.pathname !== page) return { pageChanged: true };
        try {
          const response = await fetch(url, {
            credentials: 'same-origin',
            redirect: 'manual',
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(20_000)
          });
          if (response.type === 'opaqueredirect') return { redirected: true };
          if (!response.ok) return { httpStatus: response.status };
          if (!response.headers.get('content-type')?.includes('json')) {
            return { httpStatus: response.status, nonJson: true };
          }
          return { httpStatus: response.status, payload: await response.json() };
        } catch {
          return { error: '新华接口请求失败或超时' };
        }
      }
    }).catch(() => { throw new XinhuaSessionError('新华订单页已关闭或刷新'); });
    documentId = injection?.documentId;
    const result = injection?.result;
    if (!result || result.pageChanged) throw new XinhuaSessionError('新华供应商订单页已切换');
    if (result.redirected) throw new XinhuaSessionError(`新华接口 ${path} 返回重定向`);
    if (result.error) throw new Error(result.error);
    if (result.httpStatus === 401 || result.httpStatus === 403) {
      throw new XinhuaSessionError(`新华接口 ${path} 返回 HTTP ${result.httpStatus}`);
    }
    if (result.nonJson) throw new Error(`新华接口 ${path} 返回非 JSON 响应（HTTP ${result.httpStatus}）`);
    if (result.httpStatus !== 200) throw new Error(`新华接口 ${path} 返回 HTTP ${result.httpStatus}`);
    const response = object(result.payload);
    const status = Number(response.status);
    if (status === 401 || status === 403) {
      throw new XinhuaSessionError(`新华接口 ${path} 返回业务状态 ${status}（HTTP ${result.httpStatus}）`);
    }
    if (status !== 200) throw new Error(`新华接口 ${path} 业务失败${Number.isFinite(status) ? `（${status}）` : ''}`);
    return response.data;
  };
}

async function collect(backend: Backend) {
  const startedAt = new Date();
  const runId = crypto.randomUUID();
  const errors: XinhuaRunLog['errors'] = [];
  const status: XinhuaStatus = {
    state: 'running', orderCount: 0, errorCount: 0, startedAt: startedAt.toISOString()
  };
  let stage = '查找供应商订单页';
  let orderNo: string | undefined;
  const checkpoint = (finishedAt?: string) => Promise.all([
    saveStatus(status),
    saveXinhuaRun({ ...status, runId, startedAt: startedAt.toISOString(), finishedAt, errors })
  ]);
  const recordError = (error: unknown) => {
    const message = errorText(error);
    status.errorCount++;
    const context = orderNo ? `订单 ${orderNo}` : status.pageNum ? `第 ${status.pageNum} 页` : undefined;
    status.error = [context, message].filter(Boolean).join(' · ');
    errors.push({ at: new Date().toISOString(), stage, pageNum: status.pageNum, orderNo, message });
  };

  try {
    await checkpoint();
    const tabs = await chrome.tabs.query({ url: XINHUA_PAGE + '*' });
    const tab = tabs.find(candidate => candidate.active && isOrdersPage(candidate.url)) ??
      tabs.find(candidate => isOrdersPage(candidate.url));
    if (tab?.id == null) {
      status.state = 'waiting';
    } else {
      const source = sourceForTab(tab.id);
      stage = '读取新华登录账号';
      const currentUser = object(await source('/adminapi/user/current', {}));
      const userId = identifier(currentUser.username);
      status.userId = userId;
      const submit = (path: string, body: Record<string, unknown>) => backend(`/api/v1/xinhua/${path}`, {
        method: 'POST',
        body: JSON.stringify({ ...body, userId }),
        signal: AbortSignal.timeout(20_000)
      });
      stage = '校验后台员工绑定';
      await submit('identify', {});
      const window = xinhuaWindow(startedAt);
      const seen = new Set<string>();
      await checkpoint();
      for (let pageNum = 1; pageNum <= (status.totalPages ?? 1); pageNum++) {
        if (await isPaused()) { status.state = 'paused'; break; }
        status.pageNum = pageNum;
        stage = '读取订单列表';
        orderNo = undefined;
        try {
          const data = object(await source(listPath, { ...window, pageSize: String(pageSize), pageNo: String(pageNum) }));
          const pages = Number(data.pages);
          if (!Number.isSafeInteger(pages) || pages < 0 || Number(data.current) !== pageNum ||
            !Array.isArray(data.records)) throw new Error('新华列表分页数据无效');
          status.totalPages ??= pages;
          for (const value of data.records) {
            if (await isPaused()) { status.state = 'paused'; break; }
            stage = '解析列表订单';
            orderNo = undefined;
            try {
              const row = object(value);
              if (row.productOrderState || !isTargetState(row.intentBusiState)) continue;
              orderNo = identifier(row.orderNo);
              if (seen.has(orderNo)) continue;
              stage = '读取订单详情和操作记录';
              const [detail, logs] = await Promise.all([source(detailPath, { orderNo }), source(logsPath, { orderNo })]);
              const order = xinhuaOrder(orderNo, row, detail, logs);
              if (order) {
                stage = '本地保存订单';
                await saveXinhuaOrder(order);
                stage = '上传订单到后台';
                const result = object(await submit('orders', order));
                if (result.saved !== true) throw new Error('后台未确认新华订单写入');
                status.orderCount++;
              }
              seen.add(orderNo);
            } catch (error) {
              if (error instanceof XinhuaSessionError) throw error;
              recordError(error);
            }
          }
        } catch (error) {
          if (pageNum === 1 || error instanceof XinhuaSessionError) throw error;
          recordError(error);
        }
        orderNo = undefined;
        stage = '保存采集进度';
        await checkpoint();
        if (status.state === 'paused') break;
      }
      if (status.state === 'running') status.state = status.errorCount ? 'partial_failure' : 'completed';
    }
  } catch (error) {
    if (error instanceof XinhuaSessionError) status.state = status.orderCount ? 'partial_failure' : 'waiting';
    else status.state = status.orderCount ? 'partial_failure' : 'error';
    recordError(error);
  }
  await checkpoint(new Date().toISOString());
}

export function registerXinhuaCollection(backend: Backend): void {
  let running = false;

  async function run() {
    if (running) return;
    running = true;
    try {
      if (!(await isPaused())) await collect(backend);
    } finally {
      running = false;
    }
  }

  async function ensureAlarm() {
    if (await isPaused()) {
      await chrome.alarms.clear(XINHUA_ALARM);
    } else {
      const alarm = await chrome.alarms.get(XINHUA_ALARM);
      if (alarm?.periodInMinutes !== XINHUA_PERIOD_MINUTES) {
        await chrome.alarms.create(XINHUA_ALARM, { periodInMinutes: XINHUA_PERIOD_MINUTES });
      }
    }
  }

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === XINHUA_ALARM) void run().catch(console.warn);
  });
  chrome.runtime.onStartup.addListener(() => void ensureAlarm().catch(console.warn));
  chrome.runtime.onInstalled.addListener(() => void ensureAlarm().catch(console.warn));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[XINHUA_PAUSED_KEY]) return;
    void ensureAlarm().then(run).catch(console.warn);
  });
  void ensureAlarm().catch(console.warn);
}
