import { object, type JsonObject } from '../pinganHealth/types';
import { AIA_API, AIA_PAGE, AIA_ROUTE } from './collection';

export type AiaSession = {
  id: string;
  tabId: number;
  documentId: string;
  token: string;
  authorization?: string;
  observedAt: number;
};

export class AiaSessionError extends Error {}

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
    args: [AIA_PAGE, AIA_ROUTE],
    func: (page, route) => {
      if (location.origin + location.pathname !== page || location.hash.split('?')[0] !== route) return null;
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
  }).catch(() => { throw new AiaSessionError('友邦任务页已关闭或刷新'); });
  if (!injection?.result) throw new Error('未识别到友邦登录账号，请检查任务页右上角的账号');
  return injection.result;
}

export function aiaSource(ownNonces: Set<string>) {
  return async (session: AiaSession, request: { list: JsonObject; probe?: boolean } | { taskNo: string }) => {
    const now = String(Date.now());
    // The gateway list and detail requests use a fresh 25-digit request nonce.
    const random = crypto.getRandomValues(new Uint32Array(2));
    const nonce = now + Array.from(random, number => String(number % 1_000_000).padStart(6, '0')).join('');
    const body = 'list' in request ? request.list : undefined;
    const query = new URLSearchParams('taskNo' in request ? { taskNo: request.taskNo, _t: now } : { _t: now });
    const url = AIA_API + (body ? 'list' : 'detail') + '?' + query;
    const probe = 'probe' in request && request.probe === true;
    ownNonces.add(nonce);
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: session.tabId, documentIds: [session.documentId] },
        args: [AIA_PAGE, AIA_ROUTE, url, session.token, nonce, body ?? null, probe, session.authorization ?? null] as
          [string, string, string, string, string, JsonObject | null, boolean, string | null],
        func: async (page, route, address, token, nonce, body, probe, authorization) => {
          if (location.origin + location.pathname !== page || location.hash.split('?')[0] !== route) {
            return { departed: true };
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
            if (response.type === 'opaqueredirect') return { departed: true };
            if (!response.ok) return { httpStatus: response.status };
            if (!response.headers.get('content-type')?.includes('json')) return { departed: true };
            const payload = await response.json();
            if (payload?.code !== '0' && payload?.code !== 0) {
              const description = typeof payload?.description === 'string' ? payload.description : '';
              return /^(401|403)$/.test(String(payload?.code)) ||
                /未登录|重新登录|请.*登录|登录.*(?:过期|失效|超时)|会话.*(?:过期|失效|超时)|session.*(?:expired|invalid)|unauthenticated/i.test(description)
                ? { departed: true } : { rejected: true };
            }
            if (probe) return { accepted: Array.isArray(payload.data?.records) };
            return { accepted: true, data: payload.data };
          } catch {
            return { networkError: true };
          }
        }
      }).catch(() => { throw new AiaSessionError('友邦任务页已关闭或刷新'); });
      const result = injection?.result;
      if (!result || result.departed || result.httpStatus === 401 || result.httpStatus === 403) {
        throw new AiaSessionError('友邦登录或任务页已失效，请重新登录并查询');
      }
      if (result.networkError) throw new Error('友邦请求失败或超时');
      if (result.httpStatus) throw new Error(`友邦接口返回 HTTP ${result.httpStatus}`);
      if (!result.accepted) throw new Error('友邦接口未返回有效数据');
      return probe ? undefined : object(result.data);
    } finally {
      ownNonces.delete(nonce);
    }
  };
}
