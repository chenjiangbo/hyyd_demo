import { object, type JsonObject } from '../pinganHealth/types';

export const XINHUA_ORIGIN = 'https://ncixxh.newchinalife.com';
export const XINHUA_PAGE = XINHUA_ORIGIN + '/order/spTrans';
export const XINHUA_PAUSED_KEY = 'xinhuaCollectionPaused';
export const XINHUA_STATUS_KEY = 'xinhuaCollectionStatus';
export const XINHUA_ALARM = 'xinhua-order-collection';
export const XINHUA_PERIOD_MINUTES = 30;

export type XinhuaStatus = {
  state: 'waiting' | 'running' | 'completed' | 'partial_failure' | 'error' | 'paused';
  userId?: string;
  pageNum?: number;
  totalPages?: number;
  orderCount: number;
  errorCount: number;
  error?: string;
  startedAt?: string;
};

export function xinhuaWindow(now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const year = Number(today.find(part => part.type === 'year')?.value);
  const month = Number(today.find(part => part.type === 'month')?.value);
  const day = Number(today.find(part => part.type === 'day')?.value);
  const previousMonthEnd = new Date(Date.UTC(year, month - 1, 0));
  const start = new Date(Date.UTC(year, month - 2, Math.min(day, previousMonthEnd.getUTCDate())));
  const end = new Date(Date.UTC(year, month - 1, day));
  return {
    beginTime: start.toISOString().slice(0, 10) + ' 00:00:00',
    endTime: end.toISOString().slice(0, 10) + ' 23:59:59'
  };
}

export function isTargetState(value: unknown): boolean {
  return value === 3 || value === 5 || value === '3' || value === '5';
}

function operator(record: JsonObject | undefined) {
  if (!record) return null;
  return {
    name: typeof record.operatorName === 'string' ? record.operatorName : null,
    loginName: typeof record.operatorLoginName === 'string' ? record.operatorLoginName : null,
    roleName: typeof record.roleName === 'string' ? record.roleName : null,
    operatedAt: typeof record.createTime === 'string' ? record.createTime : null
  };
}

export function xinhuaOrder(orderNo: string, list: JsonObject, detail: unknown, logData: unknown) {
  const detailJson = object(detail);
  const intent = object(detailJson.orderIntent);
  if (intent.orderNo !== orderNo) throw new Error('详情单号与列表不一致');
  if (!isTargetState(intent.intentBusiState)) return;
  if (!Array.isArray(logData)) throw new Error('操作记录响应格式有误');
  const operationLogs = logData.map(object);
  const newestFirst = [...operationLogs].sort((left, right) =>
    String(right.createTime ?? '').localeCompare(String(left.createTime ?? '')));
  const appointment = newestFirst.find(record => record.actionType === 'change_business_state' &&
    (record.latestStatus === '预约成功' || /新值\s*[：:]\s*3\s*$/.test(String(record.actionDesc ?? ''))));
  const completion = newestFirst.find(record => record.actionType === 'business_state_finish');
  return {
    orderNo,
    intentBusiState: Number(intent.intentBusiState),
    appointmentOperator: operator(appointment),
    completionOperator: operator(completion),
    listJson: list,
    detailJson,
    operationLogs,
    collectedAt: new Date().toISOString()
  };
}

export type XinhuaOrder = NonNullable<ReturnType<typeof xinhuaOrder>>;
