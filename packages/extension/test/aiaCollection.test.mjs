import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { registerAiaCollection } from '../src/aia/background.ts';
import { aiaSource, readAiaAccount } from '../src/aia/source.ts';
import {
  AIA_API, AIA_COLLECT_ALARM, AIA_PAGE, AIA_PAUSED_KEY, AIA_PROBE_ALARM,
  AIA_PROBE_ENABLED_KEY, AIA_PROBE_STATUS_KEY, AIA_STATUS_KEY
} from '../src/aia/collection.ts';

const event = () => ({ addListener(listener) { this.emit = listener; } });
const taskPage = AIA_PAGE + '#/ProductsImplement/CaseManage';
const otherAiaPage = AIA_PAGE + '#/OtherMenu';
const area = (values = {}) => ({
  async get(keys) { return Object.fromEntries([keys].flat().map(key => [key, values[key]])); },
  async set(update) { Object.assign(values, update); },
  async remove(key) { delete values[key]; }
});

test('页面只按列表请求 nonce 提供原有 Authorization，读取后清除', async () => {
  class XMLHttpRequest {
    open(...args) { this.opened = args; }
    setRequestHeader() {}
    addEventListener(event, listener) { if (event === 'load') this.onLoad = listener; }
    send() { this.sent = true; this.status = 200; this.onLoad?.(); }
  }
  globalThis.XMLHttpRequest = XMLHttpRequest;
  globalThis.window = {};
  globalThis.location = { href: taskPage };
  await import('../src/aia/pageSession.ts');
  for (const route of ['list', 'queryMessageList', 'other']) {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', AIA_API + route + '?_t=1', true);
    xhr.setRequestHeader('X-Ca-Nonce', route + '-nonce');
    xhr.setRequestHeader('Token', route + '-token');
    xhr.setRequestHeader('Authorization', 'fixture-header');
    xhr.send('{}');
    assert.deepEqual(xhr.opened, ['POST', AIA_API + route + '?_t=1', true]);
    assert.equal(xhr.sent, true);
  }
  const read = window[Symbol.for('hyyd.aia.list-authorization')];
  assert.equal(read('other-nonce'), undefined);
  assert.equal(read('list-nonce'), 'fixture-header');
  assert.equal(read('list-nonce'), undefined);
  assert.equal(read('queryMessageList-nonce'), undefined);
  const snapshot = window[Symbol.for('hyyd.aia.page-list-session')]();
  assert.equal(snapshot.token, 'queryMessageList-token');
});

function mockCollection({ collecting = true, probing = false, pageSession = false, firstProbeStatus,
  initialUrl = taskPage } = {}) {
  const local = area({ [AIA_PAUSED_KEY]: !collecting, [AIA_PROBE_ENABLED_KEY]: probing });
  const scheduled = new Map();
  const queries = [];
  const uploads = [];
  const detailErrors = new Map();
  let probeHttpStatus = firstProbeStatus;
  let pageUrl = initialUrl;
  let documentId = 'fixture-doc';
  let pageToken = 'fixture-token';
  let snapshotAuthorization = 'fixture-authorization';
  const uploadHooks = [];
  const task = (n, status) => ({ taskNo: 'PT' + n, caseNo: 'SIC' + n, status });
  const details = { PT1: task(1, '01'), PT2: task(2, '05'), PT3: task(3, '12'), PT4: task(4, '12') };

  globalThis.chrome = {
    storage: { local, session: area(), onChanged: event() },
    webRequest: { onBeforeSendHeaders: event(), onCompleted: event(), onBeforeRedirect: event(), onErrorOccurred: event() },
    tabs: { get: async () => ({ id: 7, url: pageUrl }),
      query: async () => pageSession ? [{ id: 7, active: true, url: pageUrl }] : [],
      onRemoved: event(), onUpdated: event() },
    alarms: { onAlarm: event(), async get(key) { return scheduled.get(key); },
      async create(key, value) { scheduled.set(key, { ...value, scheduledTime: value.when ?? Date.now() + value.periodInMinutes * 60_000 }); },
      async clear(key) { scheduled.delete(key); } },
    scripting: { async executeScript({ target, args, world }) {
      if (world === 'MAIN' && args[0] === AIA_PAGE) {
        assert.deepEqual(args, [AIA_PAGE]);
        assert.deepEqual(target, { tabId: 7 });
        return pageSession ? [{ documentId, result: { token: pageToken, authorization: snapshotAuthorization, observedAt: Date.now() } }] : [];
      }
      assert.deepEqual(target, { tabId: 7, documentIds: [documentId] });
      if (world === 'MAIN') {
        assert.deepEqual(args, ['fixture-native-nonce']);
        return [{ result: 'fixture-authorization' }];
      }
      if (args.length === 1) {
        assert.deepEqual(args, [AIA_PAGE]);
        return [{ result: 'collector' }];
      }
      const [page, address, token, nonce, body, probe, authorization] = args;
      assert.equal(page, AIA_PAGE);
      assert.equal(token, pageToken);
      assert.equal(authorization, 'fixture-authorization');
      assert.match(nonce, /^\d{25}$/);
      const url = new URL(address);
      assert.ok(url.searchParams.get('_t'));
      queries.push({ address, body, probe, documentId, pageUrl });
      if (probe) return [{ result: probeHttpStatus ? { httpStatus: probeHttpStatus } : { accepted: true } }];
      if (!body) {
        const taskNo = url.searchParams.get('taskNo');
        return [{ result: detailErrors.get(taskNo) ?? { accepted: true, data: details[taskNo] } }];
      }
      const number = body.status === '01' ? 1 : body.status === '05' ? 2 : body.currentPage + 2;
      return [{ result: { accepted: true, data: { current: body.currentPage, pages: body.status === '12' ? 2 : 1,
        records: [details['PT' + number]] } } }];
    } }
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (_, fn) => fn() } } });
  registerAiaCollection(async (path, init) => {
    uploads.push({ path, body: JSON.parse(init.body) });
    for (const hook of uploadHooks) hook(path);
    return { saved: true };
  });
  async function nativeQuery() {
    await setImmediate();
    const headers = { requestId: 'native-1', tabId: 7, frameId: 0, documentId,
      method: 'POST', initiator: new URL(AIA_PAGE).origin, url: AIA_API + 'list?_t=1',
      requestHeaders: [{ name: 'Token', value: pageToken }, { name: 'X-Ca-Nonce', value: 'fixture-native-nonce' }] };
    chrome.webRequest.onBeforeSendHeaders.emit(headers);
    chrome.webRequest.onCompleted.emit({ ...headers, statusCode: 200 });
    await setImmediate();
  }
  function nativeMessageQuery() {
    pageSession = true;
    chrome.webRequest.onCompleted.emit({ tabId: 7, frameId: 0, method: 'POST', statusCode: 200,
      initiator: new URL(AIA_PAGE).origin, url: AIA_API + 'queryMessageList?_t=1' });
  }
  function navigate(url, newDocumentId = documentId) {
    pageUrl = url;
    const change = documentId === newDocumentId ? { url } : { status: 'complete' };
    documentId = newDocumentId;
    chrome.tabs.onUpdated.emit(7, change, { id: 7, url });
  }
  return { local, scheduled, queries, uploads, detailErrors, nativeQuery, nativeMessageQuery,
    onUpload: hook => uploadHooks.push(hook), setPageToken: token => { pageToken = token; },
    navigate, omitSnapshotAuthorization: () => { snapshotAuthorization = undefined; },
    rejectProbe: code => { probeHttpStatus = code; } };
}

test('友邦采集仍按三种状态翻页入库，并保持每小时频次', async () => {
  const { local, scheduled, queries, uploads, nativeQuery } = mockCollection();
  await nativeQuery();
  assert.deepEqual(queries.filter(q => q.body).map(q => [q.body.status, q.body.currentPage]),
    [['01', 1], ['05', 1], ['12', 1], ['12', 2]]);
  assert.deepEqual(uploads.filter(req => req.path.endsWith('/orders')).map(req => req.body.detailJson.taskNo),
    ['PT1', 'PT2', 'PT3', 'PT4']);
  assert.equal(uploads.some(req => JSON.stringify(req.body).includes('fixture-token')), false);
  assert.equal((await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY].state, 'completed');
  assert.equal(scheduled.get(AIA_COLLECT_ALARM).periodInMinutes, 60);
  assert.equal(scheduled.has(AIA_PROBE_ALARM), false);
  chrome.alarms.onAlarm.emit({ name: AIA_COLLECT_ALARM });
  await setImmediate();
  assert.equal(queries.length, 8);
  assert.equal(uploads.length, 6);
});

test('开启探测会自动识别已打开的 PT 页面，先立即查询，再定时运行', async () => {
  const { local, scheduled, queries, uploads, nativeQuery, rejectProbe } = mockCollection({ collecting: false, probing: true, pageSession: true });
  await setImmediate();
  assert.equal(queries.length, 1);
  assert.equal(queries[0].probe, true);
  assert.deepEqual(queries[0].body, { status: '01', currentPage: 1, pageSize: 10, subStatus: '' });
  const firstAlarm = scheduled.get(AIA_PROBE_ALARM);
  assert.equal(firstAlarm.periodInMinutes, 2);
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].nextAt, firstAlarm.scheduledTime);

  await nativeQuery();
  assert.equal(queries.length, 1);
  assert.equal(scheduled.get(AIA_PROBE_ALARM), firstAlarm);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(queries.at(-1).probe, true);
  assert.deepEqual(queries.at(-1).body, { status: '01', currentPage: 1, pageSize: 10, subStatus: '' });
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'success');
  rejectProbe(401);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'expired');
  assert.equal(scheduled.size, 0);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await nativeQuery();
  assert.equal(queries.length, 3);
  assert.equal(uploads.length, 0);
});

test('首次探测失败会显示原因，且不创建两分钟闹钟', async () => {
  const { local, scheduled, queries, uploads } = mockCollection({ collecting: false, probing: true, pageSession: true, firstProbeStatus: 403 });
  await setImmediate();
  const status = (await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY];
  assert.match(status.error, /HTTP 403/);
  assert.equal(queries.length, 1);
  assert.equal(scheduled.size, 0);
  assert.equal(uploads.length, 0);
});

test('切换友邦菜单保留两分钟探测和每小时采集时间，到时在当前菜单采集', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { local, scheduled, queries, nativeQuery, navigate, omitSnapshotAuthorization } =
    mockCollection({ probing: true, pageSession: true });
  await nativeQuery();
  assert.ok(scheduled.has(AIA_COLLECT_ALARM));
  const collectionAlarm = scheduled.get(AIA_COLLECT_ALARM);
  const probeAlarm = scheduled.get(AIA_PROBE_ALARM);
  const beforeNavigation = queries.length;
  omitSnapshotAuthorization();
  navigate(otherAiaPage);
  await setImmediate();
  assert.equal(queries.length, beforeNavigation);
  assert.equal(scheduled.get(AIA_PROBE_ALARM), probeAlarm);
  assert.equal(scheduled.get(AIA_COLLECT_ALARM), collectionAlarm);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(queries.length, beforeNavigation + 1);
  assert.equal(queries.at(-1).pageUrl, otherAiaPage);
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'success');
  now = collectionAlarm.scheduledTime - 1000;
  chrome.alarms.onAlarm.emit({ name: AIA_COLLECT_ALARM });
  await setImmediate();
  assert.equal(queries.length, beforeNavigation + 1);
  now = collectionAlarm.scheduledTime;
  chrome.alarms.onAlarm.emit({ name: AIA_COLLECT_ALARM });
  await setImmediate();
  assert.equal(queries.length, beforeNavigation + 9);
  assert.equal(queries.slice(-8).every(query => query.pageUrl === otherAiaPage), true);
  assert.equal((await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY].orderCount, 4);
  assert.equal(scheduled.get(AIA_COLLECT_ALARM).scheduledTime, now + 60 * 60_000);
});

test('从友邦其他菜单自动识别账号，采集中切换菜单仍完成本轮', async () => {
  const { local, queries, uploads, nativeMessageQuery, navigate, onUpload } = mockCollection({ initialUrl: otherAiaPage });
  const nextMenu = AIA_PAGE + '#/AnotherMenu';
  onUpload(path => {
    if (path.endsWith('/orders') && uploads.filter(req => req.path.endsWith('/orders')).length === 1) navigate(nextMenu);
  });
  await setImmediate();
  assert.equal(queries.length, 0);
  nativeMessageQuery();
  await setImmediate();
  assert.equal(queries.length, 8);
  assert.equal(queries[0].pageUrl, otherAiaPage);
  assert.equal(queries.at(-1).pageUrl, nextMenu);
  assert.equal(uploads.filter(req => req.path.endsWith('/runs/start')).length, 1);
  assert.equal(uploads.every(req => req.body.userId === 'collector'), true);
  const status = (await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY];
  assert.equal(status.state, 'completed');
  assert.equal(status.orderCount, 4);
});

test('探测可在友邦其他菜单首次启动，刷新后使用同一标签的新页面会话', async () => {
  const { local, scheduled, queries, navigate } = mockCollection({
    collecting: false, probing: true, pageSession: true, initialUrl: otherAiaPage
  });
  await setImmediate();
  assert.equal(queries.length, 1);
  const probeAlarm = scheduled.get(AIA_PROBE_ALARM);
  navigate(otherAiaPage, 'refreshed-doc');
  await setImmediate();
  assert.equal(queries.length, 1);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(queries.at(-1).documentId, 'refreshed-doc');
  assert.equal(scheduled.get(AIA_PROBE_ALARM), probeAlarm);
  navigate('https://example.com/');
  await setImmediate();
  assert.equal(queries.length, 2);
  assert.equal(scheduled.has(AIA_PROBE_ALARM), false);
  assert.match((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].error, /离开友邦系统/);
});

test('友邦其他菜单允许探测、列表和详情，离开应用后停止所有查询', async () => {
  const originalFetch = globalThis.fetch;
  const originalLocation = globalThis.location;
  const originalDocument = globalThis.document;
  let fetched = 0;
  globalThis.chrome = { scripting: { async executeScript({ args, func }) {
    return [{ result: await func(...args) }];
  } } };
  globalThis.fetch = async address => {
    fetched++;
    const taskNo = new URL(address).searchParams.get('taskNo');
    return Response.json({ code: 0, data: taskNo ? { taskNo } : { records: [] } });
  };
  globalThis.location = new URL(otherAiaPage);
  globalThis.document = { querySelectorAll: () => [{
    textContent: '退出', getClientRects: () => [true], parentElement: { innerText: 'collector | 退出' }
  }] };
  const source = aiaSource(new Set());
  const browserSession = { id: 'id', tabId: 7, documentId: 'fixture-doc', token: 'fixture-token', observedAt: 0 };
  const list = { status: '01', currentPage: 1, pageSize: 10, subStatus: '' };
  try {
    assert.equal(await readAiaAccount(browserSession), 'collector');
    await source(browserSession, { list, probe: 'session' });
    assert.deepEqual(await source(browserSession, { list }), { records: [] });
    await source(browserSession, { list, probe: 'collection' });
    assert.deepEqual(await source(browserSession, { taskNo: 'PT1' }), { taskNo: 'PT1' });
    globalThis.location = new URL('https://example.com/');
    await assert.rejects(readAiaAccount(browserSession), /未识别到友邦登录账号/);
    await assert.rejects(source(browserSession, { list, probe: 'session' }), /离开友邦系统/);
    await assert.rejects(source(browserSession, { list }), /离开友邦系统/);
    await assert.rejects(source(browserSession, { taskNo: 'PT1' }), /离开友邦系统/);
    assert.equal(fetched, 4);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.location = originalLocation;
    globalThis.document = originalDocument;
  }
});

test('PT 页自动查询消息后即可启动探测，无需人工查询任务列表', async () => {
  const { local, scheduled, queries, uploads, nativeMessageQuery } = mockCollection({ collecting: false, probing: true });
  await setImmediate();
  assert.equal(queries.length, 0);
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'waiting');
  nativeMessageQuery();
  await setImmediate();
  assert.equal(queries.length, 1);
  assert.equal(queries[0].probe, true);
  assert.equal((await local.get(AIA_PROBE_STATUS_KEY))[AIA_PROBE_STATUS_KEY].state, 'success');
  assert.equal(scheduled.has(AIA_PROBE_ALARM), true);
  assert.equal(uploads.length, 0);
});

test('打开探测开关可直接复用采集已经识别的登录会话', async () => {
  const { local, scheduled, queries, uploads, nativeQuery } = mockCollection();
  await nativeQuery();
  assert.equal(queries.length, 8);
  const collectionAlarm = scheduled.get(AIA_COLLECT_ALARM);

  await local.set({ [AIA_PROBE_ENABLED_KEY]: true });
  chrome.storage.onChanged.emit({ [AIA_PROBE_ENABLED_KEY]: { newValue: true } }, 'local');
  await setImmediate();
  assert.equal(queries.length, 9);
  assert.equal(queries.at(-1).probe, true);
  assert.equal(scheduled.get(AIA_PROBE_ALARM).periodInMinutes, 2);
  assert.equal(scheduled.get(AIA_COLLECT_ALARM), collectionAlarm);
  assert.equal(uploads.length, 6);
});

test('探测失效只停止登录测试，采集闹钟仍保留', async () => {
  const { scheduled, nativeQuery, rejectProbe } = mockCollection({ probing: true });
  await nativeQuery();
  const collectionAlarm = scheduled.get(AIA_COLLECT_ALARM);
  assert.equal(collectionAlarm.periodInMinutes, 60);
  assert.equal(scheduled.get(AIA_PROBE_ALARM).periodInMinutes, 2);
  rejectProbe(401);
  chrome.alarms.onAlarm.emit({ name: AIA_PROBE_ALARM });
  await setImmediate();
  assert.equal(scheduled.has(AIA_PROBE_ALARM), false);
  assert.equal(scheduled.get(AIA_COLLECT_ALARM), collectionAlarm);
});

test('详情返回 403 且列表仍可访问时，保留这条错误并继续采集', async () => {
  const { local, queries, uploads, detailErrors, nativeQuery } = mockCollection();
  detailErrors.set('PT1', { httpStatus: 403 });
  await nativeQuery();
  const status = (await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY];
  assert.equal(status.state, 'partial_failure');
  assert.equal(status.error, '友邦订单详情返回 HTTP 403，列表复查仍可访问');
  assert.equal(queries.filter(query => query.probe).length, 1);
  assert.deepEqual(uploads.filter(req => req.path.endsWith('/orders')).map(req => req.body.detailJson.taskNo),
    ['PT2', 'PT3', 'PT4']);
});

test('会话失效后不重复使用旧会话，识别到重新登录可自动采集', async () => {
  const { local, scheduled, queries, uploads, detailErrors, nativeMessageQuery, setPageToken } =
    mockCollection({ initialUrl: otherAiaPage });
  detailErrors.set('PT1', { httpStatus: 401 });
  await setImmediate();
  nativeMessageQuery();
  await setImmediate();
  const failure = (await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY];
  assert.equal(failure.state, 'error');
  assert.equal(failure.error, '友邦订单详情返回 HTTP 401，请重新登录友邦');
  assert.equal(queries.length, 2);
  assert.equal(scheduled.size, 0);

  detailErrors.clear();
  nativeMessageQuery();
  await setImmediate();
  assert.equal(queries.length, 2);
  setPageToken('fresh-token');
  nativeMessageQuery();
  await setImmediate();
  const recovered = (await local.get(AIA_STATUS_KEY))[AIA_STATUS_KEY];
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.orderCount, 4);
  assert.equal(uploads.filter(req => req.path.endsWith('/runs/start')).length, 2);
});
