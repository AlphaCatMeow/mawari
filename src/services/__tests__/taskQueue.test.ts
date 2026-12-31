import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterAsset, MotionStats, RelayConfig } from '../../types/asset';

const mockMotionStats: MotionStats = {
  frameCount: 60,
  diffPrev: Array.from({ length: 60 }, (_, i) => (i === 0 ? 0 : 1.5)),
  diffTo0: Array.from({ length: 60 }, (_, i) => Math.sin((i / 59) * Math.PI) * 10),
  fps: 12,
  duration: 5,
  meanHorizontalShift: 0,
};

const restoreCfg: RelayConfig = {
  baseUrl: 'https://relay.example.com/v1',
  apiKey: 'sk-test',
  rememberKey: true,
  imageModel: 'image-model',
  imageEditModel: 'image-edit-model',
  imageApiMode: 'auto',
  videoModel: 'video-model',
  videoResolution: '720p',
  videoAdapterPreset: 'json-first-last',
  videoSubmitPath: '/v1/videos',
  videoStatusPath: '/v1/videos/{id}',
  videoContentPath: '/v1/videos/{id}/content',
  videoRequestFormat: 'json',
  firstFrameField: 'first_frame_image',
  lastFrameField: 'last_frame_image',
  corsProxyUrl: '',
};

const {
  mockAnalyzeVideoMotion,
  mockExtractResampledFrames,
  mockWaitForPageVisible,
  mockSaveAssetToVault,
  mockSubmitTurntableVideo,
  mockPollTurntableVideo,
  mockDownloadVideoBlob,
  mockLoadTaskSnapshots,
  mockSaveTaskSnapshot,
  mockDeleteTaskSnapshot,
  mockEditPortrait,
  mockGeneratePortrait,
} = vi.hoisted(() => ({
  mockAnalyzeVideoMotion: vi.fn(),
  mockExtractResampledFrames: vi.fn(),
  mockWaitForPageVisible: vi.fn(async () => {}),
  mockSaveAssetToVault: vi.fn(),
  mockSubmitTurntableVideo: vi.fn(),
  mockPollTurntableVideo: vi.fn(),
  mockDownloadVideoBlob: vi.fn(),
  mockLoadTaskSnapshots: vi.fn(),
  mockSaveTaskSnapshot: vi.fn(),
  mockDeleteTaskSnapshot: vi.fn(),
  mockEditPortrait: vi.fn(),
  mockGeneratePortrait: vi.fn(),
}));

vi.mock('../../lib/frameExtractor', () => ({
  analyzeVideoMotion: mockAnalyzeVideoMotion,
  extractResampledFrames: mockExtractResampledFrames,
  waitForPageVisible: mockWaitForPageVisible,
}));

vi.mock('../vaultStorage', () => ({
  saveAssetToVault: mockSaveAssetToVault,
  saveGeneratedPortrait: vi.fn(async () => {}),
}));

vi.mock('../taskStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../taskStorage')>();
  return {
    loadTaskSnapshots: mockLoadTaskSnapshots,
    saveTaskSnapshot: (task: Parameters<typeof actual.saveTaskSnapshot>[0]) =>
      mockSaveTaskSnapshot(actual.toStoredTaskSnapshot(task)),
    deleteTaskSnapshot: mockDeleteTaskSnapshot,
  };
});

vi.mock('../relayClient', () => ({
  CorsVideoDownloadError: class CorsVideoDownloadError extends Error {
    directUrl: string;
    constructor(msg: string, directUrl: string) {
      super(msg);
      this.name = 'CorsVideoDownloadError';
      this.directUrl = directUrl;
    }
  },
  submitTurntableVideo: mockSubmitTurntableVideo,
  pollTurntableVideo: mockPollTurntableVideo,
  downloadVideoBlob: mockDownloadVideoBlob,
  editPortrait: mockEditPortrait,
  generatePortrait: mockGeneratePortrait,
}));

import {
  isTaskActionNeeded,
  isTaskRunning,
  taskQueue,
} from '../taskQueue';

afterEach(async () => {
  taskQueue.setCallbacks({});
  for (const t of [...taskQueue.getTasks()]) {
    taskQueue.cancelAndRemoveTask(t.id);
  }
  await taskQueue.flushPersistence();
  (taskQueue as any).restored = false;
  (taskQueue as any).restorePromise = null;
  (taskQueue as any).persistedFingerprints.clear();
  (taskQueue as any).pendingPersists.clear();
  mockAnalyzeVideoMotion.mockReset();
  mockExtractResampledFrames.mockReset();
  mockWaitForPageVisible.mockReset();
  mockWaitForPageVisible.mockImplementation(async () => {});
  mockSaveAssetToVault.mockReset();
  mockSubmitTurntableVideo.mockReset();
  mockPollTurntableVideo.mockReset();
  mockDownloadVideoBlob.mockReset();
  mockLoadTaskSnapshots.mockReset();
  mockLoadTaskSnapshots.mockResolvedValue([]);
  mockSaveTaskSnapshot.mockReset();
  mockSaveTaskSnapshot.mockResolvedValue(undefined);
  mockDeleteTaskSnapshot.mockReset();
  mockDeleteTaskSnapshot.mockResolvedValue(undefined);
  mockEditPortrait.mockReset();
  mockGeneratePortrait.mockReset();
});

describe('BackgroundTaskQueue', () => {
  it('tracks multiple concurrent tasks newest-first and notifies subscribers', () => {
    let notified = 0;
    const unsub = taskQueue.subscribe(() => {
      notified++;
    });

    const t1 = taskQueue.createBaseTask({
      id: 't1',
      name: '角色A',
      phase: 'generating_video',
      createdAt: 1000,
    });
    const t2 = taskQueue.createBaseTask({
      id: 't2',
      name: '角色B',
      phase: 'portrait_ready',
      createdAt: 2000,
    });

    expect(notified).toBeGreaterThanOrEqual(2);
    const list = taskQueue.getTasks();
    expect(list.map((t) => t.id)).toEqual([t2.id, t1.id]);

    expect(isTaskRunning(t1)).toBe(true);
    expect(t1.photoMode).toBe('cutout-studio');
    expect(isTaskActionNeeded(t1)).toBe(false);
    expect(isTaskRunning(t2)).toBe(false);
    expect(isTaskActionNeeded(t2)).toBe(true);

    unsub();
  });

  it('updates task fields and cleanly cancels/removes tasks', () => {
    const t = taskQueue.createBaseTask({
      id: 't-edit',
      name: '原始名',
      phase: 'analyzing_video',
      step: 3,
      progress: 10,
    });
    taskQueue.updateTaskFields(t.id, { name: '修改名', progress: 55 });
    expect(taskQueue.getTask(t.id)?.name).toBe('修改名');
    expect(taskQueue.getTask(t.id)?.progress).toBe(55);

    taskQueue.cancelAndRemoveTask(t.id);
    expect(taskQueue.getTask(t.id)).toBeUndefined();
    expect(taskQueue.getTasks()).toHaveLength(0);
  });

  it('withVideoDecoderLock rejects immediately without executing fn when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const fn = vi.fn(async () => 'should-not-run');

    await expect(
      taskQueue.withVideoDecoderLock('task-pre-aborted', fn, ac.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('withVideoDecoderLock aborts queued waiter without executing fn while preserving serialization for later waiters', async () => {
    let releaseTask1!: () => void;
    const task1Started = new Promise<void>((res) => {
      void taskQueue.withVideoDecoderLock('task-1', async () => {
        res();
        await new Promise<void>((done) => {
          releaseTask1 = done;
        });
        return 't1';
      });
    });

    await task1Started;

    // Task 2 queues behind Task 1, then aborts while queued
    const ac2 = new AbortController();
    const fn2 = vi.fn(async () => 't2');
    const p2 = taskQueue.withVideoDecoderLock('task-2', fn2, ac2.signal);

    // Task 3 queues behind Task 2
    let task3Entered = false;
    const fn3 = vi.fn(async () => {
      task3Entered = true;
      return 't3';
    });
    const p3 = taskQueue.withVideoDecoderLock('task-3', fn3);

    // Abort Task 2 while Task 1 is STILL holding the lock
    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn2).not.toHaveBeenCalled();

    // Task 3 MUST still wait for Task 1 (no concurrent execution!)
    await new Promise((r) => setTimeout(r, 15));
    expect(task3Entered).toBe(false);

    // Release Task 1 -> Task 3 now runs cleanly
    releaseTask1();
    await expect(p3).resolves.toBe('t3');
    expect(fn3).toHaveBeenCalledTimes(1);
    expect(fn2).not.toHaveBeenCalled();
  });

  it('persists unfinished tasks with remoteTaskId across failed/ready_to_extract phases and restores them', () => {
    const storageMap = new Map<string, string>();
    const prevSessionStorage = (globalThis as any).sessionStorage;
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    };

    try {
      taskQueue.createBaseTask({
        id: 'task-persist-1',
        name: '保存失败测试',
        phase: 'failed',
        step: 3,
        remoteTaskId: 'gen-vid-test-123',
      });

      const savedRaw = storageMap.get('spinatelier_active_video_tasks_v2');
      expect(savedRaw).toBeTruthy();
      const parsed = JSON.parse(savedRaw!);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].remoteTaskId).toBe('gen-vid-test-123');

      taskQueue.updateTaskFields('task-persist-1', { phase: 'ready_to_extract' });
      const savedReady = JSON.parse(storageMap.get('spinatelier_active_video_tasks_v2')!);
      expect(savedReady).toHaveLength(1);
      expect(savedReady[0].remoteTaskId).toBe('gen-vid-test-123');

      // Re-seed storage after removing task and verify restoreFromSession recovers it
      const backup = savedReady;
      taskQueue.cancelAndRemoveTask('task-persist-1');
      storageMap.set('spinatelier_active_video_tasks_v2', JSON.stringify(backup));
      (taskQueue as any).restored = false;
      taskQueue.restoreFromSession();
      const restored = taskQueue.getTask('task-persist-1');
      expect(restored?.remoteTaskId).toBe('gen-vid-test-123');
      expect(restored?.phase).toBe('failed');
      expect(restored?.autoFinish).toBe(true);
    } finally {
      (globalThis as any).sessionStorage = prevSessionStorage;
    }
  });

  it('deletes a queued snapshot when a task is cancelled before the next flush', async () => {
    taskQueue.createBaseTask({ id: 'task-cancel-persist', name: '取消持久化' });
    await taskQueue.flushPersistence();
    mockDeleteTaskSnapshot.mockClear();

    taskQueue.cancelAndRemoveTask('task-cancel-persist');
    await taskQueue.flushPersistence();

    expect(mockDeleteTaskSnapshot).toHaveBeenCalledWith('task-cancel-persist');
  });

  it('restores persisted portrait Blobs with fresh object URLs and no duplicate API call', async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:restored-${++urlSeq}`);
    URL.revokeObjectURL = vi.fn();

    try {
      const portraitBlob = new Blob(['portrait'], { type: 'image/png' });
      const uploadedBlob = new Blob(['upload'], { type: 'image/jpeg' });
      taskQueue.createBaseTask({
        id: 'task-restore-ready',
        name: '已恢复正面图',
        phase: 'portrait_ready',
        portraitBlob,
        portraitUrl: 'blob:expired',
        uploadedBlob,
        uploadedUrl: 'blob:also-expired',
      });
      await taskQueue.flushPersistence();
      const stored = mockSaveTaskSnapshot.mock.calls.find(
        ([task]) => task.id === 'task-restore-ready'
      )?.[0];
      expect(stored).toBeTruthy();
      expect(stored.portraitUrl).toBeUndefined();
      expect(stored.uploadedUrl).toBeUndefined();
      expect(stored.portraitBlob).toBe(portraitBlob);

      taskQueue.cancelAndRemoveTask('task-restore-ready');
      mockLoadTaskSnapshots.mockResolvedValue([stored]);
      await taskQueue.restoreFromStorage(restoreCfg);

      const restored = taskQueue.getTask('task-restore-ready');
      expect(restored?.phase).toBe('portrait_ready');
      expect(restored?.portraitBlob).toBe(portraitBlob);
      expect(restored?.uploadedBlob).toBe(uploadedBlob);
      expect(restored?.portraitUrl).toMatch(/^blob:restored-/);
      expect(restored?.uploadedUrl).toMatch(/^blob:restored-/);
      expect(mockGeneratePortrait).not.toHaveBeenCalled();
      expect(mockEditPortrait).not.toHaveBeenCalled();
      expect(mockPollTurntableVideo).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it('automatically resumes a restored remote video job by id', async () => {
    taskQueue.createBaseTask({
      id: 'task-restore-video',
      name: '续跑视频',
      phase: 'generating_video',
      step: 2,
      remoteTaskId: 'remote-job-789',
      activeOperation: 'video_poll',
      autoFinish: true,
      startedAt: Date.now() - 60_000,
    });
    await taskQueue.flushPersistence();
    const stored = mockSaveTaskSnapshot.mock.calls.find(
      ([task]) => task.id === 'task-restore-video'
    )?.[0];
    taskQueue.cancelAndRemoveTask('task-restore-video');
    mockLoadTaskSnapshots.mockResolvedValue([stored]);
    mockPollTurntableVideo.mockReturnValue(new Promise(() => {}));

    await taskQueue.restoreFromStorage(restoreCfg);

    expect(mockPollTurntableVideo).toHaveBeenCalledTimes(1);
    expect(mockPollTurntableVideo.mock.calls[0][1]).toBe('remote-job-789');
    expect(mockSubmitTurntableVideo).not.toHaveBeenCalled();
    expect(taskQueue.getTask('task-restore-video')?.phase).toBe('generating_video');
  });

  it('restores cloud image inputs for manual retry without charging a duplicate generation', async () => {
    const uploadedBlob = new Blob(['source-photo'], { type: 'image/png' });
    taskQueue.createBaseTask({
      id: 'task-restore-ai-image',
      name: '恢复云端预处理',
      entryTab: 'photo',
      sourceType: 'photo-to-3d',
      phase: 'generating_portrait',
      activeOperation: 'ai_cutout',
      uploadedBlob,
    });
    await taskQueue.flushPersistence();
    const stored = mockSaveTaskSnapshot.mock.calls.find(
      ([task]) => task.id === 'task-restore-ai-image'
    )?.[0];
    taskQueue.cancelAndRemoveTask('task-restore-ai-image');
    mockLoadTaskSnapshots.mockResolvedValue([stored]);

    await taskQueue.restoreFromStorage(restoreCfg);

    const restored = taskQueue.getTask('task-restore-ai-image');
    expect(restored?.phase).toBe('failed');
    expect(restored?.uploadedBlob).toBe(uploadedBlob);
    expect(restored?.error).toContain('没有可续查的 job id');
    expect(mockEditPortrait).not.toHaveBeenCalled();
    expect(mockGeneratePortrait).not.toHaveBeenCalled();
  });

  it('does not blindly resubmit a video when no remote job id was saved', async () => {
    const portraitBlob = new Blob(['portrait'], { type: 'image/png' });
    taskQueue.createBaseTask({
      id: 'task-restore-unknown-submit',
      name: '提交状态未知',
      phase: 'generating_video',
      activeOperation: 'video_generate',
      portraitBlob,
      step: 2,
    });
    await taskQueue.flushPersistence();
    const stored = mockSaveTaskSnapshot.mock.calls.find(
      ([task]) => task.id === 'task-restore-unknown-submit'
    )?.[0];
    taskQueue.cancelAndRemoveTask('task-restore-unknown-submit');
    mockLoadTaskSnapshots.mockResolvedValue([stored]);

    await taskQueue.restoreFromStorage(restoreCfg);

    expect(taskQueue.getTask('task-restore-unknown-submit')?.phase).toBe('failed');
    expect(taskQueue.getTask('task-restore-unknown-submit')?.error).toContain('避免重复计费');
    expect(mockSubmitTurntableVideo).not.toHaveBeenCalled();
    expect(mockPollTurntableVideo).not.toHaveBeenCalled();
  });

  it('retryAnalysis transitions a failed task with videoBlob back to analyzing_video', () => {
    const spy = vi
      .spyOn(taskQueue as any, 'runAnalysisForTask')
      .mockImplementation(() => Promise.resolve());
    try {
      const videoBlob = new Blob([new Uint8Array(2048)], { type: 'video/mp4' });
      taskQueue.createBaseTask({
        id: 't-retry-analysis',
        name: '重试分析测试',
        step: 3,
        phase: 'failed',
        videoBlob,
        videoName: 'retry_360.mp4',
      });

      taskQueue.retryAnalysis('t-retry-analysis');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        't-retry-analysis',
        videoBlob,
        'retry_360.mp4',
        expect.any(AbortSignal)
      );

      // Should no-op when task has no videoBlob
      taskQueue.retryAnalysis('non-existent-task');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('autoFinish task chains analysis directly into extract and save without stopping at ready_to_extract', async () => {
    const fakeFrame = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' });
    const savedAsset: CharacterAsset = {
      id: 'asset-auto-1',
      name: '自动完成角色',
      style: 'realistic',
      sourceType: 'text-to-3d',
      frontImageUrl: 'blob:front',
      frames: ['blob:f0'],
      frameCount: 120,
      width: 540,
      height: 960,
      loopStart: 0,
      loopEnd: 59,
      createdAt: 1,
      updatedAt: 1,
    };

    mockAnalyzeVideoMotion.mockResolvedValueOnce({
      stats: mockMotionStats,
      previewSnapshots: [{ frameIdx: 0, dataUrl: 'data:image/png;base64,AA==' }],
    });
    mockExtractResampledFrames.mockResolvedValueOnce({
      frames: [fakeFrame],
      width: 540,
      height: 960,
      preMatted: true,
    });
    mockSaveAssetToVault.mockResolvedValueOnce(savedAsset);

    const phases: string[] = [];
    const unsub = taskQueue.subscribe(() => {
      const t = taskQueue.getTask('t-auto-finish');
      if (t) phases.push(t.phase);
    });
    const onAssetSaved = vi.fn();
    taskQueue.setCallbacks({ onAssetSaved });

    const videoBlob = new Blob([new Uint8Array(1024)], { type: 'video/mp4' });
    taskQueue.createBaseTask({
      id: 't-auto-finish',
      name: '自动完成角色',
      step: 2,
      phase: 'generating_video',
      autoFinish: true,
    });

    const ctrl = new AbortController();
    await (taskQueue as any).runAnalysisForTask(
      't-auto-finish',
      videoBlob,
      'auto_360.mp4',
      ctrl.signal
    );

    unsub();
    expect(phases).not.toContain('ready_to_extract');
    expect(mockExtractResampledFrames).toHaveBeenCalledTimes(1);
    expect(mockSaveAssetToVault).toHaveBeenCalledTimes(1);
    expect(onAssetSaved).toHaveBeenCalledWith(savedAsset, 't-auto-finish');
    expect(mockSaveAssetToVault.mock.calls[0][0].id).toBe('asset-t-auto-finish');
    expect(taskQueue.getTask('t-auto-finish')).toBeUndefined();
  });

  it('imported video task (autoFinish: false) stops at step 3 ready_to_extract for manual review', async () => {
    mockAnalyzeVideoMotion.mockResolvedValueOnce({
      stats: mockMotionStats,
      previewSnapshots: [{ frameIdx: 0, dataUrl: 'data:image/png;base64,AA==' }],
    });

    const onNotify = vi.fn();
    taskQueue.setCallbacks({ onNotify });

    const videoBlob = new Blob([new Uint8Array(1024)], { type: 'video/mp4' });
    const created = taskQueue.startVideoImportTask(videoBlob, 'manual_360.mp4', {
      name: '手动导入角色',
    });

    await vi.waitFor(() => {
      expect(taskQueue.getTask(created.id)?.phase).toBe('ready_to_extract');
    });

    const task = taskQueue.getTask(created.id)!;
    expect(task.autoFinish).toBe(false);
    expect(task.step).toBe(3);
    expect(task.motionStats).toEqual(mockMotionStats);
    expect(task.loopInfo).toBeTruthy();
    expect(mockExtractResampledFrames).not.toHaveBeenCalled();
    expect(mockSaveAssetToVault).not.toHaveBeenCalled();
    expect(onNotify).toHaveBeenCalledTimes(1);
  });

  it('autoFinish extraction failure sets failed statusText to 抽帧入库失败 instead of 视频分析失败', async () => {
    mockAnalyzeVideoMotion.mockResolvedValueOnce({
      stats: mockMotionStats,
      previewSnapshots: [{ frameIdx: 0, dataUrl: 'data:image/png;base64,AA==' }],
    });
    mockExtractResampledFrames.mockRejectedValueOnce(new Error('decode boom'));

    const videoBlob = new Blob([new Uint8Array(1024)], { type: 'video/mp4' });
    taskQueue.createBaseTask({
      id: 't-auto-fail',
      name: '抽帧失败角色',
      step: 2,
      phase: 'generating_video',
      autoFinish: true,
    });

    await (taskQueue as any).runAnalysisForTask(
      't-auto-fail',
      videoBlob,
      'fail_360.mp4',
      new AbortController().signal
    );

    const task = taskQueue.getTask('t-auto-fail')!;
    expect(task.phase).toBe('failed');
    expect(task.statusText).toBe('抽帧入库失败');
    expect(task.error).toBe('decode boom');
  });

  it('startVideoGeneration uses task-level videoModel and videoResolution overrides over cfg defaults', async () => {
    const fakeMp4 = new Blob([new Uint8Array(2048)], { type: 'video/mp4' });
    mockSubmitTurntableVideo.mockResolvedValueOnce({
      taskId: 'vid-override-1',
    });
    mockPollTurntableVideo.mockResolvedValueOnce(fakeMp4);
    mockAnalyzeVideoMotion.mockResolvedValueOnce({
      stats: mockMotionStats,
      previewSnapshots: [{ frameIdx: 0, dataUrl: 'data:image/png;base64,AA==' }],
    });
    mockExtractResampledFrames.mockResolvedValueOnce({
      frames: [new Blob([new Uint8Array([1, 2])], { type: 'image/webp' })],
      width: 540,
      height: 960,
      preMatted: true,
    });
    mockSaveAssetToVault.mockResolvedValueOnce({
      id: 'asset-override-1',
      name: '模型覆盖测试',
      style: 'realistic',
      sourceType: 'text-to-3d',
      frontImageUrl: 'blob:front',
      frames: ['blob:f0'],
      frameCount: 120,
      width: 540,
      height: 960,
      loopStart: 0,
      loopEnd: 59,
      createdAt: 1,
      updatedAt: 1,
    });

    const portraitBlob = new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' });
    taskQueue.createBaseTask({
      id: 't-model-override',
      name: '模型覆盖测试',
      step: 2,
      phase: 'portrait_ready',
      portraitBlob,
      videoModel: 'vidu/vidu-q4',
      videoResolution: '1080p',
      videoSeconds: 5,
    });

    const cfg: RelayConfig = {
      baseUrl: 'https://vibeshell.ai/v1',
      apiKey: 'sk-test',
      rememberKey: true,
      imageModel: 'openai/gpt-image-2.6-sunburst',
      imageEditModel: 'openai/gpt-image-2.6-sunburst',
      imageApiMode: 'auto',
      videoModel: 'muse/muse-video-2.0',
      videoResolution: '720p',
      videoAdapterPreset: 'json-first-last',
      videoSubmitPath: '/v1/videos',
      videoStatusPath: '/v1/videos/{id}',
      videoContentPath: '/v1/videos/{id}/content',
      videoRequestFormat: 'json',
      firstFrameField: 'first_frame_image',
      lastFrameField: 'last_frame_image',
      corsProxyUrl: '',
    };

    taskQueue.startVideoGeneration('t-model-override', cfg);

    await vi.waitFor(() => {
      expect(mockSubmitTurntableVideo).toHaveBeenCalledTimes(1);
    });

    expect(mockSubmitTurntableVideo.mock.calls[0][0].videoModel).toBe('vidu/vidu-q4');
    expect(mockSubmitTurntableVideo.mock.calls[0][1].resolution).toBe('1080p');
    expect(mockSubmitTurntableVideo.mock.calls[0][1].seconds).toBe(5);
    await vi.waitFor(() => {
      expect(mockPollTurntableVideo).toHaveBeenCalledTimes(1);
    });
    expect(mockPollTurntableVideo.mock.calls[0][0].videoModel).toBe('vidu/vidu-q4');
  });
});
