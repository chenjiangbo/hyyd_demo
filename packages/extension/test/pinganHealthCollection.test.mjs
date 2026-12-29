import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

test('a page left open during an extension reload stops its old collector silently', { timeout: 3000 }, async () => {
  const source = await readFile(new URL('../dist/pinganHealthCollector.global.js', import.meta.url), 'utf8');
  let nextTick;
  let storageReads = 0;
  let frameAppeared;
  let frameDisappeared;
  const appeared = new Promise(resolve => { frameAppeared = resolve; });
  const disappeared = new Promise(resolve => { frameDisappeared = resolve; });
  const clearedIntervals = [];
  const warnings = [];
  const frame = { setAttribute() {}, remove: frameDisappeared };
  const event = { addListener() {} };
  vm.runInNewContext(source, {
    console: { warn: (...args) => warnings.push(args) }, URL,
    location: { href: 'https://ehis-unity.health.pingan.com/hspb-sinwondo/#/taskManage/homeworkBoard' },
    document: { createElement: () => frame, documentElement: { append: frameAppeared } },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval(callback) { nextTick = callback; return 24; },
    clearInterval(id) { clearedIntervals.push(id); },
    setTimeout() { return 25; }, clearTimeout() {},
    chrome: {
      storage: { onChanged: event },
      runtime: { onMessage: event, sendMessage: async () => {
        if (++storageReads > 1) throw new Error('Extension context invalidated.');
        return { ok: true, data: { waiting: true } };
      } }
    }
  });
  await appeared;
  nextTick();
  await disappeared;
  nextTick();
  assert.deepEqual(clearedIntervals, [24]);
  assert.equal(storageReads, 2);
  assert.deepEqual(warnings, []);
});

test('starts from the account session on the signed-in workbench homepage', { timeout: 3000 }, async () => {
  const source = await readFile(new URL('../dist/pinganHealthCollector.global.js', import.meta.url), 'utf8');
  let sent;
  const firstMessage = new Promise(resolve => { sent = resolve; });
  const login = { unityUserId: 'account-id', token: 'test-token', unityLoginName: 'login-name' };
  const event = { addListener() {} };
  vm.runInNewContext(source, {
    console, URL, location: { href: 'https://ehis-unity.health.pingan.com/' },
    window: { sessionStorage: { getItem: key => login[key] }, addEventListener() {} },
    setInterval() {},
    chrome: {
      storage: { onChanged: event },
      runtime: { onMessage: event, sendMessage: async message => { sent(message); return { ok: true, data: null }; } }
    }
  });
  const message = JSON.parse(JSON.stringify(await firstMessage));
  assert.equal(message.action, 'begin');
  assert.deepEqual(message.body.login, { userId: 'account-id', token: 'test-token', username: 'login-name' });
});

test('acquires the session in the signed-in tab and removes the frame when ready', { timeout: 3000 }, async () => {
  const source = await readFile(new URL('../dist/pinganHealthCollector.global.js', import.meta.url), 'utf8');
  let sessionReady;
  let added;
  let removed;
  const frameAdded = new Promise(resolve => { added = resolve; });
  const frameRemoved = new Promise(resolve => { removed = resolve; });
  let calls = 0;
  const frame = { setAttribute() {}, remove: removed };
  vm.runInNewContext(source, {
    console, URL, location: { href: 'https://ehis-unity.health.pingan.com/' },
    document: { createElement: () => frame, documentElement: { append: added } },
    window: { addEventListener() {} },
    setInterval() {}, setTimeout() { return 1; }, clearTimeout() {},
    chrome: {
      storage: { local: { get: async key => ({ [key]: false }) }, onChanged: { addListener() {} } },
      runtime: { onMessage: { addListener: listener => { sessionReady = listener; } },
        sendMessage: async () => ({ ok: true, data: ++calls === 1 ? { waiting: true } : null }) }
    }
  });
  assert.equal(await frameAdded, frame);
  assert.equal(frame.hidden, true);
  assert.equal(new URL(frame.src).origin, 'https://ehis-unity.health.pingan.com');
  sessionReady({ type: 'PINGAN_HEALTH_SESSION_READY' });
  await frameRemoved;
});

test('collects all pages and optional feedback segments without files', { timeout: 3000 }, async () => {
  const source = await readFile(new URL('../dist/pinganHealthCollector.global.js', import.meta.url), 'utf8');
  const windowStart = '2026-02-28 12:00:00';
  const windowEnd = '2026-03-31 12:00:00';
  const rows = [
    { pahOrderNo: 'OUTSIDE', lastFeedBackDate: '2026-03-31 12:00:01', actualHandlerId: 'OUTSIDE_HANDLER' },
    { pahOrderNo: 'SERVICE_ONLY', lastFeedBackDate: windowStart, actualHandlerId: 'HANDLER_A' },
    { pahOrderNo: 'WITH_MESSAGE', lastFeedBackDate: windowEnd, actualHandlerId: 'HANDLER_B' },
    { pahOrderNo: 'INPATIENT', lastFeedBackDate: windowEnd, actualHandlerId: 'HANDLER_A', serviceItemName: '住院协助（普通）' },
    { pahOrderNo: 'UNMAPPED', lastFeedBackDate: windowEnd, actualHandlerId: 'UNKNOWN' },
    { pahOrderNo: 'MISSING_HANDLER', lastFeedBackDate: windowEnd },
    { pahOrderNo: 'REJECTED', lastFeedBackDate: windowEnd, actualHandlerId: 'HANDLER_A' }
  ];
  const captured = [];
  const pages = [];
  const events = [];
  const listRequests = [];
  const detailRequests = [];
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const actions = {
    begin: () => ({ runId: 'RUN', userId: 'USER', windowStart, windowEnd }),
    list: body => {
      listRequests.push(body);
      if (body.stage === 'working' && body.serviceParentType === 'HC') return {
        pageNo: body.pageNum, totalPages: 2, totalCount: 3,
        dataList: body.pageNum === 1 ? [
          { pahOrderNo: 'WORKING', actualHandlerId: 'HANDLER_A' },
          { pahOrderNo: 'WORKING_HC_1', actualHandlerId: 'HANDLER_A', serviceParentTypeDesc: '号床' }
        ] : [{ pahOrderNo: 'WORKING_HC_2', actualHandlerId: 'HANDLER_B', serviceParentTypeDesc: '号床' }]
      };
      if (body.stage === 'working') return { pageNo: 1, totalPages: 1, totalCount: 3, dataList: [
        { pahOrderNo: 'WORKING', actualHandlerId: 'HANDLER_A' },
        { pahOrderNo: 'SERVICE_ONLY', actualHandlerId: 'HANDLER_A' },
        { pahOrderNo: 'UNMAPPED_WORKING', actualHandlerId: 'UNKNOWN' }
      ] };
      if (body.stage === 'pending' && body.serviceParentType === 'HC') return {
        pageNo: 1, totalPages: 1, totalCount: 1, dataList: [
          { pahOrderNo: 'PENDING_HC', createdDate: windowStart, actualHandlerId: 'HANDLER_A', serviceParentTypeDesc: '号床' }
        ]
      };
      if (body.stage === 'pending') return { pageNo: 1, totalPages: 1, totalCount: 2, dataList: [
        { pahOrderNo: 'PENDING', createdDate: windowStart },
        { pahOrderNo: 'TOO_OLD', createdDate: '2026-02-28 11:59:59' }
      ] };
      return { pageNo: body.pageNum, totalPages: 2, totalCount: rows.length,
        dataList: body.pageNum === 1 ? rows.slice(0, 2) : rows.slice(2) };
    },
    detail: body => {
      detailRequests.push(body.pahOrderNo);
      return { ordId: `DETAIL-${body.pahOrderNo}`, infos: [{ imageMapList: [{ fileHisosUrl: 'https://files.example/image.jpg' }] }] };
    },
    tasks: body => {
      if (body.pahOrderNo === 'INPATIENT') throw new Error('无权查看作业环节');
      return [{
      taskId: 41,
      segmentList: [
        { segmentId: 1, segmentName: '服务反馈', feedbackType: 4 },
        ...(body.pahOrderNo === 'WITH_MESSAGE' ? [{ segmentId: 2, segmentName: '沟通留言', feedbackType: 5 }] : [])
      ]
      }];
    },
    feedback: body => body.segmentId === '1'
      ? [{ feedbackId: 'F1', reports: { serviceStatus: 'done', pictureUploadList: [{ fileHisosUrl: 'https://files.example/image.jpg' }] } }]
      : [{ feedbackId: 'F2', element: { feedbackElements: [] } }],
    feedbackFields: () => undefined,
    page: body => {
      pages.push(body);
      return { saved: true, matchedHandlerIds: body.handlerIds.filter(id => ['HANDLER_A', 'HANDLER_B'].includes(id)) };
    },
    event: body => events.push(body),
    order: body => {
      if (body.pahOrderNo === 'REJECTED') return { saved: false };
      captured.push(body);
      return { saved: true };
    },
    finish: body => finish(body)
  };
  const listener = { addListener() {} };
  vm.runInNewContext(source, {
    console, URL, location: { href: 'https://ehis-unity.health.pingan.com/' },
    window: { addEventListener() {} },
    setInterval() {},
    setTimeout(callback) { queueMicrotask(callback); },
    chrome: {
      storage: { local: { get: async key => ({ [key]: false }), set: async () => {} }, onChanged: listener },
      runtime: {
        onMessage: listener,
        sendMessage: async ({ action, body }) => ({ ok: true, data: actions[action](body) })
      }
    }
  });
  const result = await finished;
  assert.equal(result.state, 'completed');
  assert.equal(result.orderCount, 9);
  assert.equal(result.errorCount, 0);
  assert.deepEqual(pages.map(x => [x.stage, x.pageNum, x.sequence, x.serviceParentType, x.sourcePageNum]), [
    ['feedback', 1, 1, '', 1], ['feedback', 2, 2, '', 2],
    ['working', 1, 3, 'C', 1], ['working', 2, 4, 'HC', 1], ['working', 3, 5, 'HC', 2],
    ['pending', 1, 6, 'C', 1], ['pending', 2, 7, 'HC', 1]
  ]);
  assert.deepEqual(pages.slice(2).map(x => [x.totalPages, x.totalCount]), [[1, 3], [3, 6], [3, 6], [1, 2], [2, 3]]);
  assert.deepEqual(Array.from(pages[0].handlerIds), ['HANDLER_A']);
  assert.deepEqual(Array.from(pages[1].handlerIds), ['HANDLER_B', 'HANDLER_A', 'UNKNOWN']);
  assert.deepEqual(detailRequests, ['SERVICE_ONLY', 'WITH_MESSAGE', 'INPATIENT', 'MISSING_HANDLER', 'REJECTED',
    'WORKING', 'WORKING_HC_1', 'WORKING_HC_2', 'PENDING', 'PENDING_HC']);
  assert.ok(listRequests.slice(0, 2).every(x => x.feedbackDateBegin === '2026-02-28 00:00:00' &&
    x.feedbackDateEnd === '2026-03-31 00:00:00'));
  assert.deepEqual(listRequests.slice(2).map(x => [x.stage, x.serviceParentType, x.pageNum]), [
    ['working', 'C', 1], ['working', 'HC', 1], ['working', 'HC', 2], ['pending', 'C', 1], ['pending', 'HC', 1]
  ]);
  assert.ok(listRequests.slice(2).every(x => x.dateBegin === (x.stage === 'working'
    ? '2026-01-31 00:00:00' : '2026-02-28 00:00:00') && x.dateEnd === '2026-03-31 00:00:00'));
  assert.ok(captured.slice(-5).every(x => x.lastFeedbackAt === undefined && x.tasksJson === undefined && x.feedbacks.length === 0));
  assert.equal(captured[0].ordId, 'DETAIL-SERVICE_ONLY');
  assert.equal(captured[0].feedbacks.length, 1);
  assert.equal(captured[1].feedbacks.length, 2);
  assert.equal(captured[1].feedbacks[1].feedbackJson.reports, undefined);
  assert.equal(captured[2].ordId, 'DETAIL-INPATIENT');
  assert.equal(captured[2].errors.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].level, 'warning');
  assert.equal(events[0].pahOrderNo, 'INPATIENT');
  assert.doesNotMatch(JSON.stringify(captured), /pictureUploadList|imageMapList|fileHisosUrl/);
});
