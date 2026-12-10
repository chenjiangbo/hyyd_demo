import { HEALTH_STAGES, type CollectionStatus, type HealthStage, type JsonObject } from './types';

const stores = {
  runs: 'runId',
  orders: ['userId', 'pahOrderNo'],
  pages: ['runId', 'pageNum'],
  events: 'id'
};
type Store = keyof typeof stores;
export type HealthRunRecord = CollectionStatus & { runId: string; startedAt: string; completedAt?: string };
let opening: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('hyyd-pingan-health-collection', 1);
    request.onupgradeneeded = () => {
      for (const [name, keyPath] of Object.entries(stores)) request.result.createObjectStore(name, { keyPath });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

export async function saveHealthRecord(store: Store, value: JsonObject): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const records = tx.objectStore(store);
    if (store !== 'orders') {
      records.put(value);
      return;
    }
    const request = records.get([String(value.userId), String(value.pahOrderNo)]);
    request.onsuccess = () => {
      const previous = request.result;
      if (previous) {
        const previousStage = HEALTH_STAGES.indexOf((previous.stage ?? 'feedback') as HealthStage);
        const nextStage = HEALTH_STAGES.indexOf((value.stage ?? 'feedback') as HealthStage);
        if (previousStage < nextStage ||
            (previousStage === 0 && nextStage === 0 && String(previous.lastFeedbackAt) > String(value.lastFeedbackAt))) return;
      }
      const definedValues = Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
      const feedbacks = new Map<string, JsonObject>();
      for (const feedback of [...(previous?.feedbacks ?? []), ...(value.feedbacks as JsonObject[])]) {
        feedbacks.set(JSON.stringify([feedback.segmentId, feedback.feedbackId]), feedback);
      }
      records.put({ ...previous, ...definedValues, feedbacks: [...feedbacks.values()] });
    };
  });
}

async function readStore<T>(store: Store): Promise<T[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function listHealthRuns() {
  return (await readStore<HealthRunRecord>('runs')).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function exportHealthResults() {
  const [runs, orders] = await Promise.all([listHealthRuns(), readStore<JsonObject>('orders')]);
  return { exportedAt: new Date().toISOString(), runs, orders };
}

export async function exportHealthLogs() {
  const [runs, pages, events] = await Promise.all([listHealthRuns(), readStore<JsonObject>('pages'), readStore<JsonObject>('events')]);
  return { exportedAt: new Date().toISOString(), runs, pages, events };
}
