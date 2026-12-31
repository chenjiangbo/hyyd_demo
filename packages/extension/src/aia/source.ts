import { object, type JsonObject } from '../pinganHealth/types';
import { AIA_API, AIA_PAGE, isAiaAppPage } from './collection';

export type AiaSession = {
  id: string;
  tabId: number;
  documentId: string;
  token: string;
  authorization?: string;
  observedAt: number;
};

export class AiaSessionError extends Error {}
export class AiaDetailResponseError extends Error {}

type AiaSessionIdentity = Pick<AiaSession, 'tabId' | 'documentId' | 'token'>;

export function sameAiaSession(left: AiaSessionIdentity | undefined, right: AiaSessionIdentity | undefined): boolean {
  return !!left && !!right && left.tabId === right.tabId && left.documentId === right.documentId && left.token === right.token;
}

export function refreshAiaSession(previous: AiaSession, observed?: AiaSession): AiaSession {
  if (!observed || observed.tabId !== previous.tabId) return previous;
  if (observed.documentId !== previous.documentId) return observed;
  if (observed.observedAt < previous.observedAt) return previous;
  if (!sameAiaSession(previous, observed)) return observed;
  // The site's message query can omit Authorization for the same page token.
  return { ...observed, id: previous.id, authorization: observed.authorization ?? previous.authorization };
}

export async function findAiaPageSession(tabId?: number): Promise<AiaSession | undefined> {
  const candidates = tabId === undefined
    ? await chrome.tabs.query({ url: AIA_PAGE + '*' })
    : [await chrome.tabs.get(tabId).catch(() => undefined)];
  const tabs = candidates.filter((tab): tab is chrome.tabs.Tab => !!tab && isAiaAppPage(tab.url));
  for (const tab of tabs.sort((a, b) => Number(b.active) - Number(a.active))) {
    if (tab.id == null) continue;
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'MAIN', args: [AIA_PAGE],
      func: (page: string) => {
        if (location.origin + location.pathname !== page) return;
        const key = Symbol.for('hyyd.aia.page-list-session');
        const read = (window as typeof window & {
          [key]?: () => { token: string; authorization?: string; observedAt: number } | undefined;
        })[key];
        return typeof read === 'function' ? read() : undefined;
      }
    }).catch(() => []);
    const snapshot = injection?.result;
    if (!injection?.documentId || typeof snapshot?.token !== 'string' || !/^[!-~]{1,4096}$/.test(snapshot.token) ||
      !Number.isFinite(snapshot.observedAt)) continue;
    const authorization = typeof snapshot.authorization === 'string' && /^[ -~]{0,4096}$/.test(snapshot.authorization)
      ? snapshot.authorization : undefined;
    return { id: crypto.randomUUID(), tabId: tab.id, documentId: injection.documentId, token: snapshot.token,
      authorization, observedAt: snapshot.observedAt };
  }
}

export async function readAiaAuthorization(tabId: number, documentId: string, nonce: string) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'MAIN',
    args: [nonce],
    func: (nonce: string) => {
      const key = Symbol.for('hyyd.aia.list-authorization');
      const read = (window as typeof window & { [key]?: (nonce: string) => string | undefined })[key];
      return typeof read === 'function' ? read(nonce) : undefined;
    }
  });
  const value = injection?.result;
  return typeof value === 'string' && /^[ -~]{0,4096}$/.test(value) ? value : undefined;
}

export async function readAiaAccount(session: AiaSession): Promise<string> {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: session.tabId, documentIds: [session.documentId] },
    args: [AIA_PAGE],
    func: (page) => {
      if (location.origin + location.pathname !== page) return null;
      const accounts = new Set<string>();
      for (const element of document.querySelectorAll<HTMLElement>('a, button, span, div')) {
        if (element.textContent?.trim() !== '退出' || !element.getClientRects().length) continue;
        let parent = element.parentElement;
        for (let level = 0; parent && level < 4; level++, parent = parent.parentElement) {
          const text = parent.innerText.trim();
          const match = /^([a-z\d][a-z\d._@-]{0,119})\s*[|｜]?\s*退出$/i.exec(text);
          if (match) accounts.add(match[1]);
        }
      }
      return accounts.size === 1 ? [...accounts][0] : null;
    }
  }).catch(() => { throw new AiaSessionError('无法连接友邦页面，请重新识别登录会话'); });
  if (!injection?.result) throw new Error('未识别到友邦登录账号，请确认友邦页面已登录');
  return injection.result;
}

export function aiaSource(ownNonces: Set<string>) {
  return async (session: AiaSession, request: { list: JsonObject; probe?: 'session' | 'collection' } | { taskNo: string }) => {
    const now = String(Date.now());
    // The gateway list and detail requests use a fresh 25-digit request nonce.
    const random = crypto.getRandomValues(new Uint32Array(2));
    const nonce = now + Array.from(random, number => String(number % 1_000_000).padStart(6, '0')).join('');
    const body = 'list' in request ? request.list : undefined;
    const query = new URLSearchParams('taskNo' in request ? { taskNo: request.taskNo, _t: now } : { _t: now });
    const url = AIA_API + (body ? 'list' : 'detail') + '?' + query;
    const probe = 'probe' in request && !!request.probe;
    const action = 'probe' in request && request.probe === 'session' ? '友邦登录探测'
      : probe ? '友邦任务列表复查' : body ? '友邦任务列表' : '友邦订单详情';
    const rejectAccess = (reason: string): never => {
      const message = `${action}${reason}`;
      if (!body) throw new AiaDetailResponseError(message);
      throw new AiaSessionError(`${message}，当前会话无法查询列表`);
    };
    ownNonces.add(nonce);
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: session.tabId, documentIds: [session.documentId] },
        args: [AIA_PAGE, url, session.token, nonce, body ?? null, probe, session.authorization ?? null] as
          [string, string, string, string, JsonObject | null, boolean, string | null],
        func: async (page, address, token, nonce, body, probe, authorization) => {
          if (location.origin + location.pathname !== page) {
            return { pageChanged: true };
          }
          try {
            const response = await fetch(address, {
              method: body ? 'POST' : 'GET',
              credentials: 'omit',
              redirect: 'manual',
              headers: { accept: 'application/json', token, 'x-ca-nonce': nonce,
                ...(authorization !== null ? { authorization } : {}),
                ...(body ? { 'content-type': 'application/json' } : {}) },
              body: body ? JSON.stringify(body) : undefined,
              signal: AbortSignal.timeout(20_000)
            });
            if (response.type === 'opaqueredirect') return { redirected: true };
            if (!response.ok) return { httpStatus: response.status };
            if (!response.headers.get('content-type')?.includes('json')) return { nonJsonStatus: response.status };
            const payload = await response.json().catch(() => null);
            if (!payload) return { invalidJson: true };
            if (payload?.code !== '0' && payload?.code !== 0) {
              const description = typeof payload?.description === 'string' ? payload.description : '';
              const code = String(payload.code ?? '');
              const businessCode = /^[a-z\d_-]{1,24}$/i.test(code) ? code : '';
              const authExpired = /未登录|重新登录|请.*登录|登录.*(?:过期|失效|超时)|会话.*(?:过期|失效|超时)|session.*(?:expired|invalid)|unauthenticated/i.test(description);
              return { businessCode, authExpired };
            }
            if (probe) return { accepted: Array.isArray(payload.data?.records) };
            return { accepted: true, data: payload.data };
          } catch {
            return { networkError: true };
          }
        }
      }).catch(() => { throw new AiaSessionError('无法连接原友邦页面，请重新识别登录会话'); });
      const result = injection?.result;
      if (!result) throw new AiaSessionError('友邦页面未响应，请确认友邦系统已打开');
      if (result.pageChanged) throw new AiaSessionError('原标签页已离开友邦系统');
      if (result.httpStatus === 401) {
        throw new AiaSessionError(`${action}返回 HTTP 401，请重新登录友邦`);
      }
      const businessCode = result.businessCode ? `（业务码 ${result.businessCode}）` : '';
      if (result.authExpired || result.businessCode === '401') {
        throw new AiaSessionError(`${action}提示需要重新登录${businessCode}`);
      }
      if (result.httpStatus === 403) rejectAccess('返回 HTTP 403');
      if (result.businessCode === '403') rejectAccess(`拒绝访问${businessCode}`);
      if (result.redirected) rejectAccess('请求被重定向');
      if (result.nonJsonStatus) rejectAccess(`返回 HTTP ${result.nonJsonStatus}，响应格式为非 JSON`);
      if (result.networkError) throw new Error(`${action}请求失败或超时`);
      if (result.httpStatus) throw new Error(`${action}返回 HTTP ${result.httpStatus}`);
      if (result.invalidJson) throw new Error(`${action}返回的 JSON 无法解析`);
      if ('businessCode' in result) throw new Error(`${action}返回业务错误${businessCode}`);
      if (!result.accepted) throw new Error(`${action}未返回有效数据`);
      return probe ? undefined : object(result.data);
    } finally {
      ownNonces.delete(nonce);
    }
  };
}
