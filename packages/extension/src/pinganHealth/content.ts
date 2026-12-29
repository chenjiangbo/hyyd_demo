import {
  errorText, healthMonthsBefore, HEALTH_PAUSED_KEY, HEALTH_STAGES, HEALTH_STATUS_KEY, HEALTH_WORKBENCH_URL, identifier, isHealthPage, object, withoutFiles,
  type CollectionStatus, type HealthStage, type JsonObject
} from './types';

type Run = { runId: string; userId: string; windowStart: string; windowEnd: string };
type Send = (action: string, body?: JsonObject) => Promise<unknown>;
const feedbackNames = new Set(['有效反馈', '服务反馈', '沟通留言']);

function objects(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) throw new Error('接口未返回列表');
  return value.map(object);
}

async function message(action: string, runId?: string, body?: JsonObject): Promise<unknown> {
  if (stopped) throw new Error('Extension context invalidated.');
  try {
    const result = await chrome.runtime.sendMessage({ type: 'PINGAN_HEALTH_COLLECTION', action, runId, body });
    if (!result?.ok) throw new Error(result?.error || '平安健康险采集后台无响应');
    return result.data;
  } catch (error) {
    stopInvalidatedCollector(error);
    throw error;
  }
}

async function saveStatus(status: CollectionStatus) {
  await chrome.storage.local.set({ [HEALTH_STATUS_KEY]: status });
}

function numberField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('列表分页信息无效');
  return value;
}

function actualHandlerId(row: JsonObject): string {
  const id = typeof row.actualHandlerId === 'string' ? row.actualHandlerId.trim() : '';
  return id.length <= 120 ? id : '';
}

function sourceTime(row: JsonObject, stage: HealthStage): string | undefined {
  const value = stage === 'pending' ? row.createdDate : row.lastFeedBackDate;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value : undefined;
}

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function readPage(send: Send, query: JsonObject): Promise<JsonObject> {
  try { return object(await send('list', query)); }
  catch (error) {
    if (stopped) throw error;
    await delay(1_000);
    return object(await send('list', query));
  }
}

async function captureOrder(send: Send, row: JsonObject, pahOrderNo: string, stage: HealthStage) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const serviceItemName = typeof row.serviceItemName === 'string' ? row.serviceItemName.normalize('NFKC').trim() : '';
  const isInpatientAssistance = row.serviceItemCode === 'HMM02N009' ||
    serviceItemName === '住院协助' || serviceItemName === '住院协助(普通)';
  const feedbackErrors = isInpatientAssistance ? warnings : errors;
  async function attempt<T>(name: string, read: () => Promise<T>, issues = errors): Promise<T | undefined> {
    try { return await read(); }
    catch (error) { issues.push(errorText(`${name}：${errorText(error)}`)); }
  }
  const detailJson = await attempt('订单详情', async () => withoutFiles(await send('detail', { pahOrderNo, stage })));
  const ordId = detailJson?.ordId == null || detailJson.ordId === '' ? undefined : identifier(detailJson.ordId);
  const taskValue = detailJson?.sopTaskId || row.sopTaskId;
  const sopTaskId = taskValue ? identifier(taskValue) : undefined;
  const tasksJson = stage === 'feedback' ? await attempt('作业环节', async () =>
    objects((await send('tasks', { pahOrderNo })) ?? []).map(withoutFiles), feedbackErrors) : undefined;
  const feedbacks = [];
  for (const task of tasksJson ?? []) {
    for (const segment of objects(task.segmentList ?? [])) {
      const segmentName = String(segment.segmentName ?? '').trim();
      if (!feedbackNames.has(segmentName) && ![4, 5, '4', '5'].includes(segment.feedbackType as number | string)) continue;
      const segmentId = identifier(segment.segmentId);
      const taskId = identifier(task.taskId);
      const records = await attempt(segmentName, async () =>
        objects((await send('feedback', { segmentId })) ?? []).map(withoutFiles), feedbackErrors);
      for (const record of records ?? []) {
        const feedbackId = identifier(record.feedbackId);
        const fields = await attempt(`${segmentName}补充字段`, async () =>
          send('feedbackFields', { feedbackId }), feedbackErrors);
        const feedbackJson = fields == null ? record : { ...record, realTimeData: withoutFiles({ value: fields }).value };
        feedbacks.push({ segmentId, segmentName, taskId, feedbackId, feedbackJson });
      }
    }
  }
  const result = object(await send('order', {
    pahOrderNo, stage, lastFeedbackAt: stage === 'feedback' ? sourceTime(row, stage) : undefined,
    ordId, sopTaskId, listJson: withoutFiles(row), detailJson, tasksJson, feedbacks, errors
  }));
  return { saved: result.saved === true, errors, warnings };
}

async function collect(run: Run) {
  const { userId, runId, windowStart, windowEnd } = run;
  const send: Send = (action, body) => message(action, runId, body);
  const seen = new Map<string, string>();
  const saved = new Set<string>();
  let totalPages = 0;
  let sequence = 0;
  let scannedPages = 0;
  let errorCount = 0;
  let lastError: string | undefined;
  let state: CollectionStatus['state'] = 'completed';
  const progress = (pageNum?: number) => saveStatus({
    state: 'running', userId, runId, pageNum, totalPages, orderCount: saved.size, errorCount
  });
  async function recordError(error: unknown, context: JsonObject = {}) {
    errorCount++;
    lastError = errorText(error);
    await send('event', { ...context, error: lastError }).catch(() => undefined);
  }
  const isPaused = async () => !isHealthPage(location.href) ||
    (await chrome.storage.local.get(HEALTH_PAUSED_KEY))[HEALTH_PAUSED_KEY] !== false;
  try {
    await progress();
    const dateBegin = `${windowStart.slice(0, 10)} 00:00:00`;
    const dateEnd = `${windowEnd.slice(0, 10)} 00:00:00`;
    const inWindow = (date: string) => date >= windowStart && date <= windowEnd;
    const lists = HEALTH_STAGES.flatMap(stage =>
      (stage === 'feedback' ? [''] : ['C', 'HC']).map(serviceParentType => ({ stage, serviceParentType })));
    let currentStage: HealthStage | undefined;
    let stagePageNum = 0;
    let previousListPages = 0;
    let previousListRows = 0;
    for (const { stage, serviceParentType } of lists) {
      if (currentStage !== stage) {
        currentStage = stage;
        stagePageNum = 0;
        previousListPages = 0;
        previousListRows = 0;
      }
      const priority = HEALTH_STAGES.length - HEALTH_STAGES.indexOf(stage);
      const query = stage === 'feedback' ? { feedbackDateBegin: dateBegin, feedbackDateEnd: dateEnd }
        : { dateBegin: stage === 'working' ? `${healthMonthsBefore(windowEnd, 2).slice(0, 10)} 00:00:00` : dateBegin, dateEnd };
      let listPages = 0;
      let listRows = 0;
      for (let sourcePageNum = 1; sourcePageNum <= Math.max(1, listPages); sourcePageNum++) {
        if (await isPaused()) { state = 'paused'; break; }
        // Each source query restarts at page 1. Stored page numbers are unique within the stage.
        const pageRef = { stage, pageNum: ++stagePageNum, sequence: ++sequence, serviceParentType, sourcePageNum };
        let rows: JsonObject[];
        let pageTotal: number;
        let totalCount: number;
        try {
          const response = await readPage(send, { ...query, stage, serviceParentType, pageNum: sourcePageNum });
          if (response.pageNo !== sourcePageNum) throw new Error('接口返回的页码与请求不一致');
          rows = objects(response.dataList);
          pageTotal = numberField(response.totalPages);
          totalCount = numberField(response.totalCount);
          listRows = Math.max(listRows, totalCount);
          listPages = Math.max(listPages, pageTotal);
          totalPages = Math.max(totalPages, sequence + Math.max(0, listPages - sourcePageNum));
        } catch (error) {
          if (await isPaused()) { state = 'paused'; break; }
          await recordError(error, pageRef);
          await send('page', { ...pageRef, error: lastError });
          if (sourcePageNum === 1) break;
          continue;
        }
        scannedPages++;
        const handlerIds = new Set<string>();
        for (const row of rows) {
          const date = sourceTime(row, stage);
          const handlerId = actualHandlerId(row);
          if ((stage === 'working' || (date && inWindow(date))) && handlerId) handlerIds.add(handlerId);
        }
        const page = object(await send('page', {
          ...pageRef, totalPages: previousListPages + pageTotal, totalCount: previousListRows + totalCount,
          rowCount: rows.length, handlerIds: [...handlerIds]
        }));
        if (!Array.isArray(page.matchedHandlerIds)) throw new Error('采集后台未返回实际处理人匹配结果');
        const matchedHandlerIds = new Set(page.matchedHandlerIds);
        for (const row of rows) {
          if (await isPaused()) { state = 'paused'; break; }
          try {
            const date = sourceTime(row, stage);
            if (stage !== 'working') {
              if (!date) throw new Error(stage === 'pending' ? '工单缺少有效的发单时间' : '工单缺少有效的最新反馈时间');
              if (!inWindow(date)) continue;
            }
            if (String(row.actualHandlerId ?? '').trim() && !matchedHandlerIds.has(actualHandlerId(row))) continue;
            const pahOrderNo = identifier(row.pahOrderNo);
            const revision = `${priority}:${stage === 'working' ? '' : date}`;
            if ((seen.get(pahOrderNo) ?? '') >= revision) continue;
            const { saved: stored, errors, warnings } = await captureOrder(send, row, pahOrderNo, stage);
            if (!stored) continue;
            saved.add(pahOrderNo);
            for (const warning of warnings) {
              await send('event', { ...pageRef, pahOrderNo, level: 'warning', message: warning }).catch(() => undefined);
            }
            if (errors.length) {
              for (const error of errors) await recordError(error, { ...pageRef, pahOrderNo });
            } else {
              seen.set(pahOrderNo, revision);
            }
            await delay(200);
          } catch (error) {
            if (await isPaused()) { state = 'paused'; break; }
            await recordError(error, { ...pageRef, pahOrderNo: row.pahOrderNo });
          }
        }
        await progress(sequence);
        if (state === 'paused') break;
      }
      previousListPages += listPages;
      previousListRows += listRows;
      if (state === 'paused') break;
    }
    if (state === 'completed' && errorCount) state = scannedPages ? 'partial_failure' : 'error';
  } catch (error) {
    state = 'error';
    await recordError(error);
  }
  try {
    await send('finish', { state, orderCount: saved.size, errorCount, error: lastError });
  } catch (error) {
    state = 'error';
    await recordError(error);
  }
  await saveStatus({ state, userId, runId, totalPages, orderCount: saved.size, errorCount, error: lastError });
}

let running = false;
let stopped = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let sessionFrame: HTMLIFrameElement | undefined;
let frameTimeout: ReturnType<typeof setTimeout> | undefined;
let nextSessionAttempt = 0;

function closeSessionFrame() {
  if (frameTimeout !== undefined) clearTimeout(frameTimeout);
  frameTimeout = undefined;
  sessionFrame?.remove();
  sessionFrame = undefined;
}

function stopInvalidatedCollector(error: unknown): boolean {
  if (!stopped && !/extension context invalidated/i.test(errorText(error))) return false;
  if (!stopped) {
    stopped = true;
    if (pollTimer !== undefined) clearInterval(pollTimer);
    window.removeEventListener('hashchange', onHashChange);
    closeSessionFrame();
  }
  return true;
}

function loadSessionInCurrentTab() {
  if (sessionFrame || Date.now() < nextSessionAttempt || !document.documentElement) return;
  nextSessionAttempt = Date.now() + 120_000;
  // Same-origin frames share the tab's session storage with the signed-in page.
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  frame.src = HEALTH_WORKBENCH_URL;
  sessionFrame = frame;
  document.documentElement.append(frame);
  frameTimeout = setTimeout(closeSessionFrame, 45_000);
}

async function tick() {
  if (stopped || running || !isHealthPage(location.href)) return;
  running = true;
  try {
    // The workbench shell writes these keys when sign-in completes, including on the home page.
    const storage = window.sessionStorage;
    const token = storage?.getItem('token');
    const userId = storage?.getItem('unityUserId');
    const login = token && userId ? { token, userId, username: storage.getItem('unityLoginName') ?? '' } : null;
    const result = await message('begin', undefined, { login }) as (Run & { waiting?: boolean }) | null;
    if (result?.waiting) loadSessionInCurrentTab();
    if (result?.runId) {
      closeSessionFrame();
      await collect(result);
    }
  } catch (error) {
    if (!stopInvalidatedCollector(error)) console.warn('[平安健康险]', errorText(error));
  } finally {
    running = false;
  }
}

function onHashChange() { void tick(); }

const page = globalThis as typeof globalThis & { pinganHealthCollectorInstalled?: boolean };
if (!page.pinganHealthCollectorInstalled) {
  page.pinganHealthCollectorInstalled = true;
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === 'PINGAN_HEALTH_SESSION_READY') {
      closeSessionFrame();
      void tick();
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[HEALTH_PAUSED_KEY]) return;
    if (changes[HEALTH_PAUSED_KEY].newValue === false) {
      nextSessionAttempt = 0;
      void tick();
    } else closeSessionFrame();
  });
  window.addEventListener('hashchange', onHashChange);
  pollTimer = setInterval(() => void tick(), 15_000);
  void tick();
}
