import type {
  AssetSourceType,
  CharacterAsset,
  CreationTask,
  RelayConfig,
  StylePresetId,
  VideoResolution,
} from '../types/asset';
import {
  DEFAULT_TURNTABLE_VIDEO_PROMPT,
  type TurntablePromptMode,
  buildPhotoToStudioPrompt,
  buildTextToPortraitPrompt,
} from '../lib/prompts';
import { detectLoop, motionResample, orderTurntableFrames } from '../lib/motionAnalyzer';
import {
  analyzeVideoMotion,
  extractResampledFrames,
  waitForPageVisible,
} from '../lib/frameExtractor';
import { createAbortError } from '../lib/videoFramePump';
import {
  flattenPortraitToPureWhite,
  prepareStudioPortraitFromUpload,
} from '../lib/localMatting';
import {
  CorsVideoDownloadError,
  downloadVideoBlob,
  editPortrait,
  generatePortrait,
  pollTurntableVideo,
  submitTurntableVideo,
} from './relayClient';
import { loadRelayConfig, hasRelayCredentials } from './relayConfig';
import { saveAssetToVault, saveGeneratedPortrait } from './vaultStorage';
import {
  deleteTaskSnapshot,
  loadTaskSnapshots,
  saveTaskSnapshot,
} from './taskStorage';

const ACTIVE_TASKS_STORAGE_KEY = 'spinatelier_active_video_tasks_v2';

interface PersistedRemoteVideoTask {
  id: string;
  name: string;
  style: StylePresetId;
  sourceType: AssetSourceType;
  remoteTaskId: string;
  videoPrompt: string;
  videoPromptMode: TurntablePromptMode;
  videoModel?: string;
  videoSeconds: 5 | 6 | 8 | 10;
  videoResolution?: VideoResolution;
  startedAt: number;
}

export interface TaskQueueCallbacks {
  onNotify?: (msg: string) => void;
  onAssetSaved?: (asset: CharacterAsset, taskId: string) => void;
}

export function isTaskRunning(task: CreationTask): boolean {
  return (
    task.phase === 'generating_portrait' ||
    task.phase === 'generating_video' ||
    task.phase === 'analyzing_video' ||
    task.phase === 'extracting_frames'
  );
}

export function isTaskActionNeeded(task: CreationTask): boolean {
  return (
    task.phase === 'portrait_ready' ||
    task.phase === 'ready_to_extract' ||
    task.phase === 'cors_blocked'
  );
}

class BackgroundTaskQueue {
  private tasks = new Map<string, CreationTask>();
  private controllers = new Map<string, AbortController>();
  private listeners = new Set<() => void>();
  private snapshot: CreationTask[] = [];
  private callbacks: TaskQueueCallbacks = {};
  private timerId: number | null = null;
  private videoDecoderTail: Promise<void> = Promise.resolve();
  private restored = false;
  private restorePromise: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistenceTail: Promise<void> = Promise.resolve();
  private pendingPersists = new Map<string, CreationTask | null>();
  private persistedFingerprints = new Map<string, string>();
  private blobIds = new WeakMap<Blob, number>();
  private nextBlobId = 1;

  private safeCreateObjectUrl(blob: Blob): string | undefined {
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        return URL.createObjectURL(blob);
      }
    } catch {
      // ignore in non-browser test environments
    }
    return undefined;
  }

  private safeRevokeObjectUrl(url?: string) {
    if (!url || !url.startsWith('blob:')) return;
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    } catch {
      // ignore
    }
  }

  private emit() {
    this.snapshot = Array.from(this.tasks.values()).sort(
      (a, b) => b.createdAt - a.createdAt
    );
    this.syncTimer();
    this.persistRemoteVideoTasks();
    this.schedulePersistence();
    this.listeners.forEach((fn) => fn());
  }

  private taskFingerprint(task: CreationTask): string {
    // Progress labels and elapsed time are derived at runtime and do not need Blob writes.
    const {
      progress: _progress,
      statusText: _statusText,
      elapsedSec: _elapsedSec,
      updatedAt: _updatedAt,
      uploadedUrl: _uploadedUrl,
      portraitUrl: _portraitUrl,
      ...stable
    } = task;
    return JSON.stringify(stable, (_key, value) => {
      if (typeof Blob !== 'undefined' && value instanceof Blob) {
        let id = this.blobIds.get(value);
        if (!id) {
          id = this.nextBlobId++;
          this.blobIds.set(value, id);
        }
        return `blob-ref:${id}`;
      }
      return value;
    });
  }

  private schedulePersistence() {
    const currentIds = new Set(this.tasks.keys());
    for (const task of this.tasks.values()) {
      const fingerprint = this.taskFingerprint(task);
      const pending = this.pendingPersists.get(task.id);
      const pendingFingerprint = pending ? this.taskFingerprint(pending) : null;
      if (
        this.persistedFingerprints.get(task.id) !== fingerprint &&
        pendingFingerprint !== fingerprint
      ) {
        this.pendingPersists.set(task.id, task);
      }
    }
    const knownIds = new Set([
      ...this.persistedFingerprints.keys(),
      ...this.pendingPersists.keys(),
    ]);
    for (const id of knownIds) {
      if (!currentIds.has(id)) {
        this.pendingPersists.set(id, null);
      }
    }
    if (this.pendingPersists.size > 0 && this.persistTimer === null) {
      this.persistTimer = setTimeout(() => {
        void this.flushPersistence();
      }, 120);
    }
  }

  /** Flush the latest snapshots in order so an older save can never overwrite a newer delete. */
  flushPersistence(): Promise<void> {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.pendingPersists.size === 0) return this.persistenceTail;

    const batch = Array.from(this.pendingPersists.entries());
    this.pendingPersists.clear();
    this.persistenceTail = this.persistenceTail
      .catch(() => {})
      .then(async () => {
        try {
          await Promise.all(
            batch.map(([id, task]) =>
              task ? saveTaskSnapshot(task) : deleteTaskSnapshot(id)
            )
          );
          for (const [id, task] of batch) {
            if (task) this.persistedFingerprints.set(id, this.taskFingerprint(task));
            else this.persistedFingerprints.delete(id);
          }
        } catch {
          // Keep the latest unsaved state queued; a later change/pagehide can retry it.
          for (const [id, task] of batch) {
            if (!this.pendingPersists.has(id)) this.pendingPersists.set(id, task);
          }
        }
      });
    return this.persistenceTail;
  }

  private syncTimer() {
    const hasRunningVideo = Array.from(this.tasks.values()).some(
      (t) => t.phase === 'generating_video' && t.startedAt
    );
    if (hasRunningVideo && this.timerId === null && typeof window !== 'undefined') {
      this.timerId = window.setInterval(() => {
        let changed = false;
        const now = Date.now();
        for (const [id, t] of this.tasks.entries()) {
          if (t.phase === 'generating_video' && t.startedAt) {
            const elapsedSec = Math.max(0, Math.round((now - t.startedAt) / 1000));
            if (elapsedSec !== t.elapsedSec) {
              this.tasks.set(id, { ...t, elapsedSec });
              changed = true;
            }
          }
        }
        if (changed) {
          this.snapshot = Array.from(this.tasks.values()).sort(
            (a, b) => b.createdAt - a.createdAt
          );
          this.listeners.forEach((fn) => fn());
        }
      }, 1000);
    } else if (!hasRunningVideo && this.timerId !== null && typeof window !== 'undefined') {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private persistRemoteVideoTasks() {
    try {
      if (typeof sessionStorage === 'undefined') return;
      const list: PersistedRemoteVideoTask[] = [];
      for (const t of this.tasks.values()) {
        if (t.remoteTaskId) {
          list.push({
            id: t.id,
            name: t.name,
            style: t.style,
            sourceType: t.sourceType,
            remoteTaskId: t.remoteTaskId,
            videoPrompt: t.videoPrompt,
            videoPromptMode: t.videoPromptMode,
            videoModel: t.videoModel,
            videoSeconds: t.videoSeconds,
            videoResolution: t.videoResolution,
            startedAt: t.startedAt || t.createdAt,
          });
        }
      }
      const serialized = JSON.stringify(list);
      // localStorage survives closing the tab; sessionStorage keeps compatibility with older builds.
      if (list.length > 0) {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(ACTIVE_TASKS_STORAGE_KEY, serialized);
        }
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem(ACTIVE_TASKS_STORAGE_KEY, serialized);
        }
      } else {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(ACTIVE_TASKS_STORAGE_KEY);
        }
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem(ACTIVE_TASKS_STORAGE_KEY);
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  private restoreLegacyRemoteTasks(): string[] {
    const restoredIds: string[] = [];
    try {
      const raw =
        (typeof localStorage !== 'undefined'
          ? localStorage.getItem(ACTIVE_TASKS_STORAGE_KEY)
          : null) ||
        (typeof sessionStorage !== 'undefined'
          ? sessionStorage.getItem(ACTIVE_TASKS_STORAGE_KEY)
          : null);
      if (!raw) return restoredIds;
      const list = JSON.parse(raw) as PersistedRemoteVideoTask[];
      if (!Array.isArray(list)) return restoredIds;
      for (const item of list) {
        if (!item?.id || !item?.remoteTaskId || this.tasks.has(item.id)) continue;
        const now = Date.now();
        this.tasks.set(item.id, {
          id: item.id,
          name: item.name || '未完成视频任务',
          entryTab: 'text',
          sourceType: item.sourceType || 'text-to-3d',
          style: item.style || 'realistic',
          description: '',
          autoPureWhite: true,
          photoMode: 'fullbody-normalize',
          cutoutTolerance: 30,
          cutoutFeather: true,
          step: 2,
          phase: 'failed',
          progress: 0,
          statusText: '视频任务已恢复，点击继续轮询',
          elapsedSec: Math.max(0, Math.round((now - (item.startedAt || now)) / 1000)),
          startedAt: item.startedAt || now,
          createdAt: item.startedAt || now,
          updatedAt: now,
          error: `检测到上次未完成的视频任务（${item.remoteTaskId}），点击「继续轮询」恢复进度。`,
          activeOperation: 'video_poll',
          videoPromptMode: 'frozen-turntable',
          videoPrompt: item.videoPrompt || DEFAULT_TURNTABLE_VIDEO_PROMPT,
          videoModel: item.videoModel,
          videoSeconds: item.videoSeconds || 6,
          videoResolution: item.videoResolution === '1080p' ? '1080p' : '720p',
          remoteTaskId: item.remoteTaskId,
          manualStart: 0,
          manualEnd: 0,
          previewSnapshots: [],
          targetFrames: 120,
          webpQuality: 0.8,
          blendSubframes: false,
          extractCutoutEnabled: true,
          extractCutoutTolerance: 14,
          autoFinish: true,
        });
        restoredIds.push(item.id);
      }
    } catch {
      // A malformed legacy fallback must not block full IndexedDB recovery.
    }
    return restoredIds;
  }

  /** Backward-compatible synchronous restore used by older callers and tests. */
  restoreFromSession() {
    if (this.restored) return;
    this.restored = true;
    const ids = this.restoreLegacyRemoteTasks();
    if (ids.length > 0) this.emit();
  }

  restoreFromStorage(cfg: RelayConfig = loadRelayConfig()): Promise<void> {
    if (this.restorePromise) return this.restorePromise;
    this.restored = true;
    this.restorePromise = (async () => {
      const stored = await loadTaskSnapshots();
      const restoredIds: string[] = [];
      for (const item of stored) {
        if (!item?.id || this.tasks.has(item.id)) continue;
        this.tasks.set(item.id, {
          ...item,
          uploadedUrl: item.uploadedBlob
            ? this.safeCreateObjectUrl(item.uploadedBlob)
            : undefined,
          portraitUrl: item.portraitBlob
            ? this.safeCreateObjectUrl(item.portraitBlob)
            : undefined,
          previewSnapshots: item.previewSnapshots || [],
        });
        this.persistedFingerprints.set(item.id, this.taskFingerprint(item));
        restoredIds.push(item.id);
      }

      const legacyIds = this.restoreLegacyRemoteTasks();
      if (restoredIds.length > 0 || legacyIds.length > 0) this.emit();

      for (const id of restoredIds) {
        this.resumeRestoredTask(id, cfg);
      }
      // Legacy records contain only a remote id and were historically restored as failed.
      if (hasRelayCredentials(cfg)) {
        for (const id of legacyIds) this.resumeVideoTask(id, cfg);
      }
    })().catch(() => {
      // Storage denial should not prevent the rest of the app from starting.
    });
    return this.restorePromise;
  }

  private resumeRestoredTask(taskId: string, cfg: RelayConfig) {
    const task = this.tasks.get(taskId);
    if (!task) return;

    if (task.phase === 'generating_portrait') {
      if (task.activeOperation === 'local_cutout' && task.uploadedBlob) {
        this.startLocalCutoutTask(
          {
            name: task.name,
            style: task.style,
            uploadedBlob: task.uploadedBlob,
            tolerance: task.cutoutTolerance,
            feather: task.cutoutFeather,
            photoMode: task.photoMode,
            autoPureWhite: task.autoPureWhite,
          },
          taskId
        );
        return;
      }
      this.patchTask(taskId, {
        phase: 'failed',
        progress: 0,
        statusText: '图片输入已恢复，请确认后重试',
        error:
          '当前图片接口同步返回结果，没有可续查的 job id。原图与参数已恢复；请点击重新生成/预处理。若上次请求已在云端完成，重试可能产生一次新的生成费用。',
      });
      return;
    }

    if (task.phase === 'generating_video') {
      if (task.videoBlob) {
        this.retryAnalysis(taskId);
      } else if (task.remoteTaskId || task.remoteVideoUrl) {
        if (hasRelayCredentials(cfg)) {
          this.resumeVideoTask(taskId, cfg);
        } else {
          this.patchTask(taskId, {
            phase: 'failed',
            statusText: '视频任务已恢复，等待 API Key',
            error: `视频 job id 已保存（${task.remoteTaskId || '直接下载'}）。配置中转站 API Key 后点击「继续轮询」。`,
          });
        }
      } else {
        this.patchTask(taskId, {
          phase: 'failed',
          progress: 0,
          statusText: '提交状态未知，请手动确认后重试',
          error:
            '页面在视频提交响应返回前关闭，尚未保存到 job id，无法确认云端是否已创建任务。请先到中转站后台核对，再决定是否重新提交，避免重复计费。',
        });
      }
      return;
    }

    if (task.phase === 'analyzing_video') {
      if (task.videoBlob) this.retryAnalysis(taskId);
      else if (task.remoteTaskId && hasRelayCredentials(cfg)) this.resumeVideoTask(taskId, cfg);
      else {
        this.patchTask(taskId, {
          phase: 'failed',
          statusText: '任务已恢复，但缺少可分析的视频',
          error: '请重新上传源视频，或提供远端任务与 API 配置后继续。',
        });
      }
      return;
    }

    if (task.phase === 'extracting_frames') {
      if (task.videoBlob && task.motionStats) this.startExtractAndSave(taskId);
      else if (task.videoBlob) this.retryAnalysis(taskId);
      else {
        this.patchTask(taskId, {
          phase: 'failed',
          statusText: '抽帧任务已恢复，但缺少源视频',
          error: '请重新上传源视频后继续抽帧。',
        });
      }
    }
  }

  setCallbacks(cbs: TaskQueueCallbacks) {
    this.callbacks = cbs;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getTasks = (): CreationTask[] => {
    return this.snapshot;
  };

  getTask(id: string): CreationTask | undefined {
    return this.tasks.get(id);
  }

  private newId(): string {
    return `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  private resetController(taskId: string): AbortController {
    const prev = this.controllers.get(taskId);
    prev?.abort();
    const ctrl = new AbortController();
    this.controllers.set(taskId, ctrl);
    return ctrl;
  }

  private patchTask(taskId: string, patch: Partial<CreationTask>): CreationTask | undefined {
    const existing = this.tasks.get(taskId);
    if (!existing) return undefined;
    const next: CreationTask = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    };
    this.tasks.set(taskId, next);
    this.emit();
    return next;
  }

  private replacePortraitBlob(taskId: string, blob: Blob) {
    const existing = this.tasks.get(taskId);
    if (!existing) return;
    this.safeRevokeObjectUrl(existing.portraitUrl);
    const url = this.safeCreateObjectUrl(blob);
    this.patchTask(taskId, { portraitBlob: blob, portraitUrl: url });
  }

  private waitForPrevOrAbort(prev: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return prev.catch(() => {});
    if (signal.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(createAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      prev
        .catch(() => {})
        .then(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            reject(createAbortError());
          } else {
            resolve();
          }
        });
    });
  }

  async withVideoDecoderLock<T>(
    taskId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const effectiveSignal = signal ?? this.controllers.get(taskId)?.signal;
    if (effectiveSignal?.aborted) {
      throw createAbortError();
    }

    const prev = this.videoDecoderTail;
    let releaseCurrent!: () => void;
    const currentDone = new Promise<void>((res) => {
      releaseCurrent = res;
    });
    // Chain prev -> currentDone so an aborted waiter never lets later waiters bypass prev
    this.videoDecoderTail = prev.catch(() => {}).then(() => currentDone);

    let waited = false;
    const waitTimer = typeof window !== 'undefined'
      ? window.setTimeout(() => {
          if (effectiveSignal?.aborted) return;
          waited = true;
          const t = this.tasks.get(taskId);
          if (t && isTaskRunning(t)) {
            this.patchTask(taskId, { statusText: '排队等待本地解码...' });
          }
        }, 60)
      : null;

    try {
      await this.waitForPrevOrAbort(prev, effectiveSignal);
    } catch (err) {
      if (waitTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(waitTimer);
      }
      releaseCurrent();
      throw err;
    }

    if (waitTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(waitTimer);
    }

    if (effectiveSignal?.aborted) {
      releaseCurrent();
      throw createAbortError();
    }

    if (waited) {
      const t = this.tasks.get(taskId);
      if (t && !effectiveSignal?.aborted) {
        this.patchTask(taskId, { statusText: '正在本地解码...' });
      }
    }

    try {
      return await fn();
    } finally {
      releaseCurrent();
    }
  }

  createBaseTask(input: Partial<CreationTask> & { name: string }): CreationTask {
    const id = input.id || this.newId();
    const now = Date.now();
    const task: CreationTask = {
      id,
      entryTab: 'text',
      sourceType: 'text-to-3d',
      style: 'realistic',
      description: '',
      autoPureWhite: true,
      photoMode: 'fullbody-normalize',
      cutoutTolerance: 30,
      cutoutFeather: true,
      step: 1,
      phase: 'generating_portrait',
      progress: -1,
      statusText: '准备中...',
      elapsedSec: 0,
      createdAt: now,
      updatedAt: now,
      videoPromptMode: 'frozen-turntable',
      videoPrompt: DEFAULT_TURNTABLE_VIDEO_PROMPT,
      videoSeconds: 6,
      videoResolution: loadRelayConfig().videoResolution,
      manualStart: 0,
      manualEnd: 0,
      previewSnapshots: [],
      targetFrames: 120,
      webpQuality: 0.8,
      blendSubframes: false,
      extractCutoutEnabled: true,
      extractCutoutTolerance: 14,
      reverseSpin: false,
      autoFinish: false,
      ...input,
      name: input.name.trim() || `新角色 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
    };
    this.tasks.set(id, task);
    this.emit();
    return task;
  }

  updateTaskFields(taskId: string, patch: Partial<CreationTask>) {
    this.patchTask(taskId, patch);
  }

  setTaskPortraitBlob(taskId: string, blob: Blob) {
    this.replacePortraitBlob(taskId, blob);
  }

  createReadyPortraitTask(
    input: {
      name: string;
      description: string;
      style: StylePresetId;
      portraitBlob: Blob;
      uploadedBlob?: Blob;
      entryTab?: 'text' | 'photo';
      step?: 1 | 2;
      portraitSavedToHistory?: boolean;
    },
    existingTaskId?: string
  ): CreationTask {
    const existing = existingTaskId ? this.tasks.get(existingTaskId) : undefined;
    const uploadedUrl = input.uploadedBlob
      ? existing?.uploadedBlob === input.uploadedBlob && existing.uploadedUrl
        ? existing.uploadedUrl
        : this.safeCreateObjectUrl(input.uploadedBlob)
      : existing?.uploadedUrl;
    const task =
      existing ||
      this.createBaseTask({
        name: input.name || '历史角色',
        entryTab: input.entryTab || 'text',
        sourceType: input.entryTab === 'photo' ? 'photo-to-3d' : 'text-to-3d',
        style: input.style,
        description: input.description,
        uploadedBlob: input.uploadedBlob,
        uploadedUrl,
        step: input.step ?? 1,
        phase: 'portrait_ready',
        progress: 100,
        statusText: '正面图已就绪，点此确认',
        portraitSavedToHistory: Boolean(input.portraitSavedToHistory),
      });

    if (existing && input.uploadedBlob && existing.uploadedUrl && existing.uploadedUrl !== uploadedUrl) {
      this.safeRevokeObjectUrl(existing.uploadedUrl);
    }

    this.replacePortraitBlob(task.id, input.portraitBlob);
    this.patchTask(task.id, {
      name: input.name.trim() || task.name,
      entryTab: input.entryTab || 'text',
      sourceType: input.entryTab === 'photo' ? 'photo-to-3d' : 'text-to-3d',
      style: input.style,
      description: input.description,
      ...(input.uploadedBlob ? { uploadedBlob: input.uploadedBlob, uploadedUrl } : {}),
      ...(input.portraitSavedToHistory !== undefined
        ? { portraitSavedToHistory: input.portraitSavedToHistory }
        : {}),
      step: input.step ?? 1,
      phase: 'portrait_ready',
      progress: 100,
      statusText: '正面图已就绪，点此确认',
      activeOperation: undefined,
      error: undefined,
    });
    return this.tasks.get(task.id)!;
  }

  startTextPortraitTask(
    cfg: RelayConfig,
    input: {
      name: string;
      style: StylePresetId;
      description: string;
      autoPureWhite: boolean;
    },
    existingTaskId?: string
  ): CreationTask {
    const task =
      (existingTaskId && this.tasks.get(existingTaskId)) ||
      this.createBaseTask({
        name: input.name || '文生角色',
        entryTab: 'text',
        sourceType: 'text-to-3d',
        style: input.style,
        description: input.description,
        autoPureWhite: input.autoPureWhite,
        step: 1,
        phase: 'generating_portrait',
        progress: -1,
        statusText: '正在生成正面全身图...',
      });

    this.patchTask(task.id, {
      name: input.name.trim() || task.name,
      entryTab: 'text',
      sourceType: 'text-to-3d',
      style: input.style,
      description: input.description,
      autoPureWhite: input.autoPureWhite,
      step: 1,
      phase: 'generating_portrait',
      progress: -1,
      statusText: '正在生成正面全身图...',
      activeOperation: 'text_portrait',
      error: undefined,
    });

    const ctrl = this.resetController(task.id);
    const prompt = buildTextToPortraitPrompt(input.style, input.description);

    (async () => {
      try {
        const rawBlob = await generatePortrait(cfg, prompt, ctrl.signal);
        if (ctrl.signal.aborted) return;
        const finalBlob = input.autoPureWhite
          ? await flattenPortraitToPureWhite(rawBlob, 24)
          : rawBlob;
        if (ctrl.signal.aborted || !this.tasks.has(task.id)) return;
        this.replacePortraitBlob(task.id, finalBlob);
        void saveGeneratedPortrait({
          blob: finalBlob,
          name: input.name.trim() || task.name,
          description: input.description,
          style: input.style,
          source: 'text',
        });
        const updated = this.patchTask(task.id, {
          phase: 'portrait_ready',
          progress: 100,
          statusText: '正面图已就绪，点此确认',
          error: undefined,
        });
        this.callbacks.onNotify?.(`「${updated?.name || task.name}」正面图已就绪，点击左侧任务继续`);
      } catch (err: any) {
        if (err?.name === 'AbortError' || !this.tasks.has(task.id)) return;
        this.patchTask(task.id, {
          phase: 'failed',
          progress: 0,
          statusText: '正面图生成失败',
          error: err?.message || '文生图失败',
        });
      }
    })();

    return this.tasks.get(task.id)!;
  }

  startLocalCutoutTask(
    input: {
      name: string;
      style: StylePresetId;
      uploadedBlob: Blob;
      tolerance: number;
      feather: boolean;
      photoMode: 'cutout-studio' | 'fullbody-normalize';
      autoPureWhite: boolean;
    },
    existingTaskId?: string
  ): CreationTask {
    const existing = existingTaskId ? this.tasks.get(existingTaskId) : undefined;
    const uploadedUrl =
      existing?.uploadedBlob === input.uploadedBlob && existing.uploadedUrl
        ? existing.uploadedUrl
        : this.safeCreateObjectUrl(input.uploadedBlob);

    const task =
      existing ||
      this.createBaseTask({
        name: input.name || '抠图角色',
        entryTab: 'photo',
        sourceType: 'photo-to-3d',
        style: input.style,
        uploadedBlob: input.uploadedBlob,
        uploadedUrl,
        cutoutTolerance: input.tolerance,
        cutoutFeather: input.feather,
        photoMode: input.photoMode,
        autoPureWhite: input.autoPureWhite,
        step: 1,
        phase: 'generating_portrait',
        progress: -1,
        statusText: '正在本地极速抠图...',
      });

    if (existing && existing.uploadedUrl && existing.uploadedUrl !== uploadedUrl) {
      this.safeRevokeObjectUrl(existing.uploadedUrl);
    }

    this.patchTask(task.id, {
      name: input.name.trim() || task.name,
      entryTab: 'photo',
      sourceType: 'photo-to-3d',
      style: input.style,
      uploadedBlob: input.uploadedBlob,
      uploadedUrl,
      cutoutTolerance: input.tolerance,
      cutoutFeather: input.feather,
      photoMode: input.photoMode,
      autoPureWhite: input.autoPureWhite,
      step: 1,
      phase: 'generating_portrait',
      progress: -1,
      statusText: '正在本地极速抠图...',
      activeOperation: 'local_cutout',
      error: undefined,
    });

    const ctrl = this.resetController(task.id);
    (async () => {
      try {
        const res = await prepareStudioPortraitFromUpload(input.uploadedBlob, {
          tolerance: input.tolerance,
          feather: input.feather,
          targetWidth: 720,
          targetHeight: 1280,
          shadowOpacity: 0,
        });
        if (ctrl.signal.aborted || !this.tasks.has(task.id)) return;
        this.replacePortraitBlob(task.id, res.studioBlob);
        this.patchTask(task.id, {
          cutoutPreviewUrl: res.cutoutDataUrl,
          portraitSavedToHistory: false,
          phase: 'portrait_ready',
          progress: 100,
          statusText: '抠图已就绪，点此确认',
          error: undefined,
        });
      } catch (err: any) {
        if (err?.name === 'AbortError' || !this.tasks.has(task.id)) return;
        this.patchTask(task.id, {
          phase: 'failed',
          progress: 0,
          statusText: '本地抠图失败',
          error: err?.message || '本地抠图失败',
        });
      }
    })();

    return this.tasks.get(task.id)!;
  }

  startAiCutoutTask(
    cfg: RelayConfig,
    input: {
      name: string;
      style: StylePresetId;
      uploadedBlob: Blob;
      photoMode: 'cutout-studio' | 'fullbody-normalize';
      autoPureWhite: boolean;
    },
    existingTaskId?: string
  ): CreationTask {
    const existing = existingTaskId ? this.tasks.get(existingTaskId) : undefined;
    const uploadedUrl =
      existing?.uploadedBlob === input.uploadedBlob && existing.uploadedUrl
        ? existing.uploadedUrl
        : this.safeCreateObjectUrl(input.uploadedBlob);

    const task =
      existing ||
      this.createBaseTask({
        name: input.name || 'AI 抠图角色',
        entryTab: 'photo',
        sourceType: 'photo-to-3d',
        style: input.style,
        uploadedBlob: input.uploadedBlob,
        uploadedUrl,
        photoMode: input.photoMode,
        autoPureWhite: input.autoPureWhite,
        step: 1,
        phase: 'generating_portrait',
        progress: -1,
        statusText: '正在 AI 抠图影棚化...',
      });

    if (existing && existing.uploadedUrl && existing.uploadedUrl !== uploadedUrl) {
      this.safeRevokeObjectUrl(existing.uploadedUrl);
    }

    this.patchTask(task.id, {
      name: input.name.trim() || task.name,
      entryTab: 'photo',
      sourceType: 'photo-to-3d',
      style: input.style,
      uploadedBlob: input.uploadedBlob,
      uploadedUrl,
      photoMode: input.photoMode,
      autoPureWhite: input.autoPureWhite,
      step: 1,
      phase: 'generating_portrait',
      progress: -1,
      statusText: '正在 AI 抠图影棚化...',
      activeOperation: 'ai_cutout',
      error: undefined,
    });

    const ctrl = this.resetController(task.id);
    const prompt = buildPhotoToStudioPrompt(input.photoMode, input.style);

    (async () => {
      try {
        const rawBlob = await editPortrait(cfg, input.uploadedBlob, prompt, ctrl.signal);
        if (ctrl.signal.aborted) return;
        const finalBlob = input.autoPureWhite
          ? await flattenPortraitToPureWhite(rawBlob, 24)
          : rawBlob;
        if (ctrl.signal.aborted || !this.tasks.has(task.id)) return;
        this.replacePortraitBlob(task.id, finalBlob);
        void saveGeneratedPortrait({
          blob: finalBlob,
          name: input.name.trim() || task.name,
          description: '',
          style: input.style,
          source: 'ai-cutout',
        });
        const updated = this.patchTask(task.id, {
          portraitSavedToHistory: true,
          phase: 'portrait_ready',
          progress: 100,
          statusText: '影棚图已就绪，点此确认',
          error: undefined,
        });
        this.callbacks.onNotify?.(`「${updated?.name || task.name}」AI 影棚图已就绪，点击左侧任务继续`);
      } catch (err: any) {
        if (err?.name === 'AbortError' || !this.tasks.has(task.id)) return;
        this.patchTask(task.id, {
          phase: 'failed',
          progress: 0,
          statusText: 'AI 影棚化失败',
          error: err?.message || 'AI 影棚化失败',
        });
      }
    })();

    return this.tasks.get(task.id)!;
  }

  startVideoGeneration(taskId: string, cfg: RelayConfig) {
    const task = this.tasks.get(taskId);
    if (!task || !task.portraitBlob) return;

    const effectiveModel = (task.videoModel || cfg.videoModel).trim();
    const effectiveCfg: RelayConfig =
      effectiveModel && effectiveModel !== cfg.videoModel
        ? { ...cfg, videoModel: effectiveModel }
        : cfg;

    const startedAt = Date.now();
    this.patchTask(taskId, {
      step: 2,
      phase: 'generating_video',
      progress: 5,
      statusText: '正在提交 360° 视频任务...',
      elapsedSec: 0,
      startedAt,
      videoModel: effectiveModel,
      autoFinish: true,
      activeOperation: 'video_generate',
      remoteTaskId: undefined,
      remoteVideoUrl: undefined,
      corsFallbackUrl: undefined,
      error: undefined,
    });

    const ctrl = this.resetController(taskId);
    const portraitBlob = task.portraitBlob;
    const prompt = task.videoPrompt;
    const seconds = task.videoSeconds;
    const resolution: VideoResolution = task.videoResolution || effectiveCfg.videoResolution || '720p';

    (async () => {
      try {
        const submitted = await submitTurntableVideo(
          effectiveCfg,
          {
            prompt,
            firstFrame: portraitBlob,
            lastFrame: portraitBlob,
            seconds,
            resolution,
            aspectRatio: '9:16',
          },
          ctrl.signal
        );
        if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;

        if (submitted.immediateVideoUrl) {
          this.patchTask(taskId, {
            progress: 92,
            statusText: '正在下载 360° 视频...',
            remoteTaskId: submitted.taskId,
            remoteVideoUrl: submitted.immediateVideoUrl,
            activeOperation: 'video_poll',
          });
          const mp4 = await downloadVideoBlob(
            effectiveCfg,
            { videoUrl: submitted.immediateVideoUrl },
            ctrl.signal
          );
          if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;
          await this.runAnalysisForTask(taskId, mp4, `${task.name}_360.mp4`, ctrl.signal);
          return;
        }

        this.patchTask(taskId, {
          remoteTaskId: submitted.taskId,
          activeOperation: 'video_poll',
          progress: 12,
          statusText: '视频排队中...',
        });

        const mp4 = await pollTurntableVideo(
          effectiveCfg,
          submitted.taskId,
          startedAt,
          (st) => {
            if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;
            const statusText =
              st.phase === 'queued'
                ? '视频排队中...'
                : st.phase === 'downloading'
                ? '正在下载 MP4...'
                : '正在生成 360° 视频...';
            this.patchTask(taskId, {
              phase: 'generating_video',
              progress:
                st.phase === 'downloading'
                  ? 95
                  : st.progress !== undefined
                  ? Math.max(10, Math.min(92, st.progress))
                  : -1,
              statusText,
              elapsedSec: st.elapsedSec,
              ...(st.videoUrl ? { remoteVideoUrl: st.videoUrl } : {}),
            });
          },
          ctrl.signal
        );

        if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;
        await this.runAnalysisForTask(taskId, mp4, `${task.name}_360.mp4`, ctrl.signal);
      } catch (err: any) {
        if (err?.name === 'AbortError' || !this.tasks.has(taskId)) return;
        if (err instanceof CorsVideoDownloadError) {
          const updated = this.patchTask(taskId, {
            phase: 'cors_blocked',
            progress: 100,
            statusText: '需手动下载 MP4',
            corsFallbackUrl: err.directUrl,
            error: err.message,
          });
          this.callbacks.onNotify?.(`「${updated?.name || task.name}」视频已生成，但需手动下载 MP4`);
          return;
        }
        this.patchTask(taskId, {
          phase: 'failed',
          progress: 0,
          statusText: '360° 视频生成失败',
          error: err?.message || '视频生成失败',
        });
      }
    })();
  }

  resumeVideoTask(taskId: string, cfg: RelayConfig) {
    const task = this.tasks.get(taskId);
    if (!task || (!task.remoteTaskId && !task.remoteVideoUrl)) return;

    const startedAt = task.startedAt || Date.now();
    this.patchTask(taskId, {
      step: 2,
      phase: 'generating_video',
      progress: -1,
      statusText: '正在恢复视频任务轮询...',
      startedAt,
      autoFinish: true,
      activeOperation: 'video_poll',
      error: undefined,
    });
    const ctrl = this.resetController(taskId);
    const remoteTaskId = task.remoteTaskId;
    const remoteVideoUrl = task.remoteVideoUrl;

    (async () => {
      try {
        const mp4 = remoteVideoUrl
          ? await downloadVideoBlob(cfg, { videoUrl: remoteVideoUrl }, ctrl.signal)
          : await pollTurntableVideo(
              cfg,
              remoteTaskId!,
              startedAt,
              (st) => {
                if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;
                this.patchTask(taskId, {
                  phase: 'generating_video',
                  progress:
                    st.phase === 'downloading'
                      ? 95
                      : st.progress !== undefined
                      ? Math.max(10, Math.min(92, st.progress))
                      : -1,
                  statusText:
                    st.phase === 'downloading'
                      ? '正在下载 MP4...'
                      : '正在生成 360° 视频...',
                  elapsedSec: st.elapsedSec,
                  ...(st.videoUrl ? { remoteVideoUrl: st.videoUrl } : {}),
                });
              },
              ctrl.signal
            );
        if (ctrl.signal.aborted || !this.tasks.has(taskId)) return;
        await this.runAnalysisForTask(taskId, mp4, `${task.name}_360.mp4`, ctrl.signal);
      } catch (err: any) {
        if (err?.name === 'AbortError' || !this.tasks.has(taskId)) return;
        if (err instanceof CorsVideoDownloadError) {
          this.patchTask(taskId, {
            phase: 'cors_blocked',
            progress: 100,
            statusText: '需手动下载 MP4',
            corsFallbackUrl: err.directUrl,
            error: err.message,
          });
          return;
        }
        this.patchTask(taskId, {
          phase: 'failed',
          progress: 0,
          statusText: '恢复轮询失败',
          error: err?.message || '恢复轮询失败',
        });
      }
    })();
  }

  private async runAnalysisForTask(
    taskId: string,
    videoBlob: Blob,
    videoName: string,
    signal: AbortSignal
  ) {
    const autoFinish = Boolean(this.tasks.get(taskId)?.autoFinish);
    this.patchTask(taskId, {
      step: autoFinish ? 2 : 3,
      phase: 'analyzing_video',
      progress: 0,
      statusText: autoFinish ? '正在分析 360° 旋转...' : '正在扫描视频运动...',
      videoBlob,
      videoName,
      motionStats: undefined,
      loopInfo: undefined,
      previewSnapshots: [],
      corsFallbackUrl: undefined,
      activeOperation: 'video_analyze',
      error: undefined,
    });

    try {
      await waitForPageVisible(signal, () => {
        if (signal.aborted || !this.tasks.has(taskId)) return;
        this.patchTask(taskId, {
          statusText: '视频已下载，切回页面后自动开始分析...',
        });
      });
      if (signal.aborted || !this.tasks.has(taskId)) return;
      this.patchTask(taskId, {
        statusText: autoFinish ? '正在分析 360° 旋转...' : '正在扫描视频运动...',
      });

      const res = await this.withVideoDecoderLock(
        taskId,
        () =>
          analyzeVideoMotion(
            videoBlob,
            24,
            (ratio) => {
              if (signal.aborted || !this.tasks.has(taskId)) return;
              this.patchTask(taskId, {
                progress: Math.round(ratio * 100),
                statusText: `分析画面 ${Math.round(ratio * 100)}%`,
              });
            },
            signal
          ),
        signal
      );
      if (signal.aborted || !this.tasks.has(taskId)) return;
      const detected = detectLoop(res.stats);
      const shouldReverse = (res.stats.meanHorizontalShift ?? 0) > 0.08;
      const shouldAutoFinish = Boolean(this.tasks.get(taskId)?.autoFinish);
      if (shouldAutoFinish) {
        const targetFrames = this.tasks.get(taskId)?.targetFrames || 120;
        this.patchTask(taskId, {
          step: 2,
          phase: 'extracting_frames',
          progress: 0,
          statusText: `正在抽取 ${targetFrames} 帧...`,
          motionStats: res.stats,
          loopInfo: detected,
          manualStart: detected.start,
          manualEnd: detected.end,
          reverseSpin: shouldReverse,
          previewSnapshots: res.previewSnapshots,
          error: undefined,
        });
        await this.runExtractAndSaveForTask(taskId, signal);
        return;
      }
      const updated = this.patchTask(taskId, {
        step: 3,
        phase: 'ready_to_extract',
        progress: 100,
        statusText: '视频就绪，点此确认入库',
        motionStats: res.stats,
        loopInfo: detected,
        manualStart: detected.start,
        manualEnd: detected.end,
        reverseSpin: shouldReverse,
        previewSnapshots: res.previewSnapshots,
        error: undefined,
      });
      this.callbacks.onNotify?.(`「${updated?.name || '角色'}」360° 视频已分析完成，点击左侧任务确认入库`);
    } catch (err: any) {
      if (err?.name === 'AbortError' || !this.tasks.has(taskId)) return;
      this.patchTask(taskId, {
        phase: 'failed',
        progress: 0,
        statusText: '视频分析失败',
        error: err?.message || '分析视频失败',
      });
    }
  }

  retryAnalysis(taskId: string) {
    const task = this.tasks.get(taskId);
    if (!task || !task.videoBlob) return;
    const ctrl = this.resetController(taskId);
    void this.runAnalysisForTask(
      taskId,
      task.videoBlob,
      task.videoName || `${task.name || 'video'}_360.mp4`,
      ctrl.signal
    );
  }

  startVideoImportTask(
    videoBlob: Blob,
    fileName: string,
    opts?: {
      existingTaskId?: string;
      name?: string;
      style?: StylePresetId;
      sourceType?: AssetSourceType;
    }
  ): CreationTask {
    const cleanName =
      opts?.name?.trim() ||
      fileName.replace(/\.[^.]+$/, '').replace(/_360$/i, '') ||
      '导入视频角色';

    const existing = opts?.existingTaskId ? this.tasks.get(opts.existingTaskId) : undefined;
    const task =
      existing ||
      this.createBaseTask({
        name: cleanName,
        entryTab: 'video',
        sourceType: opts?.sourceType || 'video-import',
        style: opts?.style || 'custom',
        step: 3,
        phase: 'analyzing_video',
        progress: 0,
        statusText: '正在准备扫描视频...',
        videoBlob,
        videoName: fileName,
        autoFinish: false,
      });

    if (existing) {
      this.patchTask(task.id, {
        name: opts?.name?.trim() || existing.name,
        style: opts?.style || existing.style,
        sourceType: opts?.sourceType || existing.sourceType,
        autoFinish: false,
      });
    }

    const ctrl = this.resetController(task.id);
    void this.runAnalysisForTask(task.id, videoBlob, fileName, ctrl.signal);
    return this.tasks.get(task.id)!;
  }

  startExtractAndSave(taskId: string) {
    const task = this.tasks.get(taskId);
    if (!task || !task.videoBlob || !task.motionStats) return;
    const ctrl = this.resetController(taskId);
    void this.runExtractAndSaveForTask(taskId, ctrl.signal);
  }

  private async runExtractAndSaveForTask(taskId: string, signal: AbortSignal) {
    const task = this.tasks.get(taskId);
    if (!task || !task.videoBlob || !task.motionStats) return;

    const loopInfo = detectLoop(task.motionStats, task.manualStart, task.manualEnd);
    this.patchTask(taskId, {
      step: task.autoFinish ? 2 : 3,
      phase: 'extracting_frames',
      progress: 0,
      statusText: `正在抽取 ${task.targetFrames} 帧...`,
      loopInfo,
      activeOperation: 'frame_extract',
      savedAssetId: task.savedAssetId || `asset-${taskId}`,
      error: undefined,
    });

    const snapshotTask = this.tasks.get(taskId)!;

    try {
      await waitForPageVisible(signal, () => {
        if (signal.aborted || !this.tasks.has(taskId)) return;
        this.patchTask(taskId, {
          statusText: '切回页面后自动继续抽帧...',
        });
      });
      if (signal.aborted || !this.tasks.has(taskId)) return;
      this.patchTask(taskId, {
        statusText: `正在抽取 ${snapshotTask.targetFrames} 帧...`,
      });

      const rawFrameFloats = motionResample(
        snapshotTask.motionStats!,
        loopInfo.start,
        loopInfo.end,
        snapshotTask.targetFrames
      );
      const frameFloats = orderTurntableFrames(
        rawFrameFloats,
        Boolean(snapshotTask.reverseSpin)
      );
      const extracted = await this.withVideoDecoderLock(
        taskId,
        () =>
          extractResampledFrames(
            snapshotTask.videoBlob!,
            snapshotTask.motionStats!.fps,
            frameFloats,
            {
              width: 540,
              quality: snapshotTask.webpQuality,
              blend: snapshotTask.blendSubframes,
              cutout: snapshotTask.extractCutoutEnabled,
              cutoutTolerance: snapshotTask.extractCutoutTolerance,
            },
            (ratio) => {
              if (signal.aborted || !this.tasks.has(taskId)) return;
              this.patchTask(taskId, {
                progress: Math.round(ratio * 100),
                statusText: `抽取帧 ${Math.round(ratio * 100)}%`,
              });
            },
            signal
          ),
        signal
      );
      if (signal.aborted || !this.tasks.has(taskId)) return;

      const saved = await saveAssetToVault({
        id: snapshotTask.savedAssetId || `asset-${taskId}`,
        name: snapshotTask.name || '新角色',
        style: snapshotTask.style,
        sourceType: snapshotTask.sourceType,
        prompt:
          snapshotTask.entryTab === 'text'
            ? buildTextToPortraitPrompt(snapshotTask.style, snapshotTask.description)
            : undefined,
        frames: extracted.frames,
        frontBlob: snapshotTask.portraitBlob || extracted.frames[0],
        videoBlob: snapshotTask.videoBlob,
        width: extracted.width,
        height: extracted.height,
        loopStart: loopInfo.start,
        loopEnd: loopInfo.end,
        totalFrames: snapshotTask.motionStats!.frameCount,
        tailStatic: loopInfo.tailStatic,
        closureGap: loopInfo.closureGap,
        closureQuality: loopInfo.closureQuality,
        preMatted: extracted.preMatted,
        cutoutEnabled: snapshotTask.extractCutoutEnabled,
        cutoutTolerance: snapshotTask.extractCutoutTolerance,
      });

      this.removeTaskCleanup(taskId);
      this.callbacks.onAssetSaved?.(saved, taskId);
    } catch (err: any) {
      if (err?.name === 'AbortError' || !this.tasks.has(taskId)) return;
      this.patchTask(taskId, {
        phase: 'failed',
        progress: 0,
        statusText: '抽帧入库失败',
        error: err?.message || '抽帧保存失败',
      });
    }
  }

  private removeTaskCleanup(taskId: string) {
    const existing = this.tasks.get(taskId);
    if (existing) {
      this.safeRevokeObjectUrl(existing.portraitUrl);
      this.safeRevokeObjectUrl(existing.uploadedUrl);
    }
    this.controllers.delete(taskId);
    this.tasks.delete(taskId);
    this.emit();
  }

  cancelAndRemoveTask(taskId: string) {
    const ctrl = this.controllers.get(taskId);
    ctrl?.abort();
    this.removeTaskCleanup(taskId);
  }
}

export const taskQueue = new BackgroundTaskQueue();
