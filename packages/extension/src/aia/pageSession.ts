import { AIA_API } from './collection';

// Chrome's webRequest view omits Authorization. Read that optional header from
// the page's own XHR for the same list nonce, before the request leaves the page.
const stateKey = Symbol.for('hyyd.aia.list-authorization');
const probeKey = Symbol.for('hyyd.aia.page-list-session');
type ListSession = { token: string; authorization?: string; observedAt: number };
const page = window as typeof window & {
  [stateKey]?: (nonce: string) => string | undefined;
  [probeKey]?: () => ListSession | undefined;
};

if (!page[stateKey]) {
  const requests = new WeakMap<XMLHttpRequest, { list: boolean; nonce?: string; token?: string; authorization?: string }>();
  const authorizations = new Map<string, string>();
  let lastListSession: ListSession | undefined;
  Object.defineProperty(page, probeKey, { value: () => lastListSession });
  Object.defineProperty(page, stateKey, { value: (nonce: string) => {
    const authorization = authorizations.get(nonce);
    authorizations.delete(nonce);
    return authorization;
  } });

  const prototype = XMLHttpRequest.prototype;
  const { open, setRequestHeader, send } = prototype;
  prototype.open = function (method: string, url: string | URL, ...options: unknown[]) {
    Reflect.apply(open, this, [method, url, ...options]);
    requests.delete(this);
    if (String(method).toUpperCase() !== 'POST') return;
    const address = new URL(url, location.href);
    const endpoint = address.origin + address.pathname;
    const list = endpoint === AIA_API + 'list';
    if (list || endpoint === AIA_API + 'queryMessageList') requests.set(this, { list });
  };
  prototype.setRequestHeader = function (name, value) {
    setRequestHeader.call(this, name, value);
    const request = requests.get(this);
    if (!request) return;
    const header = name.toLowerCase();
    if (header === 'x-ca-nonce') request.nonce = value;
    if (header === 'token') request.token = value;
    if (header === 'authorization') request.authorization = value;
  };
  prototype.send = function (...args: Parameters<typeof send>) {
    const request = requests.get(this);
    if (request?.list && request.nonce && request.authorization !== undefined) {
      authorizations.set(request.nonce, request.authorization);
      if (authorizations.size > 8) authorizations.delete(authorizations.keys().next().value!);
    }
    if (request?.token && request.nonce) {
      const snapshot = { token: request.token, authorization: request.authorization, observedAt: Date.now() };
      this.addEventListener('load', () => {
        if (requests.get(this) === request && this.status === 200 &&
          (lastListSession?.observedAt ?? 0) <= snapshot.observedAt) lastListSession = snapshot;
      }, { once: true });
    }
    send.apply(this, args);
  };
}
