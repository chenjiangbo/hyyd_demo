export const HEALTH_PAUSED_KEY = 'pinganHealthCollectionPaused';
export const HEALTH_STAGES = ['feedback', 'working', 'pending'] as const;
export type HealthStage = typeof HEALTH_STAGES[number];
export const HEALTH_STATUS_KEY = 'pinganHealthCollectionStatus';
export const HEALTH_LOGIN_KEY = 'pinganHealthLogin';
export const HEALTH_POLL_INTERVAL_MS = 60 * 60 * 1000;
export const HEALTH_ORIGIN = 'https://ehis-unity.health.pingan.com';
export const HEALTH_WORKBENCH_URL = HEALTH_ORIGIN + '/hspb-sinwondo/#/taskManage/feedBackTask';
export const HEALTH_AUDIT_ORIGIN = 'https://ehis-audit-ivs-dmz.health.pingan.com';
export const HEALTH_LIST_PATH = '/mhis-audit/order/ivs/admin/newtask/queryPCWorkorderList';
export const HEALTH_DETAIL_PATH = '/mhis-audit/order/ivs/admin/newtask/getWorkOrderInfoDetail';

export type JsonObject = Record<string, unknown>;
export type CollectionStatus = {
  state: 'running' | 'completed' | 'partial_failure' | 'error' | 'paused';
  userId: string;
  pageNum?: number;
  totalPages?: number;
  orderCount?: number;
  errorCount?: number;
  error?: string;
  runId?: string;
};

export function isHealthPage(url: string): boolean {
  const page = new URL(url);
  return page.origin === HEALTH_ORIGIN && !/(?:^|[\/#])(?:login|logout)(?:[/?#]|$)/i.test(page.pathname + page.hash);
}

export function object(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('接口返回的数据结构无效');
  return value as JsonObject;
}

export function identifier(value: unknown): string {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== 'string' || !id.trim() || id.length > 120) throw new Error('接口返回的标识无效');
  return id.trim();
}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

const attachmentKeys = new Set([
  'imageMapList', 'registeredOrderImage', 'proveImage', 'pictureUploadList', 'secondaryDiagnosisReport'
]);

function removeFiles(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter(item => !isFile(item)).map(removeFiles);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => !attachmentKeys.has(key) && !isFile(item))
    .map(([key, item]) => [key, removeFiles(item)]));
}

function isFile(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const item = value as JsonObject;
  return [item.fileHisosUrl, item.thumbnailHisosUrl, item.iobsKey].some(key => typeof key === 'string' && key !== '');
}

export function withoutFiles(value: unknown): JsonObject {
  return object(removeFiles(object(value)));
}

const beijing = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'
});

export function healthMonthsBefore(end: string, months: number): string {
  const start = new Date(end.replace(' ', 'T') + 'Z');
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, lastDay));
  return start.toISOString().slice(0, 19).replace('T', ' ');
}

export function feedbackWindow(now = new Date()) {
  const end = beijing.format(now);
  return { windowStart: healthMonthsBefore(end, 1), windowEnd: end };
}
