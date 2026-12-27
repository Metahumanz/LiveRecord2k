import type React from 'react';
import { CheckCircle2, CircleAlert, Clock3, Download, FolderOpen, RefreshCw, X } from 'lucide-react';
import { recorder } from '../recorderClient';
import type { AppState, FfmpegJobProgress, LogEntry } from '../types';
import { clampNumber, filename, formatClock, formatFileSize, getStats } from '../utils';

export function UpdateNotice({
  state,
  stats,
  busy,
  run
}: {
  state: AppState;
  stats: ReturnType<typeof getStats>;
  busy: Set<string>;
  run: <T>(key: string, action: () => Promise<T>) => Promise<boolean>;
}) {
  const update = state.update;
  const canOpenServerPath = state.uiCapabilities?.openServerPath ?? state.platform !== 'linux';
  if (!update || update.status === 'idle') {
    return null;
  }

  const activeJobs = Boolean(update.activeJobs) || stats.recording > 0 || stats.burning > 0;
  const msixManaged = Boolean(update.msixManaged);
  const busyUpdating = ['checking', 'downloading', 'ready', 'applying'].includes(update.status);
  const canInstall = !msixManaged && (update.status === 'available' || update.status === 'blocked');
  const showQueue = canInstall && activeJobs;
  const kind =
    update.status === 'error' || update.status === 'blocked'
      ? 'error'
      : update.status === 'up-to-date'
        ? 'ok'
        : update.status === 'queued'
          ? 'queued'
          : 'available';

  return (
    <section className={`update-notice ${kind}`}>
      <div className="update-copy">
        {update.status === 'up-to-date' ? <CheckCircle2 size={20} /> : <Download size={20} />}
        <div>
          <strong>{updateTitle(update.status)}</strong>
          <p>
            {update.message}
            {update.latestVersion ? ` · 当前 ${update.currentVersion}` : ''}
          </p>
          <UpdateProgress update={update} />
          {update.status === 'error' && (update.updateLogPath || update.statusPath) ? (
            <div className="update-diagnostic">
              {update.updateLogPath ? `日志 ${update.updateLogPath}` : ''}
              {update.statusPath ? `${update.updateLogPath ? ' · ' : ''}状态 ${update.statusPath}` : ''}
            </div>
          ) : null}
        </div>
      </div>
      <div className="update-actions">
        {showQueue ? (
          <button
            className="wide-button active"
            disabled={busy.has('update-queue')}
            onClick={() => run('update-queue', recorder.queueUpdate)}
          >
            <Clock3 size={18} />
            结束后更新
          </button>
        ) : null}
        {canInstall ? (
          <button
            className="wide-button"
            disabled={busy.has('update-apply') || update.status === 'downloading'}
            onClick={() => run('update-apply', recorder.applyUpdate)}
          >
            <Download size={18} />
            {update.autoApplySupported ? '自动安装' : '下载更新包'}
          </button>
        ) : null}
        {update.status === 'error' && canOpenServerPath ? (
          <button
            className="wide-button"
            disabled={busy.has('update-check')}
            onClick={() => run('update-check', recorder.checkUpdate)}
          >
            <RefreshCw size={18} />
            重试
          </button>
        ) : null}
        {update.status === 'error' ? (
          <button className="wide-button" onClick={() => run('open-config', recorder.openConfigDir)}>
            <FolderOpen size={18} />
            配置目录
          </button>
        ) : null}
        {update.packagePath && canOpenServerPath ? (
          <button
            className="wide-button"
            disabled={busy.has('open-update-package')}
            onClick={() => run('open-update-package', () => recorder.openPathDir(update.packagePath || ''))}
          >
            <FolderOpen size={18} />
            打开下载目录
          </button>
        ) : null}
        {update.status === 'queued' ? <span className="update-waiting">等待任务结束</span> : null}
        {busyUpdating ? <span className="update-waiting">处理中</span> : null}
      </div>
    </section>
  );
}

export function UpdateProgress({ update }: { update: AppState['update'] }) {
  const active = ['downloading', 'ready', 'applying'].includes(update.status);
  const received = Number(update.downloadReceivedBytes || 0);
  const total = Number(update.downloadTotalBytes || 0);
  const rawProgress = typeof update.downloadProgress === 'number' ? update.downloadProgress : Number.NaN;
  const percent = Number.isFinite(rawProgress) ? clampNumber(rawProgress, 0, 100) : Number.NaN;
  if (!active && !received && !Number.isFinite(percent)) {
    return null;
  }
  const hasPercent = Number.isFinite(percent);
  const label = hasPercent
    ? `${Math.round(percent)}%${total ? ` · ${formatFileSize(received)} / ${formatFileSize(total)}` : ''}`
    : `已下载 ${formatFileSize(received)}`;
  return (
    <div className="update-progress">
      <div className={hasPercent ? 'update-progress-track' : 'update-progress-track indeterminate'}>
        <span style={hasPercent ? { width: `${percent}%` } : undefined} />
      </div>
      <span className="progress-label">{label}</span>
    </div>
  );
}

export function JobProgress({ progress }: { progress: FfmpegJobProgress }) {
  const isMerge = progress.kind === 'merge';
  const stageProgress = isMerge ? progress.stageProgress : null;
  // Older servers emitted media PTS while leaving phase=prepare. This also
  // allows a UI update to describe an in-flight merge without restarting it.
  const legacyMergeRender = isMerge && progress.status === 'running' && progress.phase === 'prepare' && Boolean(progress.workStartedAt) &&
    /规范化分段|无损拼接/.test(progress.stageLabel || '');
  const phase = legacyMergeRender ? /无损拼接/.test(progress.stageLabel || '') ? 'mux' : 'render'
    : progress.phase || (progress.status === 'completed' ? 'verify' : 'render');
  const phasePercentValue = legacyMergeRender && Number(progress.durationSec) > 0
    ? Number(progress.phaseCurrentTimeSec || progress.currentTimeSec || 0) / Number(progress.durationSec) * 100
    : typeof progress.phasePercent === 'number' && Number.isFinite(progress.phasePercent)
    ? progress.phasePercent
    : progress.percent;
  const hasPercent = typeof phasePercentValue === 'number' && Number.isFinite(phasePercentValue);
  const running = progress.status === 'running';
  const indeterminate = progress.status === 'queued' || progress.status === 'retrying' ||
    (running && (!hasPercent || (phase === 'verify' && !stageProgress?.total)));
  const percent = hasPercent ? clampNumber(phasePercentValue || 0, 0, 100) : 0;
  const phaseCurrentTime = Number(progress.phaseCurrentTimeSec ?? progress.currentTimeSec ?? 0);
  const phaseDuration = Number(legacyMergeRender ? progress.durationSec : progress.phaseDurationSec ?? progress.durationSec ?? 0);
  const etaSeconds = progress.phaseEstimatedRemainingSec ?? progress.estimatedRemainingSec;
  const hasEta =
    (progress.status === 'running' || progress.status === 'retrying') &&
    progress.etaState === 'ready' &&
    typeof etaSeconds === 'number' &&
    Number.isFinite(etaSeconds);
  const isEstimating =
    (progress.status === 'running' || progress.status === 'retrying') && progress.etaState === 'estimating';
  const codecLabel = progress.codec === 'copy' ? '视频直接封装' : progress.codec
    ? `${progress.codecKind === 'hardware' ? '硬件' : '软件'}编码 ${progress.codec}`
    : '';
  const pipeline = progress.activePipeline;
  // These labels deliberately come from the children that were started, not
  // from the capability probe or merely selected settings.
  const encoderBackendLabel = pipeline?.encoder || '';
  const decoderLabel = pipeline?.decoder || '';
  const sceneRendererLabel = pipeline?.sceneRenderer || '';
  const renderFps = Number(progress.renderFps);
  const renderFpsLabel = Number.isFinite(renderFps) && renderFps > 0 ? `${isMerge ? '处理' : '渲染'} ${renderFps.toFixed(renderFps >= 10 ? 1 : 2)} fps` : '';
  const realtimeFactor = Number(progress.realtimeFactor);
  const realtimeLabel = Number.isFinite(realtimeFactor) && realtimeFactor > 0 ? `${realtimeFactor.toFixed(2)}×实时` : '';
  const runningPhaseLabel = isMerge && phase === 'verify' && progress.stageLabel
    ? `${progress.stageLabel.replace(/^正在/, '')}${stageProgress?.total ? ` ${Math.round(percent)}%` : ''}`
    : phase === 'prepare'
    ? hasPercent ? `准备 ${Math.round(percent)}%` : '准备中'
    : phase === 'mux'
      ? hasPercent ? `${isMerge ? '拼接' : '封装'} ${Math.round(percent)}%` : isMerge ? '正在拼接' : '正在封装'
      : phase === 'verify'
        ? '正在验证输出'
        : hasPercent
          ? `${Math.round(percent)}%`
          : '处理中';
  const statusLabel =
    progress.status === 'completed'
      ? '完成'
      : progress.status === 'cancelled'
        ? '已取消'
      : progress.status === 'error'
        ? '失败'
        : progress.status === 'retrying'
          ? '等待重试'
          : progress.status === 'queued'
            ? '等待资源'
          : runningPhaseLabel;
  const primaryMessage = legacyMergeRender ? progress.stageLabel || progress.message
    : progress.message || (progress.outputPath ? filename(progress.outputPath) : '等待进度');
  const phaseTimingLabel = !running ? '' : stageProgress
    ? stageProgress.unit === 'bytes'
      ? `已读取 ${(stageProgress.completed / 1048576).toFixed(2)} / ${(stageProgress.total / 1048576).toFixed(2)} MB${stageProgress.eventCount != null ? ` · ${stageProgress.eventCount} 条弹幕` : ''}`
      : stageProgress.unit === 'files'
        ? `已复制 ${stageProgress.completed} / ${stageProgress.total} 个计划头像文件`
        : `已处理 ${stageProgress.completed} / ${stageProgress.total} 条头像记录（重复头像跳过）`
    : isMerge
    ? phase === 'render' || phase === 'mux'
      ? `${progress.batchCount ? '本组已处理' : '整体已处理'} ${formatCompactDuration(phaseCurrentTime)} / ${formatCompactDuration(phaseDuration)}`
      : phase === 'verify' ? progress.stageLabel || '检查合并结果与音画时间轴' : '检查分段媒体信息与可用空间'
    : phase === 'prepare' && progress.kind !== 'burn' && !pipeline ? ''
    : phase === 'prepare'
    ? phaseDuration > 0
      ? `正在预渲染纹理 ${Math.max(0, Math.floor(phaseCurrentTime))}/${Math.max(0, Math.floor(phaseDuration))}`
      : '正在预渲染纹理'
    : phase === 'render' && phaseDuration > 0
      ? `正在渲染 ${formatCompactDuration(phaseCurrentTime)} / ${formatCompactDuration(phaseDuration)}`
      : phase === 'mux'
        ? `正在封装 ${hasPercent ? `${Math.round(percent)}%` : ''}`.trim()
        : phase === 'verify'
          ? '正在验证输出'
          : '';
  const timingDetails = [
    phaseTimingLabel,
    hasEta ? `预计剩余 ${formatCompactDuration(etaSeconds || 0)}` : isEstimating && phase !== 'verify' ? '正在估算' : ''
  ].filter(Boolean);
  const stageFps = progress.stageFps;
  const isNativeNvmmPipeline = sceneRendererLabel.includes('CUDA Scene（NVMM）') || sceneRendererLabel.includes('CUDA Scene (NVMM)');
  const stageFpsLabel = stageFps
    ? isNativeNvmmPipeline
      ? [
          ['NVMM管线', stageFps.pipelineFps ?? stageFps.total],
          ['渲染', stageFps.scene]
        ].filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
          .map(([name, value]) => `${name} ${(value as number).toFixed((value as number) >= 10 ? 1 : 2)} fps`).join(' · ')
      : [
          ['解码', stageFps.decode], ['Scene', stageFps.scene], ['编码', stageFps.encode], ['总计', stageFps.total]
        ].filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
          .map(([name, value]) => `${name} ${(value as number).toFixed((value as number) >= 10 ? 1 : 2)} fps`).join(' · ')
    : '';
  const rateDetails = (isNativeNvmmPipeline
    ? [stageFpsLabel, realtimeLabel]
    : [stageFpsLabel, renderFpsLabel, realtimeLabel]
  ).filter(Boolean);
  const avatarDiagnostics = progress.avatarDiagnostics;
  const avatarDiagnosticsLabel = avatarDiagnostics
    ? `头像 ${avatarDiagnostics.prepared}/${avatarDiagnostics.requested}，通用回退 ${avatarDiagnostics.fallback}（无源 ${
        avatarDiagnostics.noAvatarSource
      }，下载 ${avatarDiagnostics.downloadFailed}，解码 ${avatarDiagnostics.decodeFailed}，裁切 ${avatarDiagnostics.cropFailed}）${
        avatarDiagnostics.firstError ? `；首条：${avatarDiagnostics.firstError.stderr}` : ''
      }`
    : '';
  const backendDetails = [
    pipeline ? (sceneRendererLabel || progress.avatarCompositeBackend || '')
      : !isMerge && running && phase === 'render' ? codecLabel || progress.encoderBackend : '',
    avatarDiagnosticsLabel,
    progress.fallbackReason ? `回退：${progress.fallbackReason}` : '',
    decoderLabel,
    encoderBackendLabel
  ].filter(Boolean);
  const fullProgressTitle = [primaryMessage, ...timingDetails, ...rateDetails, ...backendDetails].join(' · ');
  return (
    <div className={`job-progress ${progress.status}`}>
      <div className="job-progress-heading">
        <span title={progress.outputPath}>{isMerge && (progress.sourceCount || progress.sourcePaths?.length)
          ? `${progress.manual ? '手动合并' : '合并续录'} ${progress.sourceCount || progress.sourcePaths?.length} 段录像`
          : progress.label}</span>
        <strong>{statusLabel}</strong>
      </div>
      <div className={indeterminate ? 'job-progress-track indeterminate' : 'job-progress-track'}>
        <span style={indeterminate ? undefined : { width: `${percent}%` }} />
      </div>
      <div className="job-progress-details" title={fullProgressTitle || progress.outputPath || ''}>
        <span className="job-progress-message">{primaryMessage}</span>
        {isMerge && progress.mergeReason ? <span className="job-progress-meta">{progress.mergeReason}</span> : null}
        {isMerge && progress.batchCount ? <span className="job-progress-meta">分组 {progress.batchIndex}/{progress.batchCount} · {progress.batchLabel} · 各组保持原分辨率</span> : null}
        {timingDetails.length ? <span className="job-progress-meta">{timingDetails.join(' · ')}</span> : null}
        {rateDetails.length ? <span className="job-progress-meta">{rateDetails.join(' · ')}</span> : null}
        {backendDetails.length ? <span className="job-progress-meta backend">{backendDetails.join(' · ')}</span> : null}
      </div>
    </div>
  );
}

export type ToastItem = {
  id: number;
  title: string;
  message?: string;
  kind?: 'success' | 'warning' | 'error';
};

export function ToastHost({ toasts, onClose }: { toasts: ToastItem[]; onClose: (id: number) => void }) {
  if (!toasts.length) {
    return null;
  }
  return (
    <div className="toast-host" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div className={`toast-card ${toast.kind || 'success'}`} key={toast.id}>
          <div className="toast-copy">
            {toast.kind === 'error' || toast.kind === 'warning' ? <CircleAlert size={19} /> : <CheckCircle2 size={19} />}
            <div>
              <strong>{toast.title}</strong>
              {toast.message ? <span>{toast.message}</span> : null}
            </div>
          </div>
          <button className="toast-close" type="button" title="关闭" onClick={() => onClose(toast.id)}>
            <X size={16} />
          </button>
          <span className="toast-timer" />
        </div>
      ))}
    </div>
  );
}

export function updateTitle(status: AppState['update']['status']) {
  if (status === 'available') return '有新版本';
  if (status === 'queued') return '更新已排队';
  if (status === 'checking') return '正在检查更新';
  if (status === 'downloading') return '正在下载更新';
  if (status === 'ready') return '安装包已下载';
  if (status === 'applying') return '安装状态待确认';
  if (status === 'up-to-date') return '已是最新';
  if (status === 'blocked') return '暂不更新';
  if (status === 'error') return '更新失败';
  return '更新';
}

function formatCompactDuration(seconds: number) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}小时${String(minutes).padStart(2, '0')}分`;
  }
  if (minutes > 0) {
    return `${minutes}分${String(secs).padStart(2, '0')}秒`;
  }
  return `${secs}秒`;
}

export function PageHeader({
  title,
  subtitle,
  actions
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className="workspace-header">
      <div>
        <h2>{title}</h2>
        {subtitle ? <div className="workspace-description">{subtitle}</div> : null}
      </div>
      {actions ? <div className="header-actions">{actions}</div> : null}
    </header>
  );
}

export function HelpBox({
  title,
  children,
  tone = 'default'
}: {
  title?: string;
  children: React.ReactNode;
  tone?: 'default' | 'success' | 'warning';
}) {
  return (
    <section className={`help-box ${tone}`}>
      {title ? <strong>{title}</strong> : null}
      <div>{children}</div>
    </section>
  );
}

export function StepList({ steps }: { steps: Array<{ title: string; body: string }> }) {
  return (
    <ol className="step-list">
      {steps.map((step) => (
        <li key={step.title}>
          <strong>{step.title}</strong>
          <span>{step.body}</span>
        </li>
      ))}
    </ol>
  );
}

export function TipLine({ children }: { children: React.ReactNode }) {
  return <p className="tip-line">{children}</p>;
}

export function SettingPanel({
  title,
  icon,
  className = '',
  children
}: {
  title: string;
  icon: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`inspector-card settings-panel ${className}`}>
      <div className="card-heading">
        <div className="section-title">
          {icon}
          <span>{title}</span>
        </div>
      </div>
      {children}
    </section>
  );
}

export function Toggle({
  label,
  checked,
  disabled,
  onChange
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="toggle-row">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

export function PathLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="path-line">
      <span>{label}</span>
      <p title={value}>{value || '-'}</p>
    </div>
  );
}

export function Metric({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="metric">
      {icon}
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function BigMetric({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="big-metric">
      {icon}
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function LogRow({ entry }: { entry: LogEntry }) {
  return (
    <div className={`log-row ${entry.level}`}>
      <span>{formatClock(entry.time)}</span>
      <p>{entry.message}</p>
    </div>
  );
}
