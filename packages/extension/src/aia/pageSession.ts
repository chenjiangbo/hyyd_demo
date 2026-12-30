import { AIA_API } from './collection';

// Chrome's webRequest view omits Authorization. Read that optional header from
// the page's own XHR for the same list nonce, before the request leaves the page.
const stateKey = Symbol.for('hyyd.aia.list-authorization');
const page = window as typeof window & { [stateKey]?: (nonce: string) => string | undefined };

if (!page[stateKey]) {
  const requests = new WeakMap<XMLHttpRequest, { nonce?: string; authorization?: string }>();
  const authorizations = new Map<string, string>();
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
    if (address.origin + address.pathname === AIA_API + 'list') {
      requests.set(this, {});
    }
  };
  prototype.setRequestHeader = function (name, value) {
    setRequestHeader.call(this, name, value);
    const request = requests.get(this);
    if (!request) return;
    const header = name.toLowerCase();
    if (header === 'x-ca-nonce') request.nonce = value;
    if (header === 'authorization') request.authorization = value;
  };
  prototype.send = function (...args: Parameters<typeof send>) {
    const request = requests.get(this);
    if (request?.nonce && request.authorization !== undefined) {
      authorizations.set(request.nonce, request.authorization);
      if (authorizations.size > 8) authorizations.delete(authorizations.keys().next().value!);
    }
    send.apply(this, args);
  };
}
