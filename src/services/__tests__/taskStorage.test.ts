import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreationTask } from '../../types/asset';
import {
  deleteTaskSnapshot,
  loadTaskSnapshots,
  resetTaskDbConnectionForTest,
  saveTaskSnapshot,
  toStoredTaskSnapshot,
} from '../taskStorage';

function makeFakeIndexedDb() {
  const records = new Map<string, CreationTask>();
  return {
    open: vi.fn(() => {
      const req: any = { result: null, error: null };
      const db = {
        objectStoreNames: { contains: () => false },
        createObjectStore: vi.fn(),
        close: vi.fn(),
        onclose: null,
        onversionchange: null,
        transaction: () => {
          const tx: any = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              put: (task: CreationTask) => {
                records.set(task.id, task);
              },
              delete: (id: string) => {
                records.delete(id);
              },
              getAll: () => {
                const getReq: any = { result: Array.from(records.values()) };
                queueMicrotask(() => getReq.onsuccess?.());
                return getReq;
              },
            }),
          };
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }),
  };
}

describe('taskStorage', () => {
  const originalIdb = (globalThis as any).indexedDB;

  beforeEach(() => {
    resetTaskDbConnectionForTest();
    (globalThis as any).indexedDB = makeFakeIndexedDb();
  });

  afterEach(() => {
    resetTaskDbConnectionForTest();
    (globalThis as any).indexedDB = originalIdb;
  });

  it('persists Blobs and task state while stripping document-only object URLs', async () => {
    const portraitBlob = new Blob(['portrait'], { type: 'image/png' });
    const videoBlob = new Blob(['video'], { type: 'video/mp4' });
    const task = {
      id: 'stored-task-1',
      name: '持久化任务',
      phase: 'analyzing_video',
      portraitBlob,
      portraitUrl: 'blob:temporary-portrait',
      uploadedUrl: 'blob:temporary-upload',
      videoBlob,
      remoteTaskId: 'job-1',
      activeOperation: 'video_analyze',
    } as CreationTask;

    await saveTaskSnapshot(task);
    const loaded = await loadTaskSnapshots();

    expect(loaded).toHaveLength(1);
    expect(loaded[0].portraitBlob).toBe(portraitBlob);
    expect(loaded[0].videoBlob).toBe(videoBlob);
    expect(loaded[0].remoteTaskId).toBe('job-1');
    expect(loaded[0].portraitUrl).toBeUndefined();
    expect(loaded[0].uploadedUrl).toBeUndefined();

    await deleteTaskSnapshot(task.id);
    expect(await loadTaskSnapshots()).toEqual([]);
  });

  it('does not mutate the live task when creating a storage snapshot', () => {
    const task = {
      id: 'live-task',
      portraitUrl: 'blob:still-in-use',
      uploadedUrl: 'blob:also-in-use',
    } as CreationTask;
    const stored = toStoredTaskSnapshot(task);

    expect(stored).not.toBe(task);
    expect(stored.portraitUrl).toBeUndefined();
    expect(task.portraitUrl).toBe('blob:still-in-use');
    expect(task.uploadedUrl).toBe('blob:also-in-use');
  });
});
