import { object, type JsonObject } from '../pinganHealth/types';

export const AIA_PAGE = 'https://health-static.aia.com.cn/pta/pt-front/manage/index.html';
export const AIA_ROUTE = '#/ProductsImplement/CaseManage';
export const AIA_API = 'https://healthapi.aia.com.cn/ohp/ohp-pta/service/case/api/pt/';
export const AIA_PAUSED_KEY = 'aiaCollectionPaused';
export const AIA_PROBE_ENABLED_KEY = 'aiaSessionProbeEnabled';
export const AIA_STATUS_KEY = 'aiaCollectionStatus';
export const AIA_PROBE_STATUS_KEY = 'aiaSessionProbeStatus';
export const AIA_COLLECT_ALARM = 'aia-collect-orders';
export const AIA_PROBE_ALARM = 'aia-probe-session';
export const AIA_COLLECT_MINUTES = 60;
export const AIA_PROBE_MINUTES = 2;
export const AIA_STATES = ['01', '05', '12'] as const;
export type AiaState = typeof AIA_STATES[number];

export type AiaCollectionStatus = {
  state: 'waiting' | 'running' | 'completed' | 'partial_failure' | 'error' | 'paused';
  orderCount: number;
  errorCount: number;
  startedAt?: string;
  error?: string;
  taskStatus?: AiaState;
  page?: number;
  pages?: number;
};

export type AiaProbeStatus = {
  state: 'waiting' | 'success' | 'expired' | 'error';
  at?: string;
  since?: number;
  error?: string;
};

export function isAiaTaskPage(url: string | undefined): boolean {
  return url?.split(/[?#]/, 1)[0] === AIA_PAGE && url.split('#')[1]?.split('?')[0] === AIA_ROUTE.slice(1);
}

export function aiaListBody(status: AiaState, currentPage: number): JsonObject {
  return { currentPage, pageSize: 10, status, subStatus: '' };
}

export function aiaPage(value: unknown, page: number): { records: unknown[]; pages: number } {
  const result = object(value);
  const { records, pages, current, total } = result;
  const pageCount = Number(pages);
  if (!Array.isArray(records) || !Number.isSafeInteger(pageCount) || pageCount < 0 ||
      Number(current) !== page || (pageCount === 0 && (records.length || Number(total) !== 0))) {
    throw new Error('友邦列表分页数据无效');
  }
  return { records, pages: pageCount };
}

export function aiaTaskNo(value: unknown): string {
  if (typeof value !== 'string' || !/^PT[0-9]{1,118}$/.test(value)) throw new Error('友邦任务编号无效');
  return value;
}

export function isAiaState(status: unknown): status is AiaState {
  return AIA_STATES.some(value => value === status);
}
