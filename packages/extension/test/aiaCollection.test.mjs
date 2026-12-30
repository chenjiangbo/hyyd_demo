import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { registerAiaCollection } from '../src/aia/background.ts';
import {
  AIA_API, AIA_COLLECT_ALARM, AIA_PAGE, AIA_PAUSED_KEY, AIA_PROBE_ALARM,
  AIA_PROBE_ENABLED_KEY, AIA_PROBE_STATUS_KEY, AIA_ROUTE, AIA_STATUS_KEY
} from '../src/aia/collection.ts';

const event = () => ({ addListener(listener) { this.emit = listener; } });
const area = (values = {}) => ({
  async get(keys) { return Object.fromEntries([keys].flat().map(key => [key, values[key]])); },
  async set(update) { Object.assign(values, update); },
  async remove(key) { delete values[key]; }
});

test('页面只按列表请求 nonce 提供原有 Authorization，读取后清除', async () => {
  class XMLHttpRequest {
    open(...args) { this.opened = args; }
    setRequestHeader() {}
    send() { this.sent = true; }
  }
  globalThis.XMLHttpRequest = XMLHttpRequest;
  globalThis.window = {};
  globalThis.location = { href: AIA_PAGE + AIA_ROUTE };
  await import('../src/aia/pageSession.ts');
  for (const route of ['list', 'other']) {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', AIA_API + route + '?_t=1', true);
    xhr.setRequestHeader('X-Ca-Nonce', route + '-nonce');
    xhr.setRequestHeader('Authorization', 'fixture-header');
    xhr.send('{}');
    assert.deepEqual(xhr.opened, ['POST', AIA_API + route + '?_t=1', true]);
    assert.equal(xhr.sent, true);
  }
  const read = window[Symbol.for('hyyd.aia.list-authorization')];
  assert.equal(read('other-nonce'), undefined);
  assert.equal(read('list-nonce'), 'fixture-header');
  assert.equal(read('list-nonce'), undefined);
});

test('友邦按三种状态翻页入库，探测只查询第一页，失效后停止', async () => {
  const local = area({ [AIA_PAUSED_KEY]: false, [AIA_PROBE_ENABLED_KEY]: true });
  const scheduled = new Map();
  const queries = [];
  const uploads = [];
  let expired = false;
  const task = (n, status) => ({ taskNo: 'PT' + n, caseNo: 'SIC' + n, status });
  const details = { PT1: task(1, '01'), PT2: task(2, '05'), PT3: task(3, '12'), PT4: task(4, '12') };

  globalThis.chrome = {
    storage: { local, session: area(), onChanged: event() },
    webRequest: { onBeforeSendHeaders: event(), onCompleted: event(), onBeforeRedirect: event(), onErrorOccurred: event() },
    tabs: { get: async () => ({ url: AIA_PAGE + AIA_ROUTE }), onRemoved: event(), onUpdated: event() },
    alarms: { onAlarm: event(), async get(key) { return scheduled.get(key); },
      async create(key, value) { scheduled.set(key, value); }, async clear(key) { scheduled.delete(key); } },
    scripting: { async executeScript({ target, args, world }) {
      assert.deepEqual(target, { tabId: 7, documentIds: ['fixture-doc'] });
      if (world === 'MAIN') {
        assert.deepEqual(args, ['fixture-native-nonce']);
        return [{ result: 'fixture-authorization' }];
      }
      if (args.length === 2) return [{ result: 'collector' }];
      const [, , address, token, nonce, body, probe, authorization] = args;
      assert.equal(token, 'fixture-token');
      assert.equal(authorization, 'fixture-authorization');
      assert.match(nonce, /^\d{25}$/);
      const url = new URL(address);
      assert.ok(url.searchParams.get('_t'));
      queries.push({ address, body, probe });
      if (probe) return [{ result: expired ? { httpStatus: 401 } : { accepted: true } }];
      if (!body) return [{ result: { accepted: true, data: details[url.searchParams.get('taskNo')] } }];
      const number = body.status === '01' ? 1 : body.status === '05' ? 2 : body.currentPage + 2;
      return [{ result: { accepted: true, data: { current: body.currentPage, pages: body.status === '12' ? 2 : 1,
        records: [details['PT' + number]] } } }];
    } }
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (_, fn) => fn() } } });
  registerAiaCollection(async (path, init) => {
    uploads.push({ path, body: JSON.parse(init.body) });
    return { saved: true };
  });
  await setImmediate();
  const headers = { requestId: 'native-1', tabId: 7, frameId: 0, documentId: 'fixture-doc',
    method: 'POST', initiator: new URL(AIA_PAGE).origin, url: AIA_API + 'list?_t=1',
    requestHeaders: [{ name: 'Token', value: 'fixture-token' }, { name: 'X-Ca-Nonce', value: 'fixture-native-nonce' }] };
  chrome.webRequest.onBeforeSendHeaders.emit(headers);
  chrome.webRequest.onCompleted.emit({ ...headers, statusCode: 200 });
  await setImmediate();
  assert.deepEqual(queries.filter(q => q.body).map(q => [q.body.status, q.body.currentPage]),
    [['01', 1], ['05', 1], ['12', 1], ['12', 2]]);
  assert.deepEqual(uploads.filter(req => req.path.endsWith('/orders')).map(req => req.body.detailJson.taskNo),
    ['PT1', 'PT2', 'PT3', 'PT4']);
  assert.equal(uploads.some(req => JSON.stringify(req.body).includes('fixture-token')), false);
  assert.equal((await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY].state, 'completed');
  assert.equal(scheduled.get(AIA_COLLECT_ALARM).periodInMinutes, 60);
  assert.equal(scheduled.get(AIA_PROBE_ALARM).periodInMinutes, 2);
  chrome.alarms.onAlarm.emit({ name: AIA_COLLECT_ALARM });
  await setImmediate();
  assert.equal(queries.length, 8);

  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(queries.at(-1).probe, true);
  assert.deepEqual(queries.at(-1).body, { status: '01', currentPage: 1, pageSize: 10, subStatus: '' });
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'success');
  expired = true;
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'expired');
  assert.equal(scheduled.size, 0);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(queries.length, 10);
  assert.equal(uploads.length, 6);
});
