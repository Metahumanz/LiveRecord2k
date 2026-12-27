import type { AppSettings, AppState, LogEntry, RecorderApi, RoomState, SceneGraph, SceneTracksResult } from './types';

const listeners = new Set<(state: AppState) => void>();
const disconnectListeners = new Set<() => void>();
let eventSource: EventSource | null = null;
let latestState: AppState | null = null;
let eventSourceRetryCount = 0;

export class RecorderApiError extends Error {
  readonly code?: string;
  readonly status: number;

  constructor(message: string, options: { code?: string; status: number }) {
    super(message);
    this.name = 'RecorderApiError';
    this.code = options.code;
    this.status = options.status;
  }
}

export const recorder: RecorderApi = {
  async getInitialState() {
    const previous = latestState;
    const state = await api<AppState>('/api/state', undefined, { updateStateCache: false });
    // A full SSE state can arrive before the initial GET. Keep its newer
    // cache as the base for subsequent room/log/media incremental events.
    if (latestState && (latestState !== previous || isStaleSnapshot(state, previous?.serverInstanceId))) return latestState;
    latestState = state;
    return state;
  },
  startQrLogin: () => api<AppState>('/api/auth/qr/start', {}),
  cancelQrLogin: () => api<AppState>('/api/auth/qr/cancel', {}),
  async chooseOutputDir(currentPath = '') {
    const current = currentPath.trim() || latestState?.settings.outputDir || '';
    const result = await api<{ path?: string; cancelled?: boolean; message?: string }>(
      '/api/settings/choose-output-dir',
      { currentPath: current },
      { timeoutMs: 0 }
    );
    if (result.message && !result.cancelled) {
      throw new Error(result.message);
    }
    return result.path?.trim() || undefined;
  },
  selectPath: (request) => api('/api/shell/select-path', request, { timeoutMs: 0 }),
  getDiskSpace: (path) => api('/api/system/disk-space', { path }),
  saveSettings: (settings) => api<AppState>('/api/settings/save', { settings }, { timeoutMs: 120000 }),
  addRoom: (roomId) => api<AppState>('/api/rooms/add', { roomId }, { timeoutMs: 75000 }),
  removeRoom: (roomId, options) =>
    api<AppState>('/api/rooms/remove', { roomId, ...options }, { timeoutMs: options?.force ? 0 : undefined }),
  refreshRoom: (roomId, options) => api<AppState>('/api/rooms/refresh', { roomId, ...options }, { timeoutMs: 75000 }),
  setMonitoring: (roomId, enabled) => api<AppState>('/api/rooms/monitor', { roomId, enabled }),
  setAutoRecord: (roomId, enabled) => api<AppState>('/api/rooms/auto-record', { roomId, enabled }),
  startRecording: (roomId) => api<AppState>('/api/rooms/record/start', { roomId }, { timeoutMs: 120000 }),
  stopRecording: (roomId) => api<AppState>('/api/rooms/record/stop', { roomId }),
  cancelMerge: (roomId, jobId) => api<AppState>('/api/rooms/merge/cancel', { roomId, jobId }),
  retryMerge: (roomId) => api<AppState>('/api/rooms/merge/retry', { roomId }),
  mergeRecordings: (cleanPaths, deleteSources = false, resolutionMode = 'groups') => api<AppState>('/api/recordings/merge', { cleanPaths, deleteSources, resolutionMode }),
  planRecordingMerge: cleanPaths => api('/api/recordings/merge/plan', { cleanPaths }, { timeoutMs: 0 }),
  startPreview: (roomId, options) => api('/api/rooms/preview/start', { roomId, ...options }, { timeoutMs: 120000 }),
  startExportPreview: (request) => api('/api/export/preview/start', request, { timeoutMs: 0 }),
  cancelExportPreview: (jobId) => api<AppState>('/api/export/preview/cancel', { jobId }),
  burnDanmaku: (roomId, options) => api<AppState>('/api/rooms/burn', { roomId, options }, { timeoutMs: 180000 }),
  cancelBurnDanmaku: (roomId, jobId) => api<AppState>('/api/rooms/burn/cancel', { roomId, jobId }),
  prepareDanmaku: (roomId, options) => api<AppState>('/api/rooms/subtitles', { roomId, options }, { timeoutMs: 180000 }),
  prepareSubtitleAssets: (request) => api('/api/export/subtitles', request, { timeoutMs: 180000 }),
  prepareSceneTracks: (request) => api<SceneTracksResult>('/api/export/scene-tracks', request, { timeoutMs: 180000 }),
  getSceneGraph: (request) => {
    const params = new URLSearchParams({ cleanPath: request.cleanPath });
    if (request.stylePreset) params.set('stylePreset', request.stylePreset);
    if (request.overlayMode) params.set('overlayMode', request.overlayMode);
    if (request.danmakuArea) params.set('danmakuArea', request.danmakuArea);
    if (request.styleLayout && Object.keys(request.styleLayout).length) {
      params.set('styleLayout', JSON.stringify(request.styleLayout));
    }
    return api<SceneGraph>('/api/scene?' + params.toString(), undefined, { timeoutMs: 60000 });
  },
  exportClip: (request) => api('/api/export/clip', request),
  listSceneMuxRecoveries: () => api('/api/export/mux-recoveries'),
  listExportedClips: () => api('/api/export/results'),
  retrySceneMux: (id) => api('/api/export/mux-recover', { id }),
  cancelExport: (jobId?: string) => api<AppState>('/api/export/cancel', { jobId }),
  scanRecordings: () => api<AppState>('/api/recordings/scan', {}, { timeoutMs: 180000 }),
  scanMergedResiduals: () => api('/api/recordings/cleanup-merged', {}, { timeoutMs: 180000 }),
  applyMergedResidualCleanup: (scanId) =>
    api<AppState>('/api/recordings/cleanup-merged', { confirm: true, scanId }, { timeoutMs: 180000 }),
  clearLogs: () => api<AppState>('/api/logs/clear', {}),
  openOutputDir: () => api<AppState>('/api/shell/open-output', {}),
  openPathDir: (path, options) => api<AppState>('/api/shell/open-path-dir', { path, ...options }),
  openConfigDir: () => api<AppState>('/api/shell/open-config', {}),
  checkUpdate: () => api<AppState>('/api/update/check', {}, { timeoutMs: 52000 }),
  downloadUpdate: () => api<AppState>('/api/update/download', {}, { timeoutMs: 0 }),
  applyUpdate: () => api<AppState>('/api/update/apply', {}, { timeoutMs: 0 }),
  queueUpdate: () => api<AppState>('/api/update/queue', {}, { timeoutMs: 0 }),
  setStartup: (enabled) => api<AppState>('/api/system/startup', { enabled }),
  runHardwareAccelerationSelfTest: () => api<AppState>('/api/system/hardware-self-test', {}, { timeoutMs: 30000 }),
  testNotification: () => api<AppState>('/api/system/test-notification', {}),
  testWebhook: () => api<AppState>('/api/system/test-webhook', {}, { timeoutMs: 45000 }),
  shutdown: () => api('/api/system/shutdown', {}),
  onStateChanged(callback, onDisconnect) {
    listeners.add(callback);
    if (onDisconnect) disconnectListeners.add(onDisconnect);
    ensureEventSource();
    return () => {
      listeners.delete(callback);
      if (onDisconnect) disconnectListeners.delete(onDisconnect);
      if (listeners.size === 0 && eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };
  }
};

async function api<T = unknown>(url: string, body?: unknown, options: { timeoutMs?: number; updateStateCache?: boolean } = {}): Promise<T> {
  const requestedInstance = latestState?.serverInstanceId;
  const timeoutMs = options.timeoutMs === undefined ? 30000 : Math.max(0, options.timeoutMs);
  const controller = timeoutMs ? new AbortController() : null;
  const timer = timeoutMs
    ? window.setTimeout(() => controller?.abort(), timeoutMs)
    : 0;
  let response: Response;
  let payload;
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller?.signal
    });
    try {
      payload = await response.json();
    } catch (error) {
      if (controller?.signal.aborted) throw error;
      if (response.ok) {
        throw new RecorderApiError('服务返回的数据不完整，请刷新后重试。', {
          status: response.status, code: 'INVALID_RESPONSE'
        });
      }
    }
  } catch (error) {
    if (controller?.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new Error('请求超时，请稍后重试。');
    }
    throw error;
  } finally {
    if (timer) {
      window.clearTimeout(timer);
    }
  }
  if (!response.ok) {
    if (response.status === 401 && payload?.code === 'ACCESS_AUTH_REQUIRED') window.location.reload();
    throw new RecorderApiError(payload?.message || payload?.error || `请求失败：HTTP ${response.status}`, {
      code: typeof payload?.code === 'string' ? payload.code : undefined,
      status: response.status
    });
  }
  if (payload == null || (url === '/api/state' && !isAppState(payload))) {
    throw new RecorderApiError('服务返回的状态无效，请刷新后重试。', { status: response.status, code: 'INVALID_RESPONSE' });
  }
  if (isAppState(payload) && options.updateStateCache !== false) {
    // An action can finish sending a large response after a more recent SSE
    // delta has already been applied. Keep the action's one-off notice only.
    if (latestState && isStaleSnapshot(payload, requestedInstance)) {
      return { ...latestState, operationNotice: payload.operationNotice } as T;
    }
    latestState = { ...payload, operationNotice: undefined };
  }
  return payload as T;
}

function isOlderRevision(revision: number | undefined) {
  return revision !== undefined && latestState?.stateRevision !== undefined && revision < latestState.stateRevision;
}

function isStaleSnapshot(snapshot: AppState, requestedInstance?: string) {
  const current = latestState?.serverInstanceId;
  // A new server restarts its revision counter. Accept that new instance,
  // but never let a pending response switch the client back to the old one.
  if (current && snapshot.serverInstanceId && current !== snapshot.serverInstanceId) {
    return current !== requestedInstance;
  }
  return isOlderRevision(snapshot.stateRevision);
}

function publishState(state: AppState, event?: MessageEvent<string>) {
  const revision = event?.lastEventId ? Number(event.lastEventId) : undefined;
  if (isOlderRevision(revision)) return;
  if (revision !== undefined && Number.isSafeInteger(revision)) state.stateRevision = revision;
  eventSourceRetryCount = 0;
  latestState = state;
  for (const listener of listeners) listener(state);
}

function parseSsePayload<T>(event: MessageEvent<string>): T | null {
  try {
    return JSON.parse(event.data) as T;
  } catch {
    return null;
  }
}

function mergeRoomEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<(RoomState & { deleted?: boolean })>(event);
  if (!payload?.id || !latestState) return;
  const roomId = String(payload.id);
  const existingIndex = latestState.rooms.findIndex((room) => room.id === roomId);
  const rooms = payload.deleted
    ? latestState.rooms.filter((room) => room.id !== roomId)
    : existingIndex >= 0
      ? latestState.rooms.map((room, index) => (index === existingIndex ? payload : room))
      : [...latestState.rooms, payload];
  publishState({ ...latestState, rooms }, event);
}

function mergeRecordingEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<{ recordings?: AppState['recordings'] }>(event);
  if (!latestState || !Array.isArray(payload?.recordings)) return;
  publishState({ ...latestState, recordings: payload.recordings }, event);
}

function mergeMediaJobEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<Partial<AppState>>(event);
  if (!latestState || !payload) return;
  publishState({ ...latestState, ...payload }, event);
}

function mergeLogEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<{ clear?: boolean; entries?: LogEntry[]; replace?: LogEntry[] }>(event);
  if (!latestState || !payload) return;
  let logs: LogEntry[];
  if (payload.clear) {
    logs = [];
  } else if (Array.isArray(payload.replace)) {
    logs = payload.replace;
  } else if (Array.isArray(payload.entries)) {
    const incomingIds = new Set(payload.entries.map((entry) => entry.id));
    logs = [...latestState.logs.filter((entry) => !incomingIds.has(entry.id)), ...payload.entries].slice(-400);
  } else {
    return;
  }
  publishState({ ...latestState, logs }, event);
}

function mergeSettingsEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<Partial<AppState>>(event);
  if (!latestState || !payload?.settings) return;
  publishState({ ...latestState, ...payload }, event);
}

function mergeDiskSpaceEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<Pick<AppState, 'outputDiskSpace'>>(event);
  if (!latestState || !payload || !('outputDiskSpace' in payload)) return;
  publishState({ ...latestState, outputDiskSpace: payload.outputDiskSpace }, event);
}

function mergeSystemEvent(event: MessageEvent<string>) {
  const payload = parseSsePayload<Partial<AppState>>(event);
  if (!latestState || !payload) return;
  publishState({ ...latestState, ...payload }, event);
}

function mergeFullStateEvent(event: MessageEvent<string>) {
  const state = parseSsePayload<AppState>(event);
  if (state && isAppState(state)) {
    if (state.serverInstanceId && state.serverInstanceId === latestState?.serverInstanceId &&
        isOlderRevision(state.stateRevision)) return;
    publishState(state);
  }
}

function ensureEventSource() {
  if (eventSource) {
    return;
  }
  const source = new EventSource('/api/events');
  eventSource = source;
  const active = (receive: (event: MessageEvent<string>) => void) => (event: MessageEvent<string>) => {
    if (source === eventSource) receive(event);
  };
  // Keep the default handler for older servers that still emit unnamed state
  // messages during a rolling desktop/server upgrade.
  source.onmessage = active(mergeFullStateEvent);
  source.addEventListener('state', active(mergeFullStateEvent));
  source.addEventListener('room', active(mergeRoomEvent));
  source.addEventListener('recording', active(mergeRecordingEvent));
  source.addEventListener('mediaJob', active(mergeMediaJobEvent));
  source.addEventListener('log', active(mergeLogEvent));
  source.addEventListener('settings', active(mergeSettingsEvent));
  source.addEventListener('diskSpace', active(mergeDiskSpaceEvent));
  source.addEventListener('system', active(mergeSystemEvent));
  source.addEventListener('auth-invalidated', () => {
    if (eventSource !== source) return;
    source.close();
    eventSource = null;
    // The server has invalidated the access cookie. Reload through the normal
    // page route so the remote login screen is rendered instead of retrying a
    // now-unauthorized EventSource forever.
    window.location.reload();
  });
  source.onerror = () => {
    if (eventSource !== source) return;
    const refused = source.readyState === EventSource.CLOSED;
    source.close();
    eventSource = null;
    eventSourceRetryCount += 1;
    for (const listener of disconnectListeners) listener();
    window.setTimeout(async () => {
      if (!listeners.size || eventSource) return;
      // EventSource does not expose the HTTP status. On an expired session
      // the server can reject the stream before any SSE event is delivered.
      if (refused || eventSourceRetryCount > 1) {
        try {
          const response = await fetch('/api/state', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) });
          if (response.status === 401 && listeners.size > 0 && !eventSource) {
            window.location.reload();
            return;
          }
        } catch { /* Retry a temporarily unavailable service. */ }
      }
      if (listeners.size > 0) ensureEventSource();
    }, Math.min(15000, 1000 * 2 ** Math.min(eventSourceRetryCount - 1, 4)));
  };
}

function isAppState(value: unknown): value is AppState {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'settings' in value &&
      'rooms' in value &&
      'logs' in value
  );
}

export type { AppSettings, AppState };
