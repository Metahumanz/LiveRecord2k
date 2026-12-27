import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import type Hls from 'hls.js';
import {
  CheckCircle2,
  CircleAlert,
  Download,
  FileCode2,
  FileVideo,
  FolderOpen,
  RefreshCw,
  Scissors,
  SkipBack,
  SkipForward,
  SquareCheck,
  Square
} from 'lucide-react';
import { recorder } from '../recorderClient';
import { JobProgress, PageHeader, PathLine, Toggle } from '../components/common';
import { DanmakuStylePreview } from '../components/DanmakuStylePreview';
import {
  getManualMergeSelection, getSameLiveMergeSuggestions, ManualMergeControls, ManualMergeProgress,
  MergeConfirmation, SameLiveMergeSuggestions
} from '../components/ManualMergeControls';
import type { AppSettings, AppState, ExportDraft, ExportResult, ExportedClip, RecordingState, SceneMuxRecovery, ResolutionMergePlan } from '../types';
import {
  burnAvatarModeOptions,
  danmakuAreaOptions,
  exportModeOptions,
  overlayModeOptions,
  sceneGraphStyleOptions
} from '../ui/options';
import {
  clampNumber,
  filename,
  formatFileSize,
  formatTimelineTime,
  mediaUrl,
  parseTimelineInput,
  recordingLabel
} from '../utils';

export function ExportPage({
  state,
  draft,
  result,
  busy,
  setDraft,
  selectRecording,
  prepareSubtitles,
  exportClip,
  saveStyleAsDefault,
  run
}: {
  state: AppState;
  draft: ExportDraft;
  result: ExportResult | null;
  busy: Set<string>;
  setDraft: (draft: ExportDraft) => void;
  selectRecording: (recording: RecordingState) => void;
  prepareSubtitles: () => Promise<void>;
  exportClip: () => Promise<void>;
  saveStyleAsDefault: () => Promise<void>;
  run: <T>(key: string, action: () => Promise<T>) => Promise<boolean>;
}) {
  const recordings = state.recordings.filter((recording) => recording.cleanPath);
  const isLinux = state.platform === 'linux';
  const canPickServerPath = state.uiCapabilities?.nativePathPicker ?? !isLinux;
  const canOpenServerPath = state.uiCapabilities?.openServerPath ?? !isLinux;
  const validRecordingCount = recordings.filter((recording) => recording.valid !== false).length;
  const pathKey = (value: string) => state.platform === 'win32' ? value.replace(/\\/g, '/').toLowerCase() : value;
  const selectedPathKey = pathKey(draft.cleanPath);
  const selectedRecording = recordings.find(recording => pathKey(recording.cleanPath) === selectedPathKey);
  const sourceNameValid = /\.(?:clean|merged|danmaku|danmaku-only)\.(?:mp4|mkv)$/i.test(draft.cleanPath);
  const changeSourcePath = (value: string) => {
    const match = recordings.find(row => pathKey(row.cleanPath) === pathKey(value));
    if (match) {
      selectRecording(match);
      return;
    }
    // Never carry one recording's events and cut points into another video.
    const base = /\.(?:clean|merged)\.(?:mp4|mkv)$/i.test(value) ? value.replace(/(?:\.clean)?\.(?:mp4|mkv)$/i, '') : '';
    setDraft({ ...draft, cleanPath: value, startTime: '00:00:00', endTime: '', preciseCut: false,
      danmakuPath: base ? base + '.danmaku.jsonl' : '', cssPath: base ? base + '.danmaku.css' : '' });
  };
  const [mergeSelection, setMergeSelection] = useState<string[]>([]);
  const [selectingMerge, setSelectingMerge] = useState(false);
  const [mergeSubmitted, setMergeSubmitted] = useState(false);
  const [deleteMergeSources, setDeleteMergeSources] = useState(false);
  const [pendingMergePaths, setPendingMergePaths] = useState<string[] | null>(null);
  const mergeSubmissionRef = useRef(false);
  const [mergeResolutionMode, setMergeResolutionMode] = useState<'groups' | 'single'>('groups');
  const [mergePlan, setMergePlan] = useState<ResolutionMergePlan | null>(null);
  const [mergePlanLoading, setMergePlanLoading] = useState(false);
  const [mergePlanError, setMergePlanError] = useState('');
  const { selected: mergeRecordings, reason: mergeReason } = getManualMergeSelection(recordings, mergeSelection, state.rooms);
  const { selected: pendingMergeRecordings, reason: pendingMergeReason } = getManualMergeSelection(
    recordings, pendingMergePaths || [], state.rooms
  );
  const sameLiveSuggestions = getSameLiveMergeSuggestions(recordings, state.rooms);
  useEffect(() => {
    let active = true;
    setMergePlan(null); setMergePlanError('');
    if (!pendingMergePaths || mergeResolutionMode !== 'groups' || pendingMergeReason) { setMergePlanLoading(false); return; }
    setMergePlanLoading(true);
    recorder.planRecordingMerge(pendingMergePaths).then(plan => { if (active) setMergePlan(plan); })
      .catch(error => { if (active) setMergePlanError(String(error?.message || error)); })
      .finally(() => { if (active) setMergePlanLoading(false); });
    return () => { active = false; };
  }, [pendingMergePaths, mergeResolutionMode, pendingMergeReason]);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [playbackTime, setPlaybackTime] = useState(0);
  const [decodedVideoSize, setDecodedVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewNeedsProxy, setPreviewNeedsProxy] = useState(false);
  const [previewDeclined, setPreviewDeclined] = useState(false);
  const [previewStarting, setPreviewStarting] = useState(false);
  const [showStylePreview, setShowStylePreview] = useState(draft.mode === 'burn');
  const [sceneTracksMessage, setSceneTracksMessage] = useState('');
  const [muxRecoveries, setMuxRecoveries] = useState<SceneMuxRecovery[]>([]);
  const [muxRecoveryError, setMuxRecoveryError] = useState('');
  const [exportedClips, setExportedClips] = useState<ExportedClip[]>([]);
  const [exportedClipsError, setExportedClipsError] = useState('');
  const [exportedClipsRevision, setExportedClipsRevision] = useState(0);
  const [pathPickerBusy, setPathPickerBusy] = useState(false);
  const [timelineDrag, setTimelineDrag] = useState<'start' | 'playhead' | 'end' | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const draftStart = parseTimelineInput(draft.startTime);
  const draftEnd = parseTimelineInput(draft.endTime);
  const recordingDuration = Number(selectedRecording?.durationSec || 0);
  const timelineDuration = mediaDuration > 0 ? mediaDuration : recordingDuration;
  const canUseTimeline = timelineDuration > 0;
  const frameRate = clampNumber(Number(selectedRecording?.videoInfo?.fps) || 30, 1, 240);
  const timelineStart = Number.isFinite(draftStart) ? clampNumber(draftStart, 0, canUseTimeline ? timelineDuration : 0) : 0;
  const timelineEnd = Number.isFinite(draftEnd)
    ? clampNumber(draftEnd, 0, canUseTimeline ? timelineDuration : 0)
    : timelineDuration;
  const selectedStylePreset = sceneGraphStyleOptions.find((option) => option.value === draft.stylePreset);
  const rollingDanmakuDuration = clampNumber(
    Number(draft.styleLayout.danmakuDuration ?? selectedStylePreset?.style.danmakuDuration ?? 8),
    2,
    20
  );
  const selectedValid = selectedRecording?.valid !== false;
  const requiresDanmaku = draft.mode !== 'clean';
  const exportBlockReason = !draft.cleanPath
    ? '请选择录像，或填写录像库内的源视频路径。'
    : !selectedValid
      ? selectedRecording?.validReason || '这个源视频未通过完整性检查，不能加入导出队列。'
      : !selectedRecording && !sourceNameValid
        ? '请选择录像库内的 MP4 或 MKV 录播文件。'
        : requiresDanmaku && !draft.danmakuPath
          ? '这场录像没有找到弹幕数据；可以改为“纯净片段”，或先检查同名 .danmaku.jsonl 文件。'
          : !Number.isFinite(draftStart) || draftStart < 0
            ? '开始时间无效，请输入 00:00:00 或秒数。'
            : !Number.isFinite(draftEnd) || draftEnd <= draftStart
              ? '结束时间必须大于开始时间。'
              : '';
  const canExport = Boolean(
    !exportBlockReason
  );
  const canPrepare = Boolean(canExport && draft.danmakuPath);
  const mediaSource = selectedRecording || sourceNameValid ? mediaUrl(draft.cleanPath) : '';
  const activeProxy =
    state.previewProxy?.ready && pathKey(state.previewProxy.sourcePath) === selectedPathKey ? state.previewProxy : null;
  const activePreviewProgress =
    state.previewProgress?.outputPath && pathKey(state.previewProgress.outputPath) === selectedPathKey &&
    ['queued', 'running'].includes(state.previewProgress.status)
      ? state.previewProgress
      : null;
  const selectionLeft = canUseTimeline ? clampNumber((timelineStart / timelineDuration) * 100, 0, 100) : 0;
  const selectionWidth = canUseTimeline
    ? clampNumber(((timelineEnd - timelineStart) / timelineDuration) * 100, 0, 100 - selectionLeft)
    : 0;
  const playheadTime = canUseTimeline ? clampNumber(playbackTime, 0, timelineDuration) : 0;
  const playheadLeft = canUseTimeline ? clampNumber((playheadTime / timelineDuration) * 100, 0, 100) : 0;
  const exportQueue = state.exportQueue || [];
  const pendingResult = result?.queued && exportQueue.some(item => item.id === result.queueId);
  const settledId = state.exportProgress && ['completed', 'error', 'cancelled'].includes(state.exportProgress.status)
    ? state.exportProgress.id : '';
  const [lastSettledId, setLastSettledId] = useState(settledId);
  useEffect(() => {
    if (settledId) setLastSettledId(settledId);
  }, [settledId]);
  useEffect(() => {
    let active = true;
    void recorder.listExportedClips().then(items => {
      if (active) { setExportedClips(items); setExportedClipsError(''); }
    }).catch(error => {
      if (active) setExportedClipsError(error instanceof Error ? error.message : '成片列表读取失败。');
    });
    return () => { active = false; };
  }, [lastSettledId, state.settings.outputDir, state.recordings, exportedClipsRevision]);
  const visibleExportedClips = selectedRecording
    ? exportedClips.filter(item => pathKey(item.cleanPath) === selectedPathKey)
    : exportedClips;
  useEffect(() => {
    let active = true;
    void recorder.listSceneMuxRecoveries().then(items => {
      if (active) { setMuxRecoveries(items); setMuxRecoveryError(''); }
    }).catch(error => {
      if (active) setMuxRecoveryError(error instanceof Error ? error.message : '恢复任务读取失败。');
    });
    return () => { active = false; };
  }, [lastSettledId, state.settings.outputDir]);
  const hasExportBacklog = state.exportProgress?.status === 'running' || exportQueue.length > 0;
  const previewVideoInfo = (activeProxy && selectedRecording?.videoInfo) || decodedVideoSize || selectedRecording?.videoInfo || null;
  const previewWidth = Math.round(Number(previewVideoInfo?.width || 0));
  const previewHeight = Math.round(Number(previewVideoInfo?.height || 0));
  const hasPreviewCanvas =
    Number.isFinite(previewWidth) && Number.isFinite(previewHeight) && previewWidth >= 160 && previewHeight >= 160;
  const previewFrameStyle: React.CSSProperties | undefined = hasPreviewCanvas
    ? { aspectRatio: `${previewWidth} / ${previewHeight}` }
    : undefined;
  const previewIsPortrait = hasPreviewCanvas && previewHeight > previewWidth;

  const releasePreviewVideo = (video: HTMLVideoElement | null) => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  };

  useEffect(() => {
    setShowStylePreview(draft.mode === 'burn');
  }, [draft.cleanPath, draft.mode]);

  useEffect(() => {
    setMediaDuration(0);
    setPlaybackTime(0);
    setDecodedVideoSize(null);
    setPreviewError('');
    setPreviewNeedsProxy(false);
    setPreviewDeclined(false);
    setSceneTracksMessage('');
  }, [draft.cleanPath]);

  useEffect(() => {
    const proxy = state.previewProxy;
    if (!proxy || pathKey(proxy.sourcePath) !== selectedPathKey) return;
    if (proxy.status === 'error' || proxy.status === 'cancelled') {
      setPreviewError(proxy.message || '兼容预览未能完成，请重试。');
      setPreviewNeedsProxy(true);
      setPreviewDeclined(false);
    }
  }, [state.previewProxy?.id, state.previewProxy?.status, state.previewProxy?.message, selectedPathKey]);

  useEffect(() => {
    let cancelled = false;
    const video = videoRef.current;
    if (!video || !draft.cleanPath) {
      return;
    }
    if (activeProxy) {
      setPreviewError('');
      setPreviewNeedsProxy(false);
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = activeProxy.previewUrl;
      } else {
        void import('hls.js')
          .then(({ default: Hls }) => {
            if (cancelled) return;
            if (!Hls.isSupported()) {
              setPreviewError('当前浏览器无法播放 HLS 兼容预览。');
              return;
            }
            const hls = new Hls();
            hlsRef.current = hls;
            hls.attachMedia(video);
            hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(activeProxy.previewUrl));
            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (data.fatal) {
                setPreviewError(`兼容预览播放失败：${data.details || data.type}`);
              }
            });
          })
          .catch((error) => {
            if (!cancelled) {
              setPreviewError(error instanceof Error ? `播放器加载失败：${error.message}` : '播放器加载失败。');
            }
          });
      }
      return () => {
        cancelled = true;
        releasePreviewVideo(video);
      };
    }

    video.src = mediaSource;
    video.load();
    return () => {
      cancelled = true;
      releasePreviewVideo(video);
    };
  }, [activeProxy?.id, activeProxy?.previewUrl, draft.cleanPath, mediaSource]);

  async function describePreviewError(video: HTMLVideoElement) {
    const fallback =
      video.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
        ? '浏览器无法播放这个视频编码；如果源文件是 H.265/HEVC，Chrome 可能会受系统解码器限制。'
        : '预览加载失败，请确认文件存在且浏览器支持该视频编码。';
    try {
      const response = await fetch(mediaSource, { headers: { Range: 'bytes=0-0' } });
      if (videoRef.current !== video) return;
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (videoRef.current !== video) return;
        setPreviewError(payload?.error || `预览接口返回 HTTP ${response.status}`);
        setPreviewNeedsProxy(false);
        return;
      }
    } catch (error) {
      if (videoRef.current !== video) return;
      setPreviewError(error instanceof Error ? error.message : fallback);
      setPreviewNeedsProxy(false);
      return;
    }
    setPreviewError(fallback);
    setPreviewNeedsProxy(true);
  }

  async function startCompatiblePreview() {
    if (!draft.cleanPath || previewStarting) {
      return;
    }
    setPreviewStarting(true);
    setPreviewNeedsProxy(false);
    setPreviewDeclined(false);
    const video = videoRef.current;
    try {
      await recorder.startExportPreview({ cleanPath: draft.cleanPath });
    } catch (error) {
      if (videoRef.current !== video) return;
      setPreviewError(error instanceof Error ? error.message : '兼容预览启动失败。');
      setPreviewNeedsProxy(true);
    } finally {
      setPreviewStarting(false);
    }
  }

  async function chooseDraftPath(type: 'directory' | 'video' | 'danmaku' | 'css', currentPath: string, apply: (path: string) => void) {
    if (pathPickerBusy) {
      return;
    }
    setPathPickerBusy(true);
    try {
      const result = await recorder.selectPath({ type, currentPath });
      if (result.path) {
        apply(result.path);
      } else if (result.message && !result.cancelled) {
        window.alert(result.message);
      }
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '系统路径选择器打开失败。');
    } finally {
      setPathPickerBusy(false);
    }
  }

  function updateTimelineStart(value: number) {
    const next = clampNumber(value, 0, Math.max(0, timelineEnd - 1 / frameRate));
    setDraft({ ...draft, startTime: formatTimelineTime(next) });
  }

  function updateTimelineEnd(value: number) {
    const next = clampNumber(value, Math.min(timelineStart + 1 / frameRate, timelineDuration || value), timelineDuration || value);
    setDraft({ ...draft, endTime: formatTimelineTime(next) });
  }

  function seekTimeline(value: number) {
    if (!canUseTimeline) {
      return;
    }
    const next = clampNumber(value, 0, timelineDuration);
    setPlaybackTime(next);
    if (videoRef.current) {
      videoRef.current.currentTime = next;
    }
  }

  function timelineValueFromPointer(clientX: number) {
    const rect = timelineRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || !canUseTimeline) {
      return 0;
    }
    return clampNumber(((clientX - rect.left) / rect.width) * timelineDuration, 0, timelineDuration);
  }

  function closestTimelineMarker(value: number): 'start' | 'playhead' | 'end' {
    const distances = [
      ['start', Math.abs(value - timelineStart)],
      ['playhead', Math.abs(value - playheadTime)],
      ['end', Math.abs(value - timelineEnd)]
    ] as const;
    return distances.reduce((best, item) => (item[1] < best[1] ? item : best))[0];
  }

  function updateTimelineMarker(marker: 'start' | 'playhead' | 'end', value: number) {
    if (marker === 'start') {
      updateTimelineStart(value);
      return;
    }
    if (marker === 'end') {
      updateTimelineEnd(value);
      return;
    }
    seekTimeline(value);
  }

  function markerControls(marker: 'start' | 'playhead' | 'end', value: number) {
    return {
      role: 'slider',
      'aria-valuemin': marker === 'end' ? timelineStart : 0,
      'aria-valuemax': marker === 'start' ? timelineEnd : timelineDuration,
      'aria-valuenow': value,
      'aria-valuetext': formatTimelineTime(value),
      onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
        if (!canUseTimeline) return;
        let next;
        if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = timelineDuration;
        else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
          const step = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 1;
          next = event.shiftKey ? value + step : (Math.round(value * frameRate) + step) / frameRate;
        } else return;
        event.preventDefault();
        if (marker === 'playhead') videoRef.current?.pause();
        updateTimelineMarker(marker, next);
      }
    };
  }

  function startTimelineDrag(event: React.PointerEvent<HTMLElement>, marker?: 'start' | 'playhead' | 'end') {
    if (!canUseTimeline) {
      return;
    }
    const value = timelineValueFromPointer(event.clientX);
    const nextMarker = marker || closestTimelineMarker(value);
    timelineRef.current?.setPointerCapture(event.pointerId);
    setTimelineDrag(nextMarker);
    updateTimelineMarker(nextMarker, value);
  }

  function dragTimeline(event: React.PointerEvent<HTMLDivElement>) {
    if (!timelineDrag) {
      return;
    }
    updateTimelineMarker(timelineDrag, timelineValueFromPointer(event.clientX));
  }

  function endTimelineDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (timelineDrag) {
      timelineRef.current?.releasePointerCapture(event.pointerId);
    }
    setTimelineDrag(null);
  }

  return (
    <>
      <PageHeader
        title="剪辑导出"
        subtitle="选择录像，拖动入点和出点，再导出纯净片段或弹幕视频片段。"
        actions={
          <>
            <button
              className="wide-button"
              disabled={busy.has('scan-recordings')}
              onClick={() => run('scan-recordings', recorder.scanRecordings)}
            >
              <RefreshCw size={18} />
              刷新历史
            </button>
            {canOpenServerPath ? (
              <button className="wide-button" onClick={() => run('open-output', recorder.openOutputDir)}>
                <FolderOpen size={18} />
                打开目录
              </button>
            ) : null}
          </>
        }
      />

      <section className="export-layout">
        <section className="inspector-card export-panel">
          <div className="card-heading">
            <div className="section-title">
              <FileVideo size={18} />
              <span>源文件</span>
            </div>
            <span className="source-count">共 {recordings.length} 个，可用 {validRecordingCount} 个</span>
          </div>

          <SameLiveMergeSuggestions suggestions={sameLiveSuggestions} recordings={recordings} rooms={state.rooms}
            busy={busy.has('manual-merge')} onChoose={paths => {
              setDeleteMergeSources(false);
              setPendingMergePaths(paths);
            }} />

          <ManualMergeControls selecting={selectingMerge} count={mergeRecordings.length} reason={mergeReason}
            deleteSources={deleteMergeSources} onDeleteSourcesChange={setDeleteMergeSources}
            busy={busy.has('manual-merge')}
            onToggle={() => { setSelectingMerge(!selectingMerge); setMergeSelection([]); }}
            onMerge={() => setPendingMergePaths(mergeRecordings.map(recording => recording.cleanPath))} />

          {pendingMergePaths ? <MergeConfirmation selected={pendingMergeRecordings} reason={pendingMergeReason}
            resolutionMode={mergeResolutionMode} onResolutionModeChange={setMergeResolutionMode}
            plan={mergePlan} planLoading={mergePlanLoading || (mergeResolutionMode === 'groups' && !mergePlan && !mergePlanError)} planError={mergePlanError}
            deleteSources={deleteMergeSources} busy={busy.has('manual-merge')}
            onDeleteSourcesChange={setDeleteMergeSources}
            onCancel={() => { if (!mergeSubmissionRef.current) setPendingMergePaths(null); }}
            onConfirm={async () => {
              if (pendingMergeReason || mergeSubmissionRef.current || (mergeResolutionMode === 'groups' && !mergePlan)) return;
              mergeSubmissionRef.current = true;
              const paths = pendingMergeRecordings.map(recording => recording.cleanPath);
              try {
                if (await run('manual-merge', () => recorder.mergeRecordings(paths, deleteMergeSources, mergeResolutionMode))) {
                  setMergeSubmitted(true);
                  setPendingMergePaths(null);
                  setDeleteMergeSources(false);
                  setMergeSelection([]); setSelectingMerge(false);
                }
              } finally {
                mergeSubmissionRef.current = false;
              }
            }} /> : null}

          {mergeSubmitted ? <p className="field-help manual-merge-hint" role="status">
            合并任务已提交，进度显示在下方，也可在“直播间”页面查看。合并完成后，成片会自动加入录像列表。
          </p> : null}
          <ManualMergeProgress rooms={state.rooms} busy={busy}
            onCancel={(roomId, jobId) => { void run(`cancel-merge-${roomId}`, () => recorder.cancelMerge(roomId, jobId)); }}
            onRetry={(roomId) => { void run(`retry-merge-${roomId}`, () => recorder.retryMerge(roomId)); }} />

          <div className="recording-list">
            {recordings.length === 0 ? (
              <div className="empty-state compact-empty export-empty">
                <FileVideo size={34} />
                <span>输出目录里还没有可用录像。</span>
                <p>先完成一次录制，再点击刷新历史，这里会自动列出可导出的文件。</p>
              </div>
            ) : (
              recordings.map((recording) => (
                <button
                  key={recording.id || recording.cleanPath}
                  className={[
                    'recording-row',
                    selectingMerge ? 'merge-selectable' : '',
                    (selectingMerge ? mergeSelection.includes(recording.cleanPath) : recording.cleanPath === draft.cleanPath) ? 'active' : '',
                    recording.valid === false ? 'invalid' : ''
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  type="button"
                  title={recording.valid === false ? recording.validReason || '文件不可用' : recording.cleanPath}
                  role={selectingMerge ? 'checkbox' : undefined}
                  aria-checked={selectingMerge ? mergeSelection.includes(recording.cleanPath) : undefined}
                  disabled={recording.valid === false || (selectingMerge && ['capturing', 'finalizing'].includes(recording.containerStage || ''))}
                  onClick={() => selectingMerge
                    ? setMergeSelection(current => current.includes(recording.cleanPath)
                      ? current.filter(value => value !== recording.cleanPath) : [...current, recording.cleanPath])
                    : selectRecording(recording)}
                >
                  {selectingMerge ? mergeSelection.includes(recording.cleanPath)
                    ? <SquareCheck className="recording-selection-icon" size={18} />
                    : <Square className="recording-selection-icon" size={18} /> : null}
                  <span className="recording-row-content">
                    <span>{recordingLabel(recording)}</span>
                    <span className="recording-meta">
                      {filename(recording.cleanPath)}
                      {recording.fileSize ? ` · ${formatFileSize(recording.fileSize)}` : ''}
                      {recording.videoInfo?.width && recording.videoInfo?.height ? ` · ${recording.videoInfo.width}×${recording.videoInfo.height}` : ' · 分辨率未知'}
                      {recording.resolutionMerge?.retained ? ` · 独立保留：${recording.resolutionMerge.label || '单段'}` : ''}
                      {recording.valid === false ? ` · ${recording.validReason || '不可用'}` : ''}
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>

          <label className="field">
            <span>原始录像文件</span>
            <div className="path-row">
              <input
                value={draft.cleanPath}
                onChange={(event) => changeSourcePath(event.target.value)}
                placeholder={isLinux ? '/var/lib/bili-record-2k/recordings/xxx.clean.mp4' : 'C:\\Videos\\xxx.clean.mp4'}
              />
              {canPickServerPath ? (
                <button
                  className="icon-button"
                  type="button"
                  title="选择原始录像文件"
                  disabled={pathPickerBusy}
                  onClick={() => chooseDraftPath('video', draft.cleanPath || state.settings.outputDir, changeSourcePath)}
                >
                  <FileVideo size={18} />
                </button>
              ) : null}
            </div>
            <p className="field-help">可选择历史录像，也可填写录像库内未列出的文件路径。</p>
          </label>

          <label className="field">
            <span>弹幕记录文件</span>
            <div className="path-row">
              <input
                value={draft.danmakuPath}
                onChange={(event) => setDraft({ ...draft, danmakuPath: event.target.value })}
                placeholder={isLinux ? '/var/lib/bili-record-2k/recordings/xxx.danmaku.jsonl' : 'C:\\Videos\\xxx.danmaku.jsonl'}
              />
              {canPickServerPath ? (
                <button
                  className="icon-button"
                  type="button"
                  title="选择弹幕记录文件"
                  disabled={pathPickerBusy}
                  onClick={() =>
                    chooseDraftPath('danmaku', draft.danmakuPath || draft.cleanPath || state.settings.outputDir, (nextPath) =>
                      setDraft({ ...draft, danmakuPath: nextPath })
                    )
                  }
                >
                  <FileCode2 size={18} />
                </button>
              ) : null}
            </div>
            <p className="field-help">导出弹幕视频或字幕时需要这个文件；纯净片段可以不填。</p>
          </label>

          <label className="field">
            <span>弹幕样式文件</span>
            <div className="path-row">
              <input
                value={draft.cssPath}
                onChange={(event) => setDraft({ ...draft, cssPath: event.target.value })}
                placeholder="留空则自动生成 .danmaku.css"
              />
              {canPickServerPath ? (
                <button
                  className="icon-button"
                  type="button"
                  title="选择弹幕样式文件"
                  disabled={pathPickerBusy}
                  onClick={() =>
                    chooseDraftPath('css', draft.cssPath || draft.danmakuPath || draft.cleanPath || state.settings.outputDir, (nextPath) =>
                      setDraft({ ...draft, cssPath: nextPath })
                    )
                  }
                >
                  <FileCode2 size={18} />
                </button>
              ) : null}
            </div>
            <p className="field-help">留空时会自动生成默认样式。</p>
          </label>
        </section>

        <section className="inspector-card export-panel">
          <div className="card-heading">
            <div className="section-title">
              <Scissors size={18} />
              <span>片段</span>
            </div>
            {mediaSource ? (
              <button type="button" className="text-button" aria-pressed={showStylePreview}
                onClick={() => setShowStylePreview(visible => !visible)}>
                {showStylePreview ? '隐藏示例弹幕' : '显示示例弹幕'}
              </button>
            ) : null}
          </div>

          <div className={`clip-preview${previewIsPortrait ? ' is-portrait' : ''}`} style={previewFrameStyle}>
            {mediaSource ? (
              <>
                <video
                  ref={videoRef}
                  key={`${draft.cleanPath}:${activeProxy?.id || 'native'}`}
                  controls
                  preload="metadata"
                  onLoadedMetadata={(event) => {
                    setPreviewError('');
                    setPreviewNeedsProxy(false);
                    const duration = event.currentTarget.duration;
                    if (event.currentTarget.videoWidth > 0 && event.currentTarget.videoHeight > 0) {
                      setDecodedVideoSize({ width: event.currentTarget.videoWidth, height: event.currentTarget.videoHeight });
                    }
                    if (!activeProxy && event.currentTarget.videoWidth <= 0 && Number.isFinite(duration) && duration > 0) {
                      setPreviewError('浏览器只解码到音频，无法显示这个视频编码的画面。');
                      setPreviewNeedsProxy(true);
                      return;
                    }
                    if (!Number.isFinite(duration) || duration <= 0) {
                      return;
                    }
                    setMediaDuration(duration);
                    setPlaybackTime(event.currentTarget.currentTime || 0);
                    const currentStart = parseTimelineInput(draft.startTime);
                    const currentEnd = parseTimelineInput(draft.endTime);
                    const nextStart =
                      Number.isFinite(currentStart) && currentStart >= 0 && currentStart < duration ? currentStart : 0;
                    const needsStartUpdate = nextStart !== currentStart;
                    const needsEndUpdate =
                      !Number.isFinite(currentEnd) || currentEnd > duration || currentEnd <= nextStart;
                    if (needsStartUpdate || needsEndUpdate) {
                      setDraft({
                        ...draft,
                        startTime: needsStartUpdate ? formatTimelineTime(nextStart) : draft.startTime,
                        endTime: needsEndUpdate ? formatTimelineTime(duration) : draft.endTime
                      });
                    }
                  }}
                  onTimeUpdate={(event) => setPlaybackTime(event.currentTarget.currentTime || 0)}
                  onSeeking={(event) => setPlaybackTime(event.currentTarget.currentTime || 0)}
                  onError={(event) => {
                    if (activeProxy) {
                      setPreviewError('兼容预览播放失败，请重新生成或检查源文件。');
                      return;
                    }
                    void describePreviewError(event.currentTarget);
                  }}
                />
                {showStylePreview && !previewError && !activePreviewProgress ? (
                  <DanmakuStylePreview
                    preset={draft.stylePreset}
                    layout={draft.styleLayout}
                    overlayMode={draft.overlayMode}
                    videoInfo={previewVideoInfo}
                    onLayoutChange={(styleLayout) => setDraft({ ...draft, styleLayout })}
                  />
                ) : null}
                {activePreviewProgress ? (
                  <div className="clip-preview-progress">
                    <JobProgress progress={activePreviewProgress} />
                    <button
                      className="wide-button danger"
                      type="button"
                      disabled={busy.has('export-preview-cancel')}
                      onClick={() => run('export-preview-cancel', () => recorder.cancelExportPreview(activePreviewProgress.id))}
                    >
                      <Square size={17} />
                      {activePreviewProgress.status === 'queued' ? '取消排队预览' : '取消兼容预览'}
                    </button>
                  </div>
                ) : null}
                {previewError && !activePreviewProgress ? (
                  <div className="clip-preview-error">
                    <CircleAlert size={24} />
                    <span>{previewError}</span>
                    {previewNeedsProxy && !previewDeclined ? (
                      <div className="preview-proxy-actions">
                        <button
                          className="wide-button primary"
                          type="button"
                          disabled={previewStarting}
                          onClick={startCompatiblePreview}
                        >
                          <FileVideo size={17} />
                          生成兼容预览
                        </button>
                        <button
                          className="wide-button"
                          type="button"
                          onClick={() => {
                            setPreviewNeedsProxy(false);
                            setPreviewDeclined(true);
                          }}
                        >
                          暂不生成
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
              ) : (
              <div className="clip-preview-empty">
                <FileVideo size={38} />
                <span>选择录像后预览</span>
              </div>
            )}
          </div>

          <div className="timeline-editor">
            <div className="timeline-summary">
              <span>{formatTimelineTime(0)}</span>
              <strong>{formatTimelineTime(Math.max(0, timelineEnd - timelineStart))}</strong>
              <span>{formatTimelineTime(timelineDuration)}</span>
            </div>
            <div
              ref={timelineRef}
              className={`cut-timeline ${canUseTimeline ? '' : 'disabled'}`}
              onPointerDown={(event) => startTimelineDrag(event)}
              onPointerMove={dragTimeline}
              onPointerUp={endTimelineDrag}
              onPointerCancel={endTimelineDrag}
            >
              <div className="cut-selection" style={{ left: `${selectionLeft}%`, width: `${selectionWidth}%` }} />
              <button
                className="cut-marker start"
                type="button"
                style={{ left: `${selectionLeft}%` }}
                disabled={!canUseTimeline}
                aria-label="入点"
                title="入点 · 方向键微调一帧，Shift + 方向键调整一秒"
                {...markerControls('start', timelineStart)}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  startTimelineDrag(event, 'start');
                }}
              />
              <button
                className="cut-marker playhead"
                type="button"
                style={{ left: `${playheadLeft}%` }}
                disabled={!canUseTimeline}
                aria-label="播放点"
                title="播放点 · 方向键微调一帧，Shift + 方向键调整一秒"
                {...markerControls('playhead', playheadTime)}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  startTimelineDrag(event, 'playhead');
                }}
              />
              <button
                className="cut-marker end"
                type="button"
                style={{ left: `${selectionLeft + selectionWidth}%` }}
                disabled={!canUseTimeline}
                aria-label="出点"
                title="出点 · 方向键微调一帧，Shift + 方向键调整一秒"
                {...markerControls('end', timelineEnd)}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  startTimelineDrag(event, 'end');
                }}
              />
            </div>
            <div className="cut-time-row">
              <label>
                <span>入点</span>
                <div className="cut-input-line">
                  <input
                    value={draft.startTime}
                    onChange={(event) => setDraft({ ...draft, startTime: event.target.value })}
                    placeholder="00:12:30.5"
                  />
                  <button
                    className="cut-now-button"
                    type="button"
                    disabled={!canUseTimeline}
                    title="从当前播放位置开始"
                    aria-label="从当前播放位置开始"
                    onClick={() => updateTimelineStart(videoRef.current?.currentTime ?? playheadTime)}
                  >
                    <SkipBack size={17} />
                  </button>
                </div>
              </label>
              <label>
                <span>播放</span>
                <input value={formatTimelineTime(playheadTime)} readOnly />
              </label>
              <label>
                <span>出点</span>
                <div className="cut-input-line">
                  <input
                    value={draft.endTime}
                    onChange={(event) => setDraft({ ...draft, endTime: event.target.value })}
                    placeholder="00:18:00"
                  />
                  <button
                    className="cut-now-button"
                    type="button"
                    disabled={!canUseTimeline}
                    title="从当前播放位置结束"
                    aria-label="从当前播放位置结束"
                    onClick={() => updateTimelineEnd(videoRef.current?.currentTime ?? playheadTime)}
                  >
                    <SkipForward size={17} />
                  </button>
                </div>
              </label>
            </div>
          </div>

          <label className="field">
            <span>输出目录</span>
            <div className="path-row">
              <input
                value={draft.outputDir}
                onChange={(event) => setDraft({ ...draft, outputDir: event.target.value })}
                placeholder={state.settings.outputDir}
              />
              {canPickServerPath ? (
                <button
                  className="icon-button"
                  type="button"
                  title="选择输出目录"
                  disabled={pathPickerBusy}
                  onClick={() =>
                    chooseDraftPath('directory', draft.outputDir || state.settings.outputDir, (nextPath) =>
                      setDraft({ ...draft, outputDir: nextPath })
                    )
                  }
                >
                  <FolderOpen size={18} />
                </button>
              ) : null}
            </div>
            {isLinux ? <p className="field-help">请填写 Linux 服务端绝对路径。</p> : null}
          </label>

          <div className="settings-grid clip-encoding-fields">
            <label className="field">
              <span>导出版本</span>
              <select
                value={draft.mode}
                onChange={(event) => setDraft({ ...draft, mode: event.target.value as ExportDraft['mode'] })}
              >
                {exportModeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>烧录内容</span>
              <select
                value={draft.overlayMode}
                onChange={(event) =>
                  setDraft({ ...draft, overlayMode: event.target.value as AppSettings['burnOverlayMode'] })
                }
              >
                {overlayModeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>弹幕显示区域</span>
              <select
                value={draft.danmakuArea}
                onChange={(event) =>
                  setDraft({ ...draft, danmakuArea: event.target.value as AppSettings['burnDanmakuArea'] })
                }
              >
                {danmakuAreaOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {draft.mode === 'clean' && (
            <div className="toggle-list">
              <Toggle label="精确剪辑" checked={Boolean(draft.preciseCut)}
                onChange={preciseCut => setDraft({ ...draft, preciseCut })} />
              <p className="field-help">
                {draft.preciseCut ? '重新编码所选范围，按画面帧裁剪。耗时较长，画质可能略有变化。'
                  : /\.mkv$/i.test(draft.cleanPath) && draftStart > 0
                    ? 'MKV 入点没有对齐关键帧时，会自动转码所选片段。'
                    : '默认快速封装，文件可能含入点前的解码帧，末尾可能多几帧。'}
              </p>
            </div>
          )}

          <section className="danmaku-style-editor" aria-label="烧录样式与预览">
            <div className="danmaku-style-editor-heading">
              <div>
                <strong>弹幕烧录样式</strong>
              </div>
              <button
                className="wide-button"
                type="button"
                disabled={busy.has('save-settings')}
                title="保存当前导出类型（纯净片段或烧录片段）、烧录内容、弹幕显示区域、样式预设与调整参数、头像模式。下次选择录像时使用；烧录参数也用于自动烧录。不保存源文件、剪辑起止时间或本次输出目录。"
                onClick={saveStyleAsDefault}
              >
                设为默认
              </button>
            </div>
            <div className="danmaku-style-presets">
              {sceneGraphStyleOptions.map((option) => (
                <button
                  key={option.value}
                  className={draft.stylePreset === option.value ? 'danmaku-style-preset active' : 'danmaku-style-preset'}
                  type="button"
                  aria-pressed={draft.stylePreset === option.value}
                  onClick={() => {
                    setShowStylePreview(true);
                    setDraft({ ...draft, stylePreset: option.value, styleLayout: {} });
                  }}
                >
                  <strong>{option.shortLabel}</strong>
                </button>
              ))}
            </div>
            <label className="danmaku-style-speed">
              <span>真实头像</span>
              <select
                value={draft.avatarMode}
                onChange={(event) => setDraft({ ...draft, avatarMode: event.target.value as AppSettings['burnAvatarMode'] })}
              >
                {burnAvatarModeOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="danmaku-style-speed">
              <span>滚动速度</span>
              <select
                value={String(rollingDanmakuDuration)}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    styleLayout: { ...draft.styleLayout, danmakuDuration: Number(event.target.value) }
                  })
                }
              >
                <option value="10">慢</option>
                <option value="8">标准</option>
                <option value="6">快</option>
                <option value="4">很快</option>
              </select>
            </label>
          </section>

          <div className="split-buttons export-actions">
            <button
              className="wide-button fill"
              disabled={!canPrepare || busy.has('export-subtitles')}
              onClick={prepareSubtitles}
            >
              <FileCode2 size={18} />
              只生成字幕
            </button>
            <button
              className="wide-button fill primary"
              title={exportBlockReason || (hasExportBacklog ? '任务会排在现有任务之后' : '开始导出')}
              disabled={!canExport || busy.has('export-clip')}
              onClick={exportClip}
            >
              <Scissors size={18} />
              {hasExportBacklog ? '加入导出队列' : '导出片段'}
            </button>
          </div>
          <button
            className="wide-button fill"
            type="button"
            disabled={!(selectedRecording || sourceNameValid) || !selectedValid || !draft.danmakuPath || busy.has('scene-tracks')}
            onClick={() =>
              run('scene-tracks', async () => {
                const sceneStylePreset =
                  draft.stylePreset === 'current' || draft.stylePreset === 'h5-card' || draft.stylePreset === 'bubble' || draft.stylePreset === 'minimal'
                    ? draft.stylePreset
                    : state.settings.sceneGraphDefaultStyle;
                const sceneTracks = await recorder.prepareSceneTracks({
                  cleanPath: draft.cleanPath,
                  danmakuPath: draft.danmakuPath,
                  cssPath: draft.cssPath,
                  overlayMode: draft.overlayMode,
                  danmakuArea: draft.danmakuArea,
                  stylePreset: sceneStylePreset,
                  styleLayout: draft.styleLayout,
                  avatarMode: draft.avatarMode,
                  outputDir: draft.outputDir
                });
                setSceneTracksMessage(
                  '已生成 ' + sceneTracks.tracks.length + ' 套独立 ASS 轨，并快速封装：' + filename(sceneTracks.remuxPath)
                );
                return sceneTracks;
              })
            }
          >
            <FileVideo size={18} />
            生成四套 Scene 轨 + MKV
          </button>
          {sceneTracksMessage ? <p className="field-help">{sceneTracksMessage}</p> : null}
          {exportBlockReason ? (
            <div className="warning-line">
              <CircleAlert size={16} />
              <span>暂时不能加入队列：{exportBlockReason}</span>
            </div>
          ) : null}
          {state.exportProgress ? <JobProgress progress={state.exportProgress} /> : null}
          {state.exportProgress?.status === 'running' ? (
            <button
              className="wide-button fill danger"
              type="button"
              disabled={busy.has('export-cancel')}
              onClick={() => run('export-cancel', () => recorder.cancelExport(state.exportProgress?.id))}
            >
              <Square size={17} />
              中断当前导出
            </button>
          ) : null}
          {exportQueue.length > 0 ? (
            <div className="export-queue">
              <div className="export-queue-heading">
                <FileVideo size={17} />
                <span>等待队列</span>
                <strong>{exportQueue.length}</strong>
              </div>
              <div className="export-queue-list">
                {exportQueue.map((item, index) => (
                  <div className="export-queue-row" key={item.id}>
                    <span>
                      #{index + 1} {item.label}
                    </span>
                    <small>
                      {filename(item.outputPath || item.cleanPath)} · {item.startTime} - {item.endTime}
                    </small>
                    {state.exportProgress?.id !== item.id ? (
                      <button className="wide-button danger" type="button"
                        disabled={busy.has(`cancel-queued-${item.id}`)}
                        onClick={() => run(`cancel-queued-${item.id}`, () => recorder.cancelExport(item.id))}>
                        <Square size={16} />取消排队
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {muxRecoveries.length > 0 ? (
            <div className="export-queue">
              <div className="export-queue-heading">
                <RefreshCw size={17} />
                <span>封装失败后恢复</span>
                <strong>{muxRecoveries.length}</strong>
              </div>
              <p className="field-help">烧录视频已保留。重试只封装源音频并验收成片，不会重新渲染整段录像。</p>
              <div className="export-queue-list">
                {muxRecoveries.map(item => {
                  const queued = exportQueue.some(job => job.recoveryId === item.id);
                  return <div className="export-queue-row" key={item.id}>
                    <span>{filename(item.outputPath || item.cleanPath || item.id)}</span>
                    <small>{item.videoCount || 0} 段烧录视频 · {Math.round(item.durationSec || 0)} 秒</small>
                    {item.outputPath ? <small title={item.outputPath}>输出：{item.outputPath}</small> : null}
                    {item.unavailableReason ? <small>暂不可恢复：{item.unavailableReason}</small> :
                      <button className="wide-button fill" type="button"
                        disabled={queued || busy.has(`mux-recover-${item.id}`)}
                        onClick={() => { void run(`mux-recover-${item.id}`, () => recorder.retrySceneMux(item.id)); }}>
                        {queued ? '已加入导出队列' : '仅重试封装'}
                      </button>}
                  </div>;
                })}
              </div>
            </div>
          ) : null}
          {muxRecoveryError ? <p className="field-help" role="alert">恢复任务读取失败：{muxRecoveryError}</p> : null}
        </section>

        <section className="inspector-card export-panel export-result-panel">
          <div className="card-heading">
            <div className="section-title">
              <CheckCircle2 size={18} />
              <span>结果</span>
            </div>
          </div>
          <div className="export-queue">
            <div className="export-queue-heading">
              <FileVideo size={17} />
              <span>{selectedRecording ? '这条录像已导出的片段' : '已导出片段'}</span>
              <strong>{visibleExportedClips.length}</strong>
              <button type="button" className="icon-button" aria-label="刷新已导出片段"
                onClick={() => setExportedClipsRevision(value => value + 1)}><RefreshCw size={17} /></button>
            </div>
            {exportedClipsError ? <p className="field-help" role="alert">{exportedClipsError}</p> : null}
            <div className="export-queue-list">
              {visibleExportedClips.map(item => <div className="export-queue-row" key={item.outputPath}>
                <strong>{filename(item.outputPath)}</strong>
                <small>{item.mode === 'burn' ? '烧录片段' : '纯净片段'} · {formatTimelineTime(item.startTime)} – {formatTimelineTime(item.endTime)} · {formatFileSize(item.fileSize)}</small>
                <PathLine label="保存位置" value={item.outputPath} />
                <div className="export-file-actions">
                  <a className="wide-button fill" href={mediaUrl(item.outputPath, item.modifiedAt)} target="_blank" rel="noopener noreferrer"><FileVideo size={17} />查看成片</a>
                  <a className="wide-button fill" href={mediaUrl(item.outputPath, item.modifiedAt)} download={filename(item.outputPath)}><Download size={17} />下载成片</a>
                  {canOpenServerPath ? <button type="button" className="wide-button fill"
                    onClick={() => run('open-export-dir', () => recorder.openPathDir(item.outputPath))}><FolderOpen size={17} />打开所在目录</button> : null}
                </div>
              </div>)}
            </div>
            {!exportedClipsError && !visibleExportedClips.length ? <p className="field-help">暂未找到已导出的片段。完成后会显示在这里，刷新页面也会保留。</p> : null}
          </div>
          {result && (!result.queued || pendingResult) ? (
            <div className="result-lines">
              {result.queued ? <PathLine label="队列状态" value={result.message || '已加入导出队列'} /> : null}
              {result.mode === 'subtitles' ? (
                <>
                  <PathLine label="样式 CSS" value={result.cssPath || ''} />
                  <PathLine label="字幕 ASS" value={result.assPath || ''} />
                </>
              ) : (
                <PathLine label={result.queued ? '预计输出' : '输出视频'} value={result.outputPath || ''} />
              )}
              {!result.queued && result.mode === 'subtitles' && typeof result.eventCount === 'number' ? (
                <PathLine label="事件数量" value={String(result.eventCount)} />
              ) : null}
              {canOpenServerPath ? (
                <button
                  className="wide-button fill"
                  type="button"
                  disabled={!(result.outputPath || result.assPath || result.cssPath)}
                  onClick={() => run('open-result-dir', () => recorder.openPathDir(result.outputPath || result.assPath || result.cssPath || ''))}
                >
                  <FolderOpen size={18} />
                  打开所在目录
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      </section>
    </>
  );
}
