import type { JsonObject } from '../pinganHealth/types';
import {
  AIA_PAUSED_KEY, AIA_PROBE_ENABLED_KEY, AIA_PROBE_STATUS_KEY, AIA_STATUS_KEY,
  type AiaCollectionStatus, type AiaProbeStatus, type AiaState
} from './collection';

export type AiaOrderResult = {
  runId: string;
  userId: string;
  taskNo: string;
  status: AiaState;
  capturedAt: string;
  uploaded: boolean;
  listJson: JsonObject;
  detailJson?: JsonObject;
};

export type AiaRunLog = AiaCollectionStatus & {
  runId: string;
  userId: string;
  startedAt: string;
  finishedAt?: string;
  pageReads: Array<{ at: string; taskStatus: AiaState; page: number; pages: number; recordCount: number }>;
  errors: Array<{ at: string; stage: string; message: string; taskStatus?: AiaState; page?: number; taskNo?: string }>;
};

type AiaDiagnosticEvent = AiaProbeStatus & {
  at: string;
  source: 'probe' | 'session' | 'collection';
  stage?: string;
};

const sensitiveKeys = new Set([
  'authorization', 'token', 'authtoken', 'accesstoken', 'refreshtoken', 'cookie', 'setcookie', 'password',
  'xcanonce', 'signedurl', 'ossfileurl'
]);
let opening: Promise<IDBDatabase> | undefined;

function openDatabase() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('hyyd-aia-collection', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('orders', { keyPath: ['userId', 'taskNo'] });
      request.result.createObjectStore('runs', { keyPath: 'runId' });
      request.result.createObjectStore('events', { autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

function withoutAccessLinks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAccessLinks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !sensitiveKeys.has(key.toLowerCase().replaceAll(/[-_]/g, '')))
    .map(([key, field]) => [key, withoutAccessLinks(field)]));
}

async function put(store: 'orders' | 'runs' | 'events', record: AiaOrderResult | AiaRunLog | AiaDiagnosticEvent) {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore(store).put(record);
  });
}

export function saveAiaOrder(order: AiaOrderResult) {
  return put('orders', { ...order,
    listJson: withoutAccessLinks(order.listJson) as JsonObject,
    detailJson: withoutAccessLinks(order.detailJson) as JsonObject | undefined
  });
}

export function saveAiaRun(run: AiaRunLog) {
  return put('runs', run);
}

export function saveAiaEvent(event: AiaDiagnosticEvent) {
  return put('events', event);
}

function readAll<T>(transaction: IDBTransaction, store: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const request = transaction.objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function exportAiaResults() {
  const db = await openDatabase();
  const tx = db.transaction(['runs', 'orders']);
  const [runs, orders] = await Promise.all([readAll<AiaRunLog>(tx, 'runs'), readAll<AiaOrderResult>(tx, 'orders')]);
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  orders.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  return { exportedAt: new Date().toISOString(), runs: runs.map(({ pageReads, errors, ...run }) => run), orders };
}

export async function exportAiaLogs() {
  const db = await openDatabase();
  const tx = db.transaction(['runs', 'events']);
  const [runs, events, current] = await Promise.all([
    readAll<AiaRunLog>(tx, 'runs'), readAll<AiaDiagnosticEvent>(tx, 'events'),
    chrome.storage.local.get([AIA_STATUS_KEY, AIA_PROBE_STATUS_KEY, AIA_PAUSED_KEY, AIA_PROBE_ENABLED_KEY])
  ]);
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { exportedAt: new Date().toISOString(), currentStatus: current[AIA_STATUS_KEY] ?? null,
    probeStatus: current[AIA_PROBE_STATUS_KEY] ?? null, collectingEnabled: current[AIA_PAUSED_KEY] === false,
    probeEnabled: current[AIA_PROBE_ENABLED_KEY] === true, runs, events };
}
