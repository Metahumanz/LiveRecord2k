import { useEffect, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  Activity,
  CircleAlert,
  Clock3,
  Cpu,
  FileVideo,
  Gauge,
  HardDrive,
  Image as ImageIcon,
  ListVideo,
  MessageSquareText,
  MonitorDot,
  Play,
  QrCode,
  Radio,
  RefreshCw,
  Square,
  Trash2,
  Video,
  X
} from 'lucide-react';
import { recorder } from '../recorderClient';
import { JobProgress } from './common';
import type { AppSettings, AppState, ExportPreviewResult, RoomState } from '../types';
import { KEYFRAME_IMAGE_REFRESH_MS } from '../ui/options';
import {
  commandCountsSummary,
  containerStageLabel,
  displayCodec,
  filename,
  formatClock,
  formatVideoInfo,
  getRoomStatus,
  imageProxyUrl,
  loginStatusLabel,
  qnLabel
} from '../utils';

const KEYFRAME_VIEWPORT_MARGIN = '320px 0px';
const keyframeRefreshSubscribers = new Set<() => void>();
let keyframeRefreshTimer: number | null = null;

function isDocumentVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

function runSharedKeyframeRefresh() {
  if (!isDocumentVisible()) {
    return;
  }
  for (const refresh of keyframeRefreshSubscribers) {
    refresh();
  }
}

function subscribeSharedKeyframeRefresh(refresh: () => void) {
  keyframeRefreshSubscribers.add(refresh);
  if (keyframeRefreshTimer === null) {
    keyframeRefreshTimer = window.setInterval(runSharedKeyframeRefresh, KEYFRAME_IMAGE_REFRESH_MS);
  }
  return () => {
    keyframeRefreshSubscribers.delete(refresh);
    if (keyframeRefreshSubscribers.size === 0 && keyframeRefreshTimer !== null) {
      window.clearInterval(keyframeRefreshTimer);
      keyframeRefreshTimer = null;
    }
  };
}

function usePageVisible() {
  const [pageVisible, setPageVisible] = useState(isDocumentVisible);
  useEffect(() => {
    const updatePageVisibility = () => setPageVisible(isDocumentVisible());
    updatePageVisibility();
    document.addEventListener('visibilitychange', updatePageVisibility);
    return () => document.removeEventListener('visibilitychange', updatePageVisibility);
  }, []);
  return pageVisible;
}

function useNearViewport(targetRef: React.RefObject<HTMLElement | null>, enabled: boolean) {
  const [nearViewport, setNearViewport] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setNearViewport(false);
      return;
    }
    const target = targetRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setNearViewport(Boolean(entry?.isIntersecting)),
      { rootMargin: KEYFRAME_VIEWPORT_MARGIN }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, targetRef]);
  return nearViewport;
}

export function ImageModeSwitch({
  value,
  busy,
  onChange
}: {
  value: AppSettings['roomImageMode'];
  busy: boolean;
  onChange: (mode: AppSettings['roomImageMode']) => Promise<void>;
}) {
  return (
    <div className="preview-switch" aria-label="卡片画面模式">
      <button
        className={value === 'cover' ? 'active' : ''}
        disabled={busy}
        onClick={() => onChange('cover')}
        title="卡片只显示直播间封面"
      >
        <ImageIcon size={17} />
        <span>封面</span>
      </button>
      <button
        className={value === 'keyframe' ? 'active' : ''}
        disabled={busy}
        onClick={() => onChange('keyframe')}
        title="卡片显示 B 站预览图"
      >
        <MonitorDot size={17} />
        <span>预览图</span>
      </button>
    </div>
  );
}

export function RoomPreview({
  room,
  roomImageMode,
  status,
  onPreview
}: {
  room: RoomState;
  roomImageMode: AppSettings['roomImageMode'];
  status: ReturnType<typeof getRoomStatus>;
  onPreview: (roomId: string) => void;
}) {
  const rawImageUrl = roomImageMode === 'cover' ? room.cover : room.keyframe;
  const [previewVersion, setPreviewVersion] = useState(Date.now());
  const previewRef = useRef<HTMLDivElement | null>(null);
  const pageVisible = usePageVisible();
  const canRefreshKeyframe =
    roomImageMode === 'keyframe' &&
    Boolean(rawImageUrl) &&
    (room.liveStatus === 1 || Boolean(room.recording));
  const nearViewport = useNearViewport(previewRef, canRefreshKeyframe);
  const shouldRefreshKeyframe = canRefreshKeyframe && pageVisible && nearViewport;
  useEffect(() => {
    if (!shouldRefreshKeyframe) {
      return;
    }
    const refresh = () => setPreviewVersion(Date.now());
    refresh();
    return subscribeSharedKeyframeRefresh(refresh);
  }, [rawImageUrl, shouldRefreshKeyframe]);
  const imageVersion = roomImageMode === 'keyframe' ? previewVersion : room.lastCheckedAt;
  const imageUrl = rawImageUrl ? imageProxyUrl(rawImageUrl, imageVersion) : '';
  const imageKey = rawImageUrl ? `${rawImageUrl}:${imageVersion || 0}` : '';
  const [failedSrc, setFailedSrc] = useState('');
  const canShowImage = Boolean(rawImageUrl && imageUrl && failedSrc !== imageKey);
  const canPreview = room.liveStatus === 1 || room.recording;

  return (
    <div ref={previewRef} className="room-cover">
      {canShowImage ? (
        <img src={imageUrl} alt="" onError={() => setFailedSrc(imageKey)} />
      ) : (
        <div className="cover-fallback">
          <Radio size={32} />
          <span>{roomImageMode === 'cover' ? '无封面' : '无预览图'}</span>
        </div>
      )}
      <span className={`status-pill ${status.kind}`}>{status.label}</span>
      <button
        className="preview-open-button"
        title={canPreview ? '打开实时预览' : '未开播，无法实时预览'}
        disabled={!canPreview}
        onClick={() => onPreview(room.id)}
      >
        <Video size={18} />
      </button>
    </div>
  );
}

export function RoomCard({
  room,
  roomImageMode,
  busy,
  run,
  removeRoom,
  openPreview
}: {
  room: RoomState;
  roomImageMode: AppSettings['roomImageMode'];
  busy: Set<string>;
  run: <T>(key: string, action: () => Promise<T>) => Promise<boolean>;
  removeRoom: (roomId: string) => Promise<void>;
  openPreview: (roomId: string) => void;
}) {
  const status = getRoomStatus(room);
  const liveStatusLabel = room.liveStatus === 1 ? '直播中' : room.liveStatus === 2 ? '轮播' : '未开播';
  const roomKey = room.id;
  const requestedText = room.stream?.requestedQn ? qnLabel(room.stream.requestedQn) : '未请求';
  const selectedText = room.stream ? `${displayCodec(room.stream.codec)} · qn ${room.stream.qn}` : '未选流';
  const actualText = room.currentRecording?.videoInfo
    ? formatVideoInfo(room.currentRecording.videoInfo, room.stream?.codec)
    : room.recording
      ? '正在探测实际分辨率'
      : '尚未写入';
  const danmakuCommandSummary = commandCountsSummary(room.currentRecording?.danmakuCommandCounts);
  const roomNumber = room.realRoomId || room.id;
  const roomSubtitle = room.anchor ? `${room.anchor} · 房间号 ${roomNumber}` : `房间号 ${roomNumber}`;
  const mergeActive =
    room.mergeProgress?.status === 'queued' || room.mergeProgress?.status === 'running' || room.mergeProgress?.status === 'retrying';
  const mergeRetrying = room.mergeProgress?.status === 'retrying';
  const mergeQueued = room.mergeProgress?.status === 'queued';

  return (
    <article className={`room-card ${room.recording ? 'is-recording' : ''}`}>
      <RoomPreview room={room} roomImageMode={roomImageMode} status={status} onPreview={openPreview} />

      <div className="room-content">
        <div className="room-heading">
          <div>
            <h3>{room.title || `直播间 ${room.realRoomId || room.id}`}</h3>
            <p>{roomSubtitle}</p>
          </div>
          <button
            className="icon-button danger"
            title={room.recording || mergeActive || room.burning ? '移除直播间（将先确认并停止相关任务）' : '移除直播间'}
            disabled={busy.has(`remove-${roomKey}`)}
            onClick={() => removeRoom(room.id)}
          >
            <Trash2 size={18} />
          </button>
        </div>

        <div className="badge-row">
          <span className={room.liveStatus === 1 ? 'badge hot' : 'badge'}>{liveStatusLabel}</span>
          <span className={room.monitoring ? 'badge on' : 'badge'}>{room.monitoring ? '已监听' : '未监听'}</span>
          <span className={room.recording ? 'badge hot' : 'badge'}>{room.recording ? '录制中' : '未录制'}</span>
          {room.mergeProgress?.status === 'queued' ? <span className="badge work">合并排队中</span> : null}
          {room.mergeProgress?.status === 'running' ? <span className="badge work">合并分段中</span> : null}
          {room.mergeProgress?.status === 'retrying' ? <span className="badge work">合并等待重试</span> : null}
          {room.burning ? <span className="badge work">生成弹幕视频中</span> : null}
        </div>

        {room.qualityWarning ? (
          <div className="warning-line">
            <CircleAlert size={16} />
            <span>{room.qualityWarning}</span>
          </div>
        ) : null}

        {room.lastError ? (
          <div className="error-line">
            <CircleAlert size={16} />
            <span>{room.lastError}</span>
          </div>
        ) : null}

        {room.mergeProgress ? <JobProgress progress={room.mergeProgress} /> : null}
        {mergeActive && !room.mergeProgress?.cleanupStarted ? (
          <button
            className="wide-button danger fill"
            type="button"
            disabled={busy.has(`cancel-merge-${roomKey}`)}
            onClick={() => run(`cancel-merge-${roomKey}`, () => recorder.cancelMerge(room.id, room.mergeProgress?.id))}
          >
            <Square size={17} />
            {mergeRetrying ? '取消自动合并重试' : mergeQueued ? '取消排队合并' : '中断合并'}
          </button>
        ) : null}
        {room.mergeProgress?.status === 'error' || room.mergeProgress?.status === 'cancelled' ? (
          <button
            className="wide-button fill"
            type="button"
            disabled={busy.has(`retry-merge-${roomKey}`)}
            onClick={() => run(`retry-merge-${roomKey}`, () => recorder.retryMerge(room.id))}
          >
            <RefreshCw size={17} />
            重新尝试合并
          </button>
        ) : null}

        {room.burnProgress ? <JobProgress progress={room.burnProgress} /> : null}
        {room.burnProgress?.status === 'running' || room.burnProgress?.status === 'queued' ? (
          <button
            className="wide-button danger fill"
            type="button"
            disabled={busy.has(`cancel-burn-${roomKey}`)}
            onClick={() => run(`cancel-burn-${roomKey}`, () => recorder.cancelBurnDanmaku(room.id, room.burnProgress?.id))}
          >
            <Square size={17} />
            {room.burnProgress.status === 'queued' ? '取消排队烧录' : '中断生成弹幕视频'}
          </button>
        ) : null}

        <details className="technical-details">
          <summary>技术详情</summary>
          <div className="room-meta">
            <span>
              <Clock3 size={15} />
              上次刷新 {room.lastCheckedAt ? formatClock(room.lastCheckedAt) : '未刷新'}
            </span>
            <span>
              <Cpu size={15} />
              请求 {requestedText}
            </span>
            <span>
              <Gauge size={15} />
              接口 {selectedText}
            </span>
            <span>
              <Video size={15} />
              实际 {actualText}
            </span>
          </div>

          {room.currentRecording ? (
            <div className="recording-info">
              <span>
                <HardDrive size={15} />
                {containerStageLabel(room.currentRecording)}
              </span>
              <span>
                <MessageSquareText size={15} />
                可烧录事件 {room.currentRecording.capturedDanmakuCount ?? room.currentRecording.eventCount}
              </span>
              <span>
                <Radio size={15} />
                {room.currentRecording.danmakuMessage || '弹幕通道准备中'}
              </span>
              <span>
                <Activity size={15} />
                互动包 {room.currentRecording.rawDanmakuCount ?? 0} · 未烧录 {room.currentRecording.ignoredDanmakuCount ?? 0} · 热度{' '}
                {room.currentRecording.danmakuPopularity ?? 0}
              </span>
              {danmakuCommandSummary ? (
                <span title={danmakuCommandSummary}>
                  <ListVideo size={15} />
                  命令 {danmakuCommandSummary}
                </span>
              ) : null}
              {room.currentRecording.validReason ? (
                <span title={room.currentRecording.validReason}>
                  <CircleAlert size={15} />
                  {room.currentRecording.validReason}
                </span>
              ) : null}
              {room.currentRecording.capturePath ? (
                <span title={room.currentRecording.capturePath}>
                  <FileVideo size={15} />
                  临时 {filename(room.currentRecording.capturePath)}
                </span>
              ) : null}
              <span title={room.currentRecording.cleanPath}>
                <FileVideo size={15} />
                最终 {filename(room.currentRecording.cleanPath)}
              </span>
              {room.currentRecording.timingInfo ? (
                <span
                  title={`合并后：视频 ${room.currentRecording.timingInfo.videoDurationSec.toFixed(3)}s，音频 ${room.currentRecording.timingInfo.audioDurationSec.toFixed(3)}s${
                    room.currentRecording.timingInfo.sourceSegments?.length
                      ? `；合并前：${room.currentRecording.timingInfo.sourceSegments
                          .map((item) => `#${item.index} ${Math.round(item.avDeltaSec * 1000)}ms`)
                          .join('，')}`
                      : ''
                  }`}
                >
                  <Activity size={15} />
                  {room.currentRecording.timingInfo.sourceSegments?.length
                    ? `合并前最差 ${Math.round(
                        Math.max(...room.currentRecording.timingInfo.sourceSegments.map((item) => Math.abs(item.avDeltaSec))) *
                          1000
                      )}ms · 合并后 ${Math.round(room.currentRecording.timingInfo.avDeltaSec * 1000)}ms`
                    : `音画时长差 ${Math.round(room.currentRecording.timingInfo.avDeltaSec * 1000)}ms`}
                </span>
              ) : null}
            </div>
          ) : (
            <p className="technical-empty">开始录制后会显示源流、分辨率、弹幕通道和输出文件信息。</p>
          )}
        </details>

        <div className="action-row">
          <button
            className="wide-button"
            title="刷新状态"
            disabled={busy.has(`refresh-${roomKey}`)}
            onClick={() => run(`refresh-${roomKey}`, () => recorder.refreshRoom(room.id))}
          >
            <RefreshCw size={18} />
            刷新
          </button>
          <button
            className={room.monitoring ? 'wide-button active' : 'wide-button'}
            disabled={busy.has(`monitor-${roomKey}`)}
            onClick={() =>
              run(`monitor-${roomKey}`, () => recorder.setMonitoring(room.id, !room.monitoring))
            }
          >
            <MonitorDot size={18} />
            {room.monitoring ? '监听中' : '监听'}
          </button>
          <button
            className={room.autoRecord ? 'wide-button active' : 'wide-button'}
            disabled={busy.has(`auto-record-${roomKey}`)}
            title="监听只负责状态和通知；自动录制决定开播后是否自动开始录像"
            onClick={() =>
              run(`auto-record-${roomKey}`, () => recorder.setAutoRecord(room.id, !room.autoRecord))
            }
          >
            <Radio size={18} />
            {room.autoRecord ? '自动录制开' : '自动录制关'}
          </button>
          {room.recording ? (
            <button
              className="wide-button danger"
              disabled={busy.has(`stop-${roomKey}`)}
              onClick={() => run(`stop-${roomKey}`, () => recorder.stopRecording(room.id))}
            >
              <Square size={17} />
              停止
            </button>
          ) : (
            <button
              className="wide-button primary"
              disabled={busy.has(`record-${roomKey}`)}
              onClick={() => run(`record-${roomKey}`, () => recorder.startRecording(room.id))}
            >
              <Play size={17} />
              录制
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function LivePreviewModal({ room, onClose }: { room: RoomState; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const temporaryPath = room.recording && room.currentRecording?.containerStage === 'capturing'
    ? room.currentRecording.capturePath || '' : '';
  const canPreviewTemporary = Boolean(temporaryPath);
  const [previewMode, setPreviewMode] = useState<'recording' | 'live'>('live');
  const selectedCapture = previewMode === 'recording' ? temporaryPath : '';
  const [temporaryPreviewVersion, setTemporaryPreviewVersion] = useState(Date.now());
  const [loading, setLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState('');
  const [error, setError] = useState('');
  const temporarySegmentIndex = Number(room.currentRecording?.mergeSequence || 0);

  useEffect(() => {
    if (!canPreviewTemporary && previewMode === 'recording') {
      setPreviewMode('live');
    }
  }, [canPreviewTemporary, previewMode]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;
    let liveRetryCount = 0;
    let playingSince = 0;
    let triedNetworkRecovery = false;
    let triedMediaRecovery = false;
    let nativeErrorHandler: (() => void) | null = null;
    let unsubscribePreviewState: (() => void) | null = null;
    let previewJobId: string | undefined;
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const player = video;

    function resetPlayer() {
      const previous = hlsRef.current;
      hlsRef.current = null;
      previous?.destroy();
      if (nativeErrorHandler) {
        player.removeEventListener('error', nativeErrorHandler);
        nativeErrorHandler = null;
      }
      player.pause();
      player.removeAttribute('src');
      player.load();
    }

    function scheduleLiveRetry(detail?: string) {
      if (cancelled || previewMode !== 'live') {
        return;
      }
      // A downloaded fragment alone is not proof that this browser can
      // decode it. Only restore the retry budget after stable playback.
      if (playingSince && Date.now() - playingSince >= 15000) liveRetryCount = 0;
      playingSince = 0;
      if (liveRetryCount >= 3) {
        setLoading(false);
        setError(`实时预览播放失败：${detail || '网络连接中断'}`);
        return;
      }
      liveRetryCount += 1;
      setError('');
      setLoading(true);
      if (retryTimer) {
        window.clearTimeout(retryTimer);
      }
      retryTimer = window.setTimeout(() => {
        void start();
      }, Math.min(800 * liveRetryCount, 2400));
    }

    function waitForCompatiblePreview(nextPreview: ExportPreviewResult): Promise<ExportPreviewResult> {
      if (nextPreview.ready) {
        return Promise.resolve(nextPreview);
      }
      return new Promise<ExportPreviewResult>((resolve, reject) => {
        const inspect = (state: AppState) => {
          if (cancelled) return;
          const proxy = state.previewProxy;
          if (proxy?.id === nextPreview.id && proxy.ready) {
            unsubscribePreviewState?.();
            unsubscribePreviewState = null;
            resolve({ ...nextPreview, ready: true, previewUrl: proxy.previewUrl });
            return;
          }
          const progress = state.previewProgress;
          if ((proxy && proxy.id !== nextPreview.id) ||
              (progress && progress.id !== nextPreview.jobId) ||
              (proxy?.id === nextPreview.id && (proxy.status === 'error' || proxy.status === 'cancelled'))) {
            unsubscribePreviewState?.();
            unsubscribePreviewState = null;
            reject(new Error(proxy?.id === nextPreview.id && proxy.message ? proxy.message : '兼容预览已切换或取消。'));
            return;
          }
          if (
            progress &&
            progress.id === nextPreview.jobId &&
            (progress.status === 'error' || progress.status === 'cancelled')
          ) {
            unsubscribePreviewState?.();
            unsubscribePreviewState = null;
            reject(new Error(progress.message || '兼容预览未能完成。'));
          }
        };
        unsubscribePreviewState = recorder.onStateChanged(inspect);
        void recorder.getInitialState().then(inspect).catch((loadError) => {
          unsubscribePreviewState?.();
          unsubscribePreviewState = null;
          reject(loadError);
        });
      });
    }

    async function start() {
      setError('');
      setLoading(true);
      setLoadingMessage(previewMode === 'recording' ? '正在生成临时录像 HLS 预览' : '正在连接实时画面');
      try {
        resetPlayer();

        if (previewMode === 'recording' && !selectedCapture) {
          setError('当前还没有可预览的临时录像。');
          return;
        }
        let previewUrl = '';
        if (previewMode === 'recording') {
          let nextPreview = await recorder.startExportPreview({ cleanPath: selectedCapture });
          previewJobId = nextPreview.jobId;
          if (cancelled) {
            if (previewJobId) void recorder.cancelExportPreview(previewJobId).catch(() => {});
            return;
          }
          if (!nextPreview.ready) {
            setLoadingMessage(
              nextPreview.progress?.status === 'queued'
                ? '临时录像兼容预览排队中，正在等待媒体资源'
                : '正在生成临时录像 HLS 预览'
            );
            nextPreview = await waitForCompatiblePreview(nextPreview);
            if (cancelled) {
              return;
            }
          }
          previewUrl = nextPreview.previewUrl;
        } else {
          const hevc = 'video/mp4; codecs="hvc1.1.6.L93.B0"';
          const canPlayHevc = Boolean(player.canPlayType(hevc) || window.MediaSource?.isTypeSupported?.(hevc));
          const nextPreview = await recorder.startPreview(room.id, { preferAvc: !canPlayHevc || liveRetryCount > 0 });
          previewUrl = nextPreview.previewUrl;
        }
        if (cancelled) {
          return;
        }
        setLoadingMessage('');
        player.muted = previewMode === 'live';
        player.autoplay = previewMode === 'live';
        player.playsInline = true;
        nativeErrorHandler = () => {
          if (cancelled) return;
          if (previewMode === 'live') scheduleLiveRetry('播放器无法读取实时流');
          else {
            setLoading(false);
            setError('播放器无法读取临时录像，请稍后刷新预览。');
          }
        };

        if (player.canPlayType('application/vnd.apple.mpegurl')) {
          player.addEventListener('error', nativeErrorHandler);
          player.src = previewUrl;
          setLoading(false);
          player.play().catch(() => {});
          return;
        }

        const { default: Hls } = await import('hls.js');
        if (cancelled) {
          return;
        }
        if (Hls.isSupported()) {
          const hls = new Hls({
            lowLatencyMode: true,
            backBufferLength: 30,
            liveSyncDurationCount: 3
          });
          hlsRef.current = hls;
          hls.attachMedia(player);
          hls.on(Hls.Events.MEDIA_ATTACHED, () => {
            hls.loadSource(previewUrl);
          });
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            setLoading(false);
            player.play().catch(() => {});
          });
          hls.on(Hls.Events.FRAG_LOADED, () => {
            if (cancelled || hlsRef.current !== hls) return;
            setLoading(false);
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (cancelled || hlsRef.current !== hls || !data.fatal) {
              return;
            }
            const detail = data.details || data.type;
            if (previewMode === 'recording') {
              setLoading(false);
              setError(`临时录像 HLS 预览失败：${detail}`);
              return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !triedNetworkRecovery && !/manifest/i.test(detail)) {
              triedNetworkRecovery = true;
              setLoading(true);
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !triedMediaRecovery) {
              triedMediaRecovery = true;
              setLoading(true);
              hls.recoverMediaError();
              return;
            }
            scheduleLiveRetry(detail);
          });
          return;
        }

        setLoading(false);
        setError('当前浏览器不支持 HLS 实时预览。');
      } catch (err) {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        if (previewMode === 'live') {
          scheduleLiveRetry(message);
        } else {
          setLoading(false);
          setError(message);
        }
      } finally {
        if (!cancelled && previewMode !== 'live') {
          setLoading(false);
        }
      }
    }

    const onPlaying = () => { playingSince = Date.now(); };
    player.addEventListener('playing', onPlaying);
    start();
    return () => {
      cancelled = true;
      player.removeEventListener('playing', onPlaying);
      if (retryTimer) {
        window.clearTimeout(retryTimer);
      }
      unsubscribePreviewState?.();
      resetPlayer();
      if (previewJobId) {
        void recorder.cancelExportPreview(previewJobId).catch(() => {});
      }
    };
  }, [room.id, previewMode, selectedCapture, temporaryPreviewVersion]);

  return (
    <div className="preview-backdrop">
      <div className="preview-panel">
        <div className="preview-header">
          <div>
            <h3>{room.title || `直播间 ${room.realRoomId || room.id}`}</h3>
            <p>
              {previewMode === 'recording' && temporaryPath
                ? `临时 MKV${temporarySegmentIndex > 0 ? ` · 第 ${temporarySegmentIndex + 1} 段` : ''} · ${filename(
                    temporaryPath
                  )}`
                : room.anchor || `房间 ${room.realRoomId || room.id}`}
            </p>
          </div>
          <button className="icon-button" title="关闭实时预览" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="preview-mode-tabs">
          <button
            className={previewMode === 'recording' ? 'active' : ''}
            disabled={!canPreviewTemporary}
            title={canPreviewTemporary ? '生成浏览器兼容的临时录像 HLS 预览' : '当前没有临时录像'}
            onClick={() => {
              setTemporaryPreviewVersion(Date.now());
              setPreviewMode('recording');
            }}
          >
            <RefreshCw size={14} />
            临时录像
          </button>
          <button
            className={previewMode === 'live' ? 'active' : ''}
            title="预览直播流"
            onClick={() => setPreviewMode('live')}
          >
            直播流
          </button>
        </div>
        <div className="live-preview">
          <video
            ref={videoRef}
            controls
            muted={previewMode === 'live'}
            playsInline
            preload="metadata"
            onError={() => {
              setError((current) =>
                current ||
                (previewMode === 'recording'
                  ? '临时录像兼容预览失败，可刷新后重试；所有录制数据仍写入原临时文件。'
                  : '实时预览播放失败。')
              );
              setLoading(false);
            }}
          />
          {loading && !error ? (
            <div className="live-preview-status">
              <Activity className="spin" size={24} />
              <span>{loadingMessage || (previewMode === 'recording' ? '正在生成临时录像 HLS 预览' : '正在连接实时画面')}</span>
            </div>
          ) : null}
          {error ? (
            <div className="live-preview-status error">
              <CircleAlert size={24} />
              <span>{error}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function QrLoginPanel({
  login,
  busy,
  run
}: {
  login: NonNullable<AppState['login']>;
  busy: Set<string>;
  run: <T>(key: string, action: () => Promise<T>) => Promise<boolean>;
}) {
  return (
    <div className="qr-backdrop">
      <div className="qr-panel">
        <div className="qr-header">
          <div>
            <h3>扫码登录</h3>
            <p>{login.message}</p>
          </div>
          <button
            className="icon-button"
            title="关闭"
            disabled={busy.has('cancel-login')}
            onClick={() => run('cancel-login', recorder.cancelQrLogin)}
          >
            <X size={18} />
          </button>
        </div>
        <div className={`qr-box ${login.status}`}>
          {login.qrImageDataUrl ? (
            <img src={login.qrImageDataUrl} alt="哔哩哔哩登录二维码" />
          ) : (
            <QrCode size={74} />
          )}
        </div>
        <div className="qr-footer">
          <span className={`login-status ${login.status}`}>{loginStatusLabel(login.status)}</span>
          {login.status === 'expired' || login.status === 'error' ? (
            <button
              className="wide-button primary"
              disabled={busy.has('qr-login')}
              onClick={() => run('qr-login', recorder.startQrLogin)}
            >
              <RefreshCw size={17} />
              重新生成
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
