export type RoomState = {
  id: string;
  realRoomId?: number;
  shortId?: number;
  title?: string;
  anchor?: string;
  cover?: string;
  keyframe?: string;
  liveStatus?: number;
  monitoring: boolean;
  autoRecord: boolean;
  recording: boolean;
  burning: boolean;
  lastCheckedAt?: number;
  lastError?: string;
  qualityWarning?: string;
  stream?: StreamChoice;
  currentRecording?: RecordingState;
  burnProgress?: FfmpegJobProgress;
  mergeProgress?: FfmpegJobProgress;
};

export type StreamChoice = {
  url: string;
  codec: string;
  qn: number;
  requestedQn?: number;
  acceptQn?: number[];
  protocol: string;
  format: string;
  host: string;
};

export type ResolutionMergePlan = {
  sourceCount: number;
  groups: Array<{ index: number; label: string; width: number; height: number; sourcePaths: string[];
    sourceCount: number; action: 'merge' | 'keep'; reason: string }>;
};

export type RecordingState = {
  id?: string;
  roomId?: string;
  roomTitle?: string;
  anchor?: string;
  liveSessionId?: string;
  startedAt: number;
  cleanPath: string;
  capturePath?: string;
  danmakuPath: string;
  avatarManifestPath?: string;
  sceneCachePath?: string;
  scenePath?: string;
  sceneStatus?: 'capturing' | 'ready' | 'degraded' | '';
  cssPath?: string;
  assPath?: string;
  burnedPath?: string;
  containerStage?: 'capturing' | 'finalizing' | 'ready' | 'failed';
  validReason?: string;
  mergeGroup?: string;
  mergeSequence?: number;
  mergeOutputPath?: string;
  mergedFrom?: string[];
  resolutionMerge?: { retained: boolean; directory: string; reason?: string; label?: string } | null;
  durationSec?: number;
  fileSize?: number;
  valid?: boolean;
  eventCount: number;
  sceneEventCount?: number;
  rawDanmakuCount?: number;
  capturedDanmakuCount?: number;
  ignoredDanmakuCount?: number;
  danmakuCommandCounts?: Record<string, number>;
  danmakuStatus?: 'connecting' | 'connected' | 'disconnected' | 'error';
  danmakuMessage?: string;
  danmakuPopularity?: number;
  videoInfo?: {
    codec?: string;
    width: number;
    height: number;
    fps?: number;
  } | null;
  timingInfo?: {
    containerDurationSec?: number;
    videoDurationSec: number;
    audioDurationSec: number;
    avDeltaSec: number;
    measuredAvDeltaSec?: number;
    videoReorderAllowanceSec?: number;
    containerDeltaSec?: number;
    timingSafeForCopy?: boolean;
    error?: string;
    sourceSegments?: Array<{
      index: number;
      videoDurationSec: number;
      audioDurationSec: number;
      avDeltaSec: number;
      timingSafeForCopy?: boolean;
      error?: string;
    }>;
  } | null;
};

export type DanmakuArea = 'quarter' | 'half' | 'three-quarter' | 'no-overlap' | 'unlimited';

export type DanmakuStylePreset = 'current' | 'h5-card' | 'bubble' | 'minimal';

// Scene Graph is the canonical representation for every existing visual preset.
// `current` is the original rolling-danmaku presentation and must remain
// selectable alongside the three newer sidebar presentations.
export type SceneStylePreset = DanmakuStylePreset;

export type BurnAvatarMode = 'off' | 'limited' | 'high';

export type DanmakuStyleLayout = {
  panelLeft?: number;
  superChatBottom?: number;
  superChatWidth?: number;
  boxFontSize?: number;
  danmakuTop?: number;
  /** Absolute top/bottom bounds of the danmaku display region on the 1920x1080 reference canvas. */
  danmakuAreaTop?: number;
  danmakuAreaBottom?: number;
  danmakuFontSize?: number;
  danmakuLineHeight?: number;
  /** The time, in seconds, a normal rolling danmaku crosses the canvas. */
  danmakuDuration?: number;
};

export type AppSettings = {
  outputDir: string;
  cookie: string;
  pollIntervalSec: number;
  targetQn: number;
  preferHevc: boolean;
  roomImageMode: 'cover' | 'keyframe';
  outputContainer: 'mp4' | 'mkv';
  segmentMinutes: number;
  autoBurnDanmaku: boolean;
  deleteSourceAfterBurn: boolean;
  sceneGraphCaptureMode: 'cache-only' | 'cache-and-export';
  sceneGraphDefaultStyle: SceneStylePreset;
  burnOverlayMode: 'danmaku' | 'danmaku-gift';
  burnDanmakuArea: DanmakuArea;
  burnDanmakuStylePreset: DanmakuStylePreset;
  burnDanmakuStyleLayout: DanmakuStyleLayout;
  burnAvatarMode: BurnAvatarMode;
  defaultExportMode: 'clean' | 'burn';
  burnCodec: string;
  burnCrf: number;
  notifyLiveStarted: boolean;
  notifyLiveEnded: boolean;
  notifyRecordingStarted: boolean;
  notifyRecordingEnded: boolean;
  notifyBurnStarted: boolean;
  notifyBurnEnded: boolean;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookBearerToken: string;
  webhookBearerTokenConfigured: boolean;
  webhookBearerTokenClear: boolean;
  webhookAllowPrivateNetwork: boolean;
  openBrowserOnStart: boolean;
  hideOverviewNextStep: boolean;
  autoUpdateEnabled: boolean;
  updateManifestUrl: string;
  serverHost: '127.0.0.1' | '0.0.0.0' | 'localhost' | '::';
  serverPort: number;
  accessUsername: string;
  accessPassword: string;
  accessAuthConfigured: boolean;
  trustedProxies: string[];
};

export type UpdateState = {
  status:
    | 'idle'
    | 'checking'
    | 'available'
    | 'up-to-date'
    | 'blocked'
    | 'queued'
    | 'downloading'
    | 'ready'
    | 'applying'
    | 'error';
  currentVersion: string;
  latestVersion?: string;
  message: string;
  checkedAt?: number;
  downloadReceivedBytes?: number;
  downloadTotalBytes?: number;
  downloadProgress?: number | null;
  updateLogPath?: string;
  statusPath?: string;
  packagePath?: string;
  queued?: boolean;
  activeJobs?: boolean;
  autoApplySupported?: boolean;
  macosManaged?: boolean;
  msixManaged?: boolean;
  manifest?: {
    version: string;
    tagName?: string;
    packageType?: 'installer' | 'portable' | 'msix' | 'deb' | 'tarball' | 'macos-app';
    packageUrl: string;
    sha256?: string;
    installerArgs?: string[] | string;
    releaseUrl?: string;
    notes?: string;
  } | null;
};

export type LoginState = {
  status: 'waiting' | 'scanned' | 'success' | 'expired' | 'error';
  message: string;
  qrImageDataUrl?: string;
  expiresAt?: number;
};

export type ExportedClip = {
  outputPath: string;
  cleanPath: string;
  mode: 'clean' | 'burn';
  startTime: number;
  endTime: number;
  fileSize: number;
  modifiedAt: number;
};

export type ExportResult = {
  ok: boolean;
  mode: 'clean' | 'burn' | 'subtitles';
  queued?: boolean;
  queueId?: string;
  message?: string;
  outputPath?: string;
  cleanPath?: string;
  cssPath?: string;
  assPath?: string;
  eventCount?: number;
};

export type SceneAnimation = {
  type: 'Move' | 'Fade' | 'Scale';
  start: number;
  end: number;
  from: number | { x: number; y: number };
  to: number | { x: number; y: number };
  easing?: string;
};

export type SceneObject = {
  id: string;
  type: 'Text' | 'Image' | 'Avatar' | 'Rect' | 'Card' | 'SuperChat' | 'Gift';
  start: number;
  end: number;
  zIndex: number;
  frame: { x: number; y: number; width: number; height: number };
  animations?: SceneAnimation[];
  props?: Record<string, unknown>;
  style?: Record<string, unknown>;
  render?: boolean;
};

export type SceneGraph = {
  schema: string;
  version: number;
  coordinateSpace: 'pixel';
  canvas: { width: number; height: number };
  timeline: { start: number; end: number };
  style: { preset: SceneStylePreset; overlayMode: string; displayArea: string; fontFamily?: string };
  assets: Array<{ id: string; type: string; uid?: number; url?: string; src?: string; fallbackSrc?: string }>;
  objects: SceneObject[];
  metadata?: Record<string, unknown>;
};

export type SceneTracksResult = {
  ok: boolean;
  cleanPath: string;
  scenePath: string;
  sceneCachePath: string;
  selectedStyle: SceneStylePreset;
  tracks: Array<{ preset: SceneStylePreset; assPath: string; objectCount: number; degradedEffects: string[] }>;
  remuxPath: string;
  eventCount: number;
};

export type PreviewStartResult = {
  previewUrl: string;
  expiresAt: number;
  stream: Omit<StreamChoice, 'url'> & { url: string };
};

export type ExportPreviewResult = {
  ok: boolean;
  id: string;
  jobId?: string;
  previewUrl: string;
  ready: boolean;
  cached: boolean;
  progress?: FfmpegJobProgress;
};

export type PreviewProxyState = {
  id: string;
  sourcePath: string;
  previewUrl: string;
  status: 'queued' | 'running' | 'ready' | 'error' | 'cancelled';
  ready: boolean;
  cached: boolean;
  message?: string;
  updatedAt: number;
};

export type SelectPathRequest = {
  type: 'directory' | 'video' | 'danmaku' | 'css';
  currentPath?: string;
};

export type SelectPathResult = {
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  message?: string;
};

export type FfmpegCodecOption = {
  value: string;
  label: string;
  kind: 'software' | 'hardware';
  vendor?: 'nvidia' | 'intel' | 'amd' | 'apple';
  platform?: 'linux' | 'win32' | 'darwin';
  backend?: 'v4l2m2m' | 'gstreamer';
  reason?: string;
};

export type CapabilityStage = {
  status: 'pending' | 'passed' | 'failed' | 'skipped';
  label: string;
  message: string;
  details?: Record<string, unknown>;
};

export type JetsonBurnSelfTest = {
  codec: string;
  ok: boolean;
  reason: string;
  converter?: string;
  stages: Record<string, CapabilityStage>;
};

export type FfmpegCapabilities = {
  burnCodecs: FfmpegCodecOption[];
  unavailableBurnCodecs: FfmpegCodecOption[];
  hwaccels: string[];
  hardwareDecoders?: Array<{
    value: string;
    label: string;
    codec: 'h264' | 'hevc';
    vendor?: 'nvidia' | 'intel' | 'amd' | 'apple';
  }>;
  videoAdapters: Array<{
    name: string;
    vendor: 'nvidia' | 'intel' | 'amd' | 'unknown';
  }>;
  gstreamerEncoders?: string[];
  jetsonBurnTests?: Record<string, JetsonBurnSelfTest>;
  sceneGpuRenderer?: {
    available: boolean;
    helper?: string;
    backend?: 'cuda-gstreamer' | 'vulkan-gstreamer' | 'gl-gstreamer';
    version?: string;
    capabilities?: string[];
    gstreamerElements?: string[];
    reason?: string;
  } | null;
  desktopCuda?: {
    available: boolean;
    backend?: 'cuda-ffmpeg';
    encoder?: string;
    decoder?: string;
    compositor?: string;
    fullSceneProduction?: boolean;
    conformanceStatus?: 'pending' | 'running' | 'passed' | 'failed' | 'stale';
    conformanceReason?: string;
    conformanceCached?: boolean;
    environmentFingerprint?: string;
    environment?: {
      platform: string;
      arch: string;
      appVersion?: string;
      ffmpegVersion?: string;
      gpu?: Array<{ name: string; driver: string; pciBusId: string }> | null;
      videoAdapters?: Array<{ name: string; vendor: string }>;
    };
    reason?: string;
  };
  probedAt: number;
  probeError?: string;
};

export type AccelerationDiagnostics = {
  version: number;
  generatedAt: number;
  platform: string;
  arch: string;
  appVersion: string;
  checks: Record<string, {
    id: string;
    label: string;
    ok: boolean;
    reason: string;
    details?: Record<string, unknown>;
  }>;
  finalCapability: Record<string, unknown>;
};

export type ExportDiagnosticReport = Record<string, unknown>;

export type AvatarPreparationDiagnostics = {
  requested: number;
  prepared: number;
  fallback: number;
  noAvatarSource: number;
  downloadFailed: number;
  decodeFailed: number;
  cropFailed: number;
  firstError?: {
    stage: string;
    message: string;
    stderr: string;
  };
};

export type FfmpegJobProgress = {
  resolutionMode?: 'single' | 'groups';
  batchIndex?: number;
  batchCount?: number;
  batchLabel?: string;
  batchDirectory?: string;
  mergeGroup?: string;
  manual?: boolean;
  sourcePaths?: string[];
  deleteSources?: boolean;
  sourceCount?: number;
  segmentIndex?: number;
  mergeMode?: 'copy' | 'normalize';
  mergeReason?: string;
  id: string;
  kind: 'burn' | 'export' | 'merge' | 'preview' | 'repair';
  cleanupStarted?: boolean;
  status: 'queued' | 'running' | 'retrying' | 'completed' | 'error' | 'cancelled';
  label: string;
  outputPath?: string;
  roomId?: string;
  codec?: string;
  codecKind?: 'software' | 'hardware';
  decoder?: string;
  decoderKind?: 'software' | 'hardware';
  decoderLabel?: string;
  sourceFps?: number;
  encoderBackend?: string;
  avatarCompositeBackend?: string;
  activePipeline?: {
    decoder: string;
    sceneRenderer: string;
    encoder: string;
  };
  stageFps?: {
    decode?: number;
    scene?: number;
    encode?: number;
    total?: number;
    pipelineFps?: number;
  };
  avatarDiagnostics?: AvatarPreparationDiagnostics;
  fallbackReason?: string;
  startedAt: number;
  workStartedAt?: number;
  updatedAt: number;
  phase?: 'prepare' | 'render' | 'mux' | 'verify';
  phaseStartedAt?: number;
  phaseCurrentTimeSec?: number | null;
  phaseDurationSec?: number | null;
  phasePercent?: number | null;
  phaseEstimatedRemainingSec?: number | null;
  etaState?: 'estimating' | 'ready' | 'unavailable';
  currentTimeSec?: number;
  durationSec?: number;
  estimatedRemainingSec?: number | null;
  renderFps?: number | null;
  realtimeFactor?: number | null;
  stageLabel?: string;
  stageStartedAt?: number;
  stageProgress?: { completed: number; total: number; unit: 'bytes' | 'items' | 'files'; eventCount?: number } | null;
  percent?: number | null;
  message?: string;
};

export type HardwareSelfTest = {
  status: 'idle' | 'running' | 'completed' | 'degraded' | 'failed' | 'unavailable';
  message: string;
  startedAt: number;
  completedAt: number;
  codec: string;
  encoderBackend: string;
  decoderBackend: string;
  avatarCompositeBackend: string;
  fallbackReason: string;
  stages?: Record<string, CapabilityStage>;
};

export type ExportQueueItem = {
  id: string;
  label: string;
  mode: 'clean' | 'burn';
  recoveryId?: string;
  cleanPath: string;
  outputPath?: string;
  startTime: string;
  endTime: string;
  createdAt: number;
};

export type SceneMuxRecovery = {
  id: string;
  createdAt?: string;
  cleanPath?: string;
  outputPath?: string;
  durationSec?: number;
  videoCount?: number;
  unavailableReason: string;
};

export type BurnQueueItem = {
  id: string;
  roomId: string;
  label: string;
  cleanPath: string;
  createdAt: number;
};

export type DiskSpaceState = {
  requestedPath: string;
  checkedPath: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
  checkedAt: number;
  error?: string;
};

export type CleanupPreviewItem = {
  path: string;
  type: string;
  sizeBytes: number;
};

export type CleanupScanResult = {
  scanId: string;
  groupCount: number;
  skippedGroupCount: number;
  fileCount: number;
  totalBytes: number;
  items: CleanupPreviewItem[];
  omittedCount: number;
  truncated: boolean;
};

export type ExportClipRequest = {
  mode: 'clean' | 'burn';
  preciseCut?: boolean;
  cleanPath: string;
  danmakuPath?: string;
  cssPath?: string;
  startTime: string;
  endTime: string;
  overlayMode?: 'danmaku' | 'danmaku-gift';
  danmakuArea?: DanmakuArea;
  stylePreset?: DanmakuStylePreset;
  styleLayout?: DanmakuStyleLayout;
  avatarMode?: BurnAvatarMode;
  outputDir?: string;
  outputPath?: string;
};

export type SubtitleRequest = Omit<ExportClipRequest, 'mode'> & {
  overlayMode?: 'danmaku' | 'danmaku-gift';
  danmakuArea?: DanmakuArea;
};

export type LogEntry = {
  id: string;
  time: number;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
};

export type AppState = {
  serverInstanceId?: string;
  stateRevision?: number;
  settings: AppSettings;
  rooms: RoomState[];
  recordings: RecordingState[];
  logs: LogEntry[];
  login?: LoginState;
  bilibiliLoggedIn?: boolean;
  bilibiliCookieVisible?: boolean;
  version: string;
  platform?: string;
  uiCapabilities?: {
    nativePathPicker: boolean;
    openServerPath: boolean;
    nativeNotifications: boolean;
    startupControl: boolean;
    managedService: boolean;
    serviceShutdown: boolean;
  };
  update: UpdateState;
  ffmpegPath?: string;
  ffmpegCapabilities?: FfmpegCapabilities;
  diagnostics?: {
    acceleration?: AccelerationDiagnostics | null;
    lastExportFailure?: ExportDiagnosticReport | null;
  };
  accelerationDiagnostics?: AccelerationDiagnostics | null;
  hardwareSelfTest?: HardwareSelfTest;
  exportProgress?: FfmpegJobProgress | null;
  exportQueue?: ExportQueueItem[];
  burnQueue?: BurnQueueItem[];
  previewProgress?: FfmpegJobProgress | null;
  previewProxy?: PreviewProxyState | null;
  startupEnabled: boolean;
  outputDiskSpace?: DiskSpaceState | null;
  access?: {
    required: boolean;
    configured: boolean;
    authenticated: boolean;
    username: string;
  };
  currentHost: string;
  currentPort: number;
  storePath?: string;
  appRoot?: string;
  distRoot?: string;
  operationNotice?: {
    kind: 'success' | 'warning' | 'error';
    title: string;
    message?: string;
  };
};

export type RecorderApi = {
  getInitialState: () => Promise<AppState>;
  startQrLogin: () => Promise<AppState>;
  cancelQrLogin: () => Promise<AppState>;
  chooseOutputDir: (currentPath?: string) => Promise<string | undefined>;
  selectPath: (request: SelectPathRequest) => Promise<SelectPathResult>;
  getDiskSpace: (path?: string) => Promise<DiskSpaceState>;
  saveSettings: (settings: Partial<AppSettings>) => Promise<AppState>;
  addRoom: (roomId: string) => Promise<AppState>;
  removeRoom: (roomId: string, options?: { force?: boolean }) => Promise<AppState>;
  refreshRoom: (roomId: string, options?: { silent?: boolean }) => Promise<AppState>;
  setMonitoring: (roomId: string, enabled: boolean) => Promise<AppState>;
  setAutoRecord: (roomId: string, enabled: boolean) => Promise<AppState>;
  startRecording: (roomId: string) => Promise<AppState>;
  stopRecording: (roomId: string) => Promise<AppState>;
  cancelMerge: (roomId: string, jobId?: string) => Promise<AppState>;
  retryMerge: (roomId: string) => Promise<AppState>;
  mergeRecordings: (cleanPaths: string[], deleteSources?: boolean, resolutionMode?: 'single' | 'groups') => Promise<AppState>;
  planRecordingMerge: (cleanPaths: string[]) => Promise<ResolutionMergePlan>;
  startPreview: (roomId: string, options?: { preferAvc?: boolean }) => Promise<PreviewStartResult>;
  startExportPreview: (request: { cleanPath: string }) => Promise<ExportPreviewResult>;
  cancelExportPreview: (jobId?: string) => Promise<AppState>;
  burnDanmaku: (
    roomId: string,
    options?: {
      overlayMode?: AppSettings['burnOverlayMode'];
      danmakuArea?: DanmakuArea;
      stylePreset?: DanmakuStylePreset;
      styleLayout?: DanmakuStyleLayout;
      avatarMode?: BurnAvatarMode;
      prepareOnly?: boolean;
    }
  ) => Promise<AppState>;
  cancelBurnDanmaku: (roomId: string, jobId?: string) => Promise<AppState>;
  prepareDanmaku: (
    roomId: string,
    options?: {
      overlayMode?: AppSettings['burnOverlayMode'];
      danmakuArea?: DanmakuArea;
      stylePreset?: DanmakuStylePreset;
      styleLayout?: DanmakuStyleLayout;
      avatarMode?: BurnAvatarMode;
    }
  ) => Promise<AppState>;
  prepareSubtitleAssets: (request: SubtitleRequest) => Promise<ExportResult>;
  prepareSceneTracks: (request: Omit<SubtitleRequest, 'startTime' | 'endTime'>) => Promise<SceneTracksResult>;
  getSceneGraph: (request: {
    cleanPath: string;
    stylePreset?: DanmakuStylePreset;
    overlayMode?: AppSettings['burnOverlayMode'];
    danmakuArea?: DanmakuArea;
    styleLayout?: DanmakuStyleLayout;
  }) => Promise<SceneGraph>;
  exportClip: (request: ExportClipRequest) => Promise<ExportResult>;
  listSceneMuxRecoveries: () => Promise<SceneMuxRecovery[]>;
  listExportedClips: () => Promise<ExportedClip[]>;
  retrySceneMux: (id: string) => Promise<{ ok: boolean; queued: boolean; queueId: string; outputPath: string }>;
  cancelExport: (jobId?: string) => Promise<AppState>;
  scanRecordings: () => Promise<AppState>;
  scanMergedResiduals: () => Promise<CleanupScanResult>;
  applyMergedResidualCleanup: (scanId: string) => Promise<AppState>;
  clearLogs: () => Promise<AppState>;
  openOutputDir: () => Promise<AppState>;
  openPathDir: (path: string, options?: { asDirectory?: boolean }) => Promise<AppState>;
  openConfigDir: () => Promise<AppState>;
  checkUpdate: () => Promise<AppState>;
  downloadUpdate: () => Promise<AppState>;
  applyUpdate: () => Promise<AppState>;
  queueUpdate: () => Promise<AppState>;
  setStartup: (enabled: boolean) => Promise<AppState>;
  runHardwareAccelerationSelfTest: () => Promise<AppState>;
  testNotification: () => Promise<AppState>;
  testWebhook: () => Promise<AppState>;
  shutdown: () => Promise<void>;
  onStateChanged: (callback: (state: AppState) => void, onDisconnect?: () => void) => () => void;
};

export type Page = 'overview' | 'rooms' | 'export' | 'settings' | 'maintenance' | 'logs';

export type ExportDraft = {
  preciseCut?: boolean;
  cleanPath: string;
  danmakuPath: string;
  cssPath: string;
  startTime: string;
  endTime: string;
  mode: 'clean' | 'burn';
  overlayMode: AppSettings['burnOverlayMode'];
  danmakuArea: DanmakuArea;
  stylePreset: DanmakuStylePreset;
  styleLayout: DanmakuStyleLayout;
  avatarMode: BurnAvatarMode;
  outputDir: string;
};
