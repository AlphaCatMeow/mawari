import type { CreationTask } from '../types/asset';

const DB_NAME = 'mawari_creation_tasks_v1';
const DB_VERSION = 1;
const STORE_TASKS = 'tasks';

let dbPromise: Promise<IDBDatabase> | null = null;

function isIdbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  if (!isIdbAvailable()) {
    return Promise.reject(new Error('IndexedDB is unavailable'));
  }
  if (dbPromise) return dbPromise;

  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TASKS)) {
        db.createObjectStore(STORE_TASKS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        if (dbPromise === promise) dbPromise = null;
      };
      db.onversionchange = () => {
        if (dbPromise === promise) dbPromise = null;
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => {
      if (dbPromise === promise) dbPromise = null;
      reject(req.error || new Error('Failed to open task database'));
    };
    req.onblocked = () => {
      // Keep the request alive: another tab may finish its version change shortly.
    };
  });
  dbPromise = promise;
  return promise;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Task transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('Task transaction aborted'));
  });
}

function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Task request failed'));
  });
}

/** Object URLs only live for one document. Blobs are persisted and URLs are recreated on restore. */
export function toStoredTaskSnapshot(task: CreationTask): CreationTask {
  return {
    ...task,
    uploadedUrl: undefined,
    portraitUrl: undefined,
  };
}

export async function saveTaskSnapshot(task: CreationTask): Promise<void> {
  if (!isIdbAvailable()) return;
  const db = await openDb();
  const tx = db.transaction(STORE_TASKS, 'readwrite');
  tx.objectStore(STORE_TASKS).put(toStoredTaskSnapshot(task));
  await txDone(tx);
}

export async function deleteTaskSnapshot(taskId: string): Promise<void> {
  if (!isIdbAvailable()) return;
  const db = await openDb();
  const tx = db.transaction(STORE_TASKS, 'readwrite');
  tx.objectStore(STORE_TASKS).delete(taskId);
  await txDone(tx);
}

export async function loadTaskSnapshots(): Promise<CreationTask[]> {
  if (!isIdbAvailable()) return [];
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_TASKS, 'readonly');
    const tasks = await requestResult<CreationTask[]>(tx.objectStore(STORE_TASKS).getAll());
    return Array.isArray(tasks) ? tasks.filter((task) => task && typeof task.id === 'string') : [];
  } catch {
    return [];
  }
}

export function resetTaskDbConnectionForTest(): void {
  dbPromise = null;
}
