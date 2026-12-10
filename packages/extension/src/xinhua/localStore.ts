import { XINHUA_STATUS_KEY, type XinhuaOrder, type XinhuaStatus } from './collection';

export type XinhuaRunLog = XinhuaStatus & {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  errors: Array<{ at: string; stage: string; message: string; pageNum?: number; orderNo?: string }>;
};

let opening: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('hyyd-xinhua-collection', 2);
    request.onupgradeneeded = event => {
      if (event.oldVersion === 0) request.result.createObjectStore('orders', { keyPath: 'orderNo' });
      request.result.createObjectStore('runs', { keyPath: 'runId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

async function put(store: 'orders' | 'runs', value: XinhuaOrder | XinhuaRunLog): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore(store).put(value);
  });
}

export function saveXinhuaOrder(order: XinhuaOrder): Promise<void> {
  return put('orders', order);
}

export function saveXinhuaRun(run: XinhuaRunLog): Promise<void> {
  return put('runs', run);
}

async function readAll<T>(store: 'orders' | 'runs'): Promise<T[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function exportXinhuaOrders() {
  const orders = await readAll<XinhuaOrder>('orders');
  return { exportedAt: new Date().toISOString(), orders };
}

export async function exportXinhuaLogs() {
  const [runs, stored] = await Promise.all([
    readAll<XinhuaRunLog>('runs'), chrome.storage.local.get(XINHUA_STATUS_KEY)
  ]);
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { exportedAt: new Date().toISOString(), currentStatus: stored[XINHUA_STATUS_KEY] ?? null, runs };
}
