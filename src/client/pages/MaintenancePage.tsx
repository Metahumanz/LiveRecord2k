import { useRef, useState } from 'react';
import { Clock3, Cpu, Download, FolderOpen, HardDrive, Power, RefreshCw, Trash2, Upload } from 'lucide-react';
import { recorder } from '../recorderClient';
import { PageHeader, PathLine, SettingPanel, Toggle, UpdateProgress } from '../components/common';
import type { AppSettings, AppState, CapabilityStage, CleanupScanResult } from '../types';
import {
  ffmpegCodecSummary,
  formatFileSize,
  getSettingsImportChanges,
  parseChangelog,
  parseSettingsImport,
  pickSettings,
  settingsExportStamp,
  videoAdapterSummary
} from '../utils';
import changelogText from '../../../CHANGELOG.md?raw';

const changelogEntries = parseChangelog(changelogText);

function capabilityStageStatus(stage: CapabilityStage) {
  switch (stage.status) {
    case 'passed':
      return '通过';
    case 'failed':
      return '失败';
    case 'skipped':
      return '跳过';
    default:
      return '等待';
  }
}

export function MaintenancePage({
  state,
  settingsDraft,
  busy,
  run,
  updateSettingsDraft,
  applyRuntimeSettings,
  runtimeConfigDirty,
  settingsSaveStatus,
  settingsSaveError,
  retrySettingsSave,
  dirtyFields,
  applyImportedSettings,
  scanMergedResiduals
}: {
  state: AppState;
  settingsDraft: AppSettings;
  busy: Set<string>;
  run: <T>(key: string, action: () => Promise<T>) => Promise<boolean>;
  updateSettingsDraft: (
    settings: Partial<AppSettings>,
    options?: { saveMode?: 'immediate' | 'debounced' | 'commit' }
  ) => void;
  applyRuntimeSettings: () => Promise<boolean>;
  runtimeConfigDirty: boolean;
  settingsSaveStatus: 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
  settingsSaveError: string;
  retrySettingsSave: () => void;
  dirtyFields: Set<keyof AppSettings>;
  applyImportedSettings: (settings: Partial<AppSettings>) => Promise<boolean>;
  scanMergedResiduals: () => Promise<CleanupScanResult | null>;
}) {
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [importReview, setImportReview] = useState<{
    settings: Partial<AppSettings>;
    changes: ReturnType<typeof getSettingsImportChanges>;
  } | null>(null);
  const [cleanupScan, setCleanupScan] = useState<CleanupScanResult | null>(null);
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);
  const isLinux = state.platform === 'linux';
  const isMac = state.platform === 'darwin';
  const canOpenServerPath = state.uiCapabilities?.openServerPath ?? !isLinux;
  const canShutdownService = state.uiCapabilities?.serviceShutdown ?? !isLinux;
  const hasActiveJobs = Boolean(state.update.activeJobs);
  const currentCodec = state.ffmpegCapabilities?.burnCodecs.find((codec) => codec.value === state.settings.burnCodec);
  const unavailableCodecText = (state.ffmpegCapabilities?.unavailableBurnCodecs || [])
    .filter((codec) => codec.kind === 'hardware')
    .map((codec) => `${codec.label}：${codec.reason || '不可用'}`)
    .join('；');
  const jetsonBurnTests = Object.values(state.ffmpegCapabilities?.jetsonBurnTests || {});
  const desktopCuda = state.ffmpegCapabilities?.desktopCuda;
  const accelerationDiagnostics = state.diagnostics?.acceleration;

  async function copyDiagnostics() {
    const text = JSON.stringify(state.diagnostics || {}, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
      setDiagnosticCopied(true);
      window.setTimeout(() => setDiagnosticCopied(false), 1800);
    } catch {
      window.alert('复制诊断信息失败，请手动打开状态信息。');
    }
  }

  function updateSetting(nextSettings: Partial<AppSettings>, saveMode: 'immediate' | 'debounced' | 'commit' = 'immediate') {
    updateSettingsDraft(nextSettings, { saveMode });
  }

  function exportSettings() {
    if (
      settingsDraft.cookie.trim() &&
      !window.confirm('导出的配置包含登录凭证 Cookie，请妥善保管。继续导出？')
    ) {
      return;
    }
    const payload = {
      app: 'BiliRecord2K',
      type: 'settings',
      version: state.version,
      exportedAt: new Date().toISOString(),
      settings: pickSettings(settingsDraft)
    };
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `bili-record-2k-settings-${settingsExportStamp()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(url), 0);
  }

  async function importSettings(file?: File) {
    if (!file) {
      return;
    }
    try {
      const importedSettings = parseSettingsImport(await file.text());
      const changes = getSettingsImportChanges(settingsDraft, importedSettings);
      if (!changes.length) {
        window.alert('导入文件中的设置与当前配置相同，无需应用。');
        return;
      }
      setImportReview({ settings: importedSettings, changes });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '导入配置失败。');
    }
  }

  async function confirmImportSettings() {
    if (!importReview) return;
    const applied = await applyImportedSettings(importReview.settings);
    if (applied) setImportReview(null);
  }

  async function scanCleanupCandidates() {
    const scan = await scanMergedResiduals();
    if (scan) setCleanupScan(scan);
  }

  async function confirmCleanup() {
    if (!cleanupScan) return;
    const completed = await run('cleanup-merged', () => recorder.applyMergedResidualCleanup(cleanupScan.scanId));
    if (completed) setCleanupScan(null);
  }

  return (
    <>
      <PageHeader
        title="软件维护"
        subtitle={isLinux
          ? '备份配置、管理更新，并查看 Linux 服务、路径和编码信息。普通设置会自动保存，运行配置需统一应用。'
          : '备份配置、检查更新、查看运行信息，以及需要时重启或退出后台服务。普通设置会自动保存，运行配置需统一应用。'}
        actions={
          <div className={`inline-status ${settingsSaveStatus === 'error' ? 'error' : ''}`} aria-live="polite">
            {settingsSaveStatus === 'error' ? (
              <button
                className="link-button"
                type="button"
                onClick={() => {
                  if (runtimeConfigDirty) {
                    void applyRuntimeSettings();
                    return;
                  }
                  retrySettingsSave();
                }}
              >
                保存失败 · 重试{settingsSaveError ? `：${settingsSaveError}` : ''}
              </button>
            ) : settingsSaveStatus === 'saving' ? (
              `保存中${dirtyFields.size ? `（${dirtyFields.size} 项）` : ''}`
            ) : settingsSaveStatus === 'dirty' ? (
              `待保存${dirtyFields.size ? `（${dirtyFields.size} 项）` : ''}`
            ) : settingsSaveStatus === 'saved' ? (
              '已保存'
            ) : (
              '修改后自动保存'
            )}
          </div>
        }
      />

      <section className="maintenance-page-grid">
        <SettingPanel title="配置备份" icon={<HardDrive size={18} />} className="maintenance-panel-backup">
          <input
            ref={importInputRef}
            className="file-input-hidden"
            type="file"
            accept="application/json,.json"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              void importSettings(file);
            }}
          />
          <p className="panel-intro">导出文件会包含登录凭证 Cookie，只建议保存在自己的电脑里。</p>
          <div className="split-buttons">
            <button className="wide-button fill" type="button" onClick={exportSettings}>
              <Download size={18} />
              导出配置
            </button>
            <button
              className="wide-button fill primary"
              type="button"
              disabled={busy.has('import-settings')}
              onClick={() => importInputRef.current?.click()}
            >
              <Upload size={18} />
              导入配置
            </button>
          </div>
          {importReview ? (
            <div className="maintenance-section import-review" aria-live="polite">
              <h3>确认导入变更</h3>
              <p className="field-help">高风险项会影响登录、文件位置、自动处理或网络监听。单个直播间的自动录制开关不会由设置文件修改。</p>
              <div className="import-change-list">
                {importReview.changes.map((change) => (
                  <div key={change.key} className={change.highRisk ? 'import-change high-risk' : 'import-change'}>
                    <strong>{change.label}</strong>
                    {change.highRisk ? <span className="badge hot">高风险</span> : null}
                    <span>{change.previous} → {change.next}</span>
                  </div>
                ))}
              </div>
              <div className="split-buttons">
                <button className="wide-button fill" type="button" onClick={() => setImportReview(null)}>
                  取消
                </button>
                <button
                  className="wide-button fill primary"
                  type="button"
                  disabled={busy.has('save-settings')}
                  onClick={() => void confirmImportSettings()}
                >
                  确认应用 {importReview.changes.length} 项变更
                </button>
              </div>
            </div>
          ) : null}
          <div className="maintenance-section">
            <h3>录像清理</h3>
            <button
              className="wide-button fill"
              type="button"
              disabled={busy.has('cleanup-scan')}
              onClick={() => void scanCleanupCandidates()}
            >
              <Trash2 size={18} />
              扫描可清理的合并分段残留
            </button>
            {cleanupScan ? (
              <div className="cleanup-review" aria-live="polite">
                <p className="field-help">
                  发现 {cleanupScan.fileCount} 个文件 / {formatFileSize(cleanupScan.totalBytes)}，涉及 {cleanupScan.groupCount} 组记录。
                  {cleanupScan.skippedGroupCount ? ` ${cleanupScan.skippedGroupCount} 组无法安全扫描，已跳过。` : ''}
                  {cleanupScan.truncated ? ' metadata 扫描达到安全上限，未扫描的目录不会被清理。' : ''}
                </p>
                <div className="import-change-list">
                  {cleanupScan.items.map((item) => (
                    <div key={item.path} className="import-change">
                      <strong>{item.type}</strong>
                      <span>{item.path} · {formatFileSize(item.sizeBytes)}</span>
                    </div>
                  ))}
                </div>
                {cleanupScan.omittedCount ? <p className="field-help">另有 {cleanupScan.omittedCount} 个文件未展开显示。</p> : null}
                <div className="split-buttons">
                  <button className="wide-button fill" type="button" onClick={() => setCleanupScan(null)}>
                    取消
                  </button>
                  <button
                    className="wide-button fill danger"
                    type="button"
                    disabled={busy.has('cleanup-merged') || cleanupScan.fileCount === 0}
                    onClick={() => void confirmCleanup()}
                  >
                    确认清理 {cleanupScan.fileCount} 个文件
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </SettingPanel>

        <SettingPanel title="版本更新" icon={<RefreshCw size={18} />} className="maintenance-panel-update">
          <PathLine label="当前版本" value={state.version || '-'} />
          <PathLine label="最新版本" value={state.update.latestVersion || '尚未检查'} />
          <PathLine label="更新状态" value={state.update.message || '尚未检查更新'} />
          <UpdateProgress update={state.update} />
          {state.platform === 'linux' || state.update.macosManaged ? (
            <div className="toggle-list">
              <Toggle
                label="自动更新（每 6 小时检查，任务结束后安装）"
                checked={settingsDraft.autoUpdateEnabled}
                onChange={(checked) => updateSetting({ autoUpdateEnabled: checked })}
              />
            </div>
          ) : null}
          {state.update.msixManaged ? (
            <p className="field-help">MSIX 版本由 Windows App Installer 在后台或后续启动时更新，此处无需下载安装包。</p>
          ) : null}
          <div className="split-buttons">
            <button
              className="wide-button fill"
              type="button"
              disabled={busy.has('update-check') ||
                (state.update.macosManaged && ['downloading', 'applying'].includes(state.update.status))}
              onClick={() => run('update-check', recorder.checkUpdate)}
            >
              <RefreshCw size={18} />
              检查更新
            </button>
            {!state.update.msixManaged ? (
              <button
                className="wide-button fill"
                type="button"
                disabled={
                  busy.has('update-apply') ||
                  ['checking', 'queued', 'downloading', 'ready', 'applying'].includes(state.update.status)
                }
                onClick={() => run('update-apply', recorder.applyUpdate)}
              >
                <Download size={18} />
                {state.update.autoApplySupported ? '自动安装更新' : '下载更新包'}
              </button>
            ) : null}
            {!state.update.msixManaged && (state.update.status === 'available' || state.update.status === 'blocked') && hasActiveJobs ? (
              <button
                className="wide-button fill active"
                type="button"
                disabled={busy.has('update-queue')}
                onClick={() => run('update-queue', recorder.queueUpdate)}
              >
                <Clock3 size={18} />
                结束后更新
              </button>
            ) : null}
          </div>
          {state.update.packagePath && canOpenServerPath ? (
            <button
              className="wide-button fill"
              type="button"
              onClick={() => run('open-update-package', () => recorder.openPathDir(state.update.packagePath || ''))}
            >
              <FolderOpen size={18} />
              打开下载目录
            </button>
          ) : null}
          <details className="changelog-box">
            <summary>更新日志</summary>
            <div className="changelog-list">
              {changelogEntries.map((entry) => (
                <article key={entry.version}>
                  <h4>{entry.version}</h4>
                  <ul>
                    {entry.items.map((item, index) => (
                      <li key={`${entry.version}-${index}`}>{item}</li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
          </details>
        </SettingPanel>

        <SettingPanel title="运行信息" icon={<HardDrive size={18} />} className="maintenance-panel-runtime">
          <div className="settings-grid">
            <label className="field">
              <span>监听地址（重启生效）</span>
              <select
                value={settingsDraft.serverHost}
                onChange={(event) =>
                  updateSetting({
                    serverHost: event.target.value as AppSettings['serverHost']
                  }, 'commit')
                }
              >
                <option value="127.0.0.1">仅本机 127.0.0.1</option>
                <option value="0.0.0.0">外部网络 0.0.0.0</option>
              </select>
              <p className="field-help">只有直接连接 127.0.0.1/localhost 的本机页面免登录；局域网、公网和反向代理入口始终要求鉴权。</p>
            </label>
            <label className="field">
              <span>服务端口（重启生效）</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={settingsDraft.serverPort}
                onChange={(event) => updateSetting({ serverPort: Number(event.target.value) }, 'commit')}
              />
              <p className="field-help">端口只在保存并重启后台服务后生效。</p>
            </label>
            <label className="field">
              <span>远程访问用户名</span>
              <input
                value={settingsDraft.accessUsername}
                maxLength={64}
                autoComplete="username"
                onChange={(event) => updateSetting({ accessUsername: event.target.value }, 'commit')}
              />
              <p className="field-help">默认 admin；只用于 WebUI 远程管理登录。</p>
            </label>
            <label className="field">
              <span>设置新的远程访问密码</span>
              <input
                type="password"
                minLength={8}
                value={settingsDraft.accessPassword}
                autoComplete="new-password"
                placeholder={settingsDraft.accessAuthConfigured ? '已配置；留空表示不修改' : '至少 8 个字符'}
                onChange={(event) => updateSetting({ accessPassword: event.target.value }, 'commit')}
              />
              <p className="field-help">密码只提交一次，服务端使用 scrypt 加盐哈希保存，不会回传明文。</p>
            </label>
            <label className="field">
              <span>可信反向代理（逗号分隔）</span>
              <input
                value={(settingsDraft.trustedProxies || []).join(', ')}
                placeholder="127.0.0.1, 10.0.0.10/32"
                onChange={(event) =>
                  updateSetting({
                    trustedProxies: event.target.value.split(/[\s,]+/).filter(Boolean)
                  }, 'commit')
                }
              />
              <p className="field-help">仅这些直连地址的 Forwarded/X-Forwarded-* 会被信任；配置不会让代理请求免登录。</p>
            </label>
            <label className="field">
              <span>更新源</span>
              <input
                value={settingsDraft.updateManifestUrl}
                onChange={(event) => updateSetting({ updateManifestUrl: event.target.value }, 'debounced')}
              />
            </label>
          </div>
          <div className="split-buttons">
            <button
              className="wide-button fill primary"
              type="button"
              disabled={busy.has('save-settings') || !runtimeConfigDirty}
              onClick={() => void applyRuntimeSettings()}
            >
              应用运行配置
            </button>
          </div>
          <p className="field-help">监听地址、端口、远程用户名、密码和可信代理会一起校验并保存；输入过程中不会向服务端提交。</p>
          <PathLine label="当前监听" value={`${state.currentHost || '127.0.0.1'}:${state.currentPort || ''}`} />
          <PathLine
            label="远程鉴权"
            value={state.access?.configured ? `已配置（用户 ${state.access.username}）` : '未配置'}
          />
          <PathLine label="当前端口" value={String(state.currentPort || '')} />
          <PathLine label="配置文件" value={state.storePath || ''} />
          <PathLine label="应用目录" value={state.appRoot || ''} />
          <PathLine label="网页目录" value={state.distRoot || ''} />
          <PathLine label="ffmpeg" value={state.ffmpegPath || ''} />
          {isMac ? (
            <PathLine label="媒体引擎" value={state.ffmpegCapabilities?.hwaccels.includes('videotoolbox') ? 'VideoToolbox' : '未探测到'} />
          ) : <PathLine label="显卡" value={videoAdapterSummary(state)} />}
          <PathLine label="可用编码" value={ffmpegCodecSummary(state)} />
          <PathLine
            label="当前弹幕编码"
            value={`${currentCodec?.kind === 'hardware' ? '硬件' : '软件'} ${state.settings.burnCodec}`}
          />
          <PathLine label="不可用硬编" value={unavailableCodecText || '无'} />
          <div className="capability-panel maintenance-section">
            <div className="capability-panel-header">
              <div>
                <h3>硬件加速能力</h3>
                <p className="field-help">这里显示当前设备实际通过的能力，不根据型号或驱动版本猜测。</p>
              </div>
              <button className="wide-button fill" type="button" onClick={() => void copyDiagnostics()}>
                {diagnosticCopied ? '已复制' : '复制诊断信息'}
              </button>
            </div>
            {accelerationDiagnostics ? (
              <div className="capability-grid">
                {Object.values(accelerationDiagnostics.checks).map((item) => (
                  <div key={item.id} className={`capability-row ${item.ok ? 'ok' : 'error'}`}>
                    <span className="capability-label">{item.label}</span>
                    <strong>{item.ok ? '可用' : '不可用'}</strong>
                    {item.reason ? <span className="capability-detail">{item.reason}</span> : null}
                  </div>
                ))}
              </div>
            ) : <p className="field-help">能力汇总尚未完成。</p>}
            {state.diagnostics?.lastExportFailure ? (
              <p className="field-help">已保留最近一次导出失败诊断；报告已脱敏，不包含 Cookie、密码或完整直播地址。</p>
            ) : null}
          </div>
          {!isMac && desktopCuda ? (
            <div className={`maintenance-section ${desktopCuda.available ? '' : 'error'}`}>
              <h3>通用 NVIDIA CUDA 自检</h3>
              {desktopCuda.available ? (
                <p className="field-help">
                  已真实验证 {desktopCuda.decoder ? 'CUDA 硬解、' : ''}{desktopCuda.compositor || 'CUDA 合成'} 和 {desktopCuda.encoder || 'NVENC'}。
                  旧样式完整文字继续遵循 ASS 金标准；CUDA 用于硬编、头像和非文字图元，不会被误报为 Jetson NVMM。
                </p>
              ) : (
                <p className="field-help">未启用：{desktopCuda.reason || '尚未完成 CUDA 合成/NVENC 自检。'}</p>
              )}
            </div>
          ) : null}
          {jetsonBurnTests.length ? (
            <div className="maintenance-section">
              <h3>Jetson 端到端烧录自检</h3>
              <p className="field-help">每种 H.264/H.265 后端先以 CPU 解码、Scene Graph、真实字体、头像、0 秒和 1.019 秒前导跑完 I420 bridge、nvv4l2、最终 mux 与 ffprobe；硬解仅作为额外加速验证，失败不阻断 CPU 烧录链。</p>
              {jetsonBurnTests.map((probe) => (
                <div key={probe.codec} className={`inline-status ${probe.ok ? '' : 'error'}`} title={probe.reason || ''}>
                  <strong>{probe.codec}：{probe.ok ? '烧录可用' : '不可用'}</strong>
                  {Object.entries(probe.stages || {}).map(([key, stage]) => (
                    <span key={key} title={stage.message}>{stage.label}：{capabilityStageStatus(stage)}</span>
                  ))}
                  {probe.reason ? <span>详情：{probe.reason}</span> : null}
                </div>
              ))}
            </div>
          ) : null}
          <div className="maintenance-section">
            <h3>硬件加速自检</h3>
            <p className="field-help">{isMac
              ? '验证所选的 VideoToolbox 编码器。上面的能力列表显示各格式的硬件解码探测结果。'
              : '验证当前编码后端与头像合成。Jetson 会重跑完整 FFmpeg → I420 → nvv4l2 → mux → ffprobe 链路；不会写入录像目录。'}</p>
            <button
              className="wide-button fill"
              type="button"
              disabled={busy.has('hardware-self-test') || state.hardwareSelfTest?.status === 'running' || hasActiveJobs}
              onClick={() => run('hardware-self-test', recorder.runHardwareAccelerationSelfTest)}
            >
              <Cpu size={18} />
              {state.hardwareSelfTest?.status === 'running' ? '硬件加速自检中…' : '运行硬件加速自检'}
            </button>
            {state.hardwareSelfTest ? (
              <div className={`inline-status ${['failed', 'unavailable'].includes(state.hardwareSelfTest.status) ? 'error' : ''}`} aria-live="polite">
                <strong>{state.hardwareSelfTest.message}</strong>
                <span>编码：{state.hardwareSelfTest.codec || '-'} · {state.hardwareSelfTest.encoderBackend || '-'}</span>
                <span>解码：{state.hardwareSelfTest.decoderBackend || '-'}</span>
                <span>头像合成：{state.hardwareSelfTest.avatarCompositeBackend || '-'}</span>
                {Object.entries(state.hardwareSelfTest.stages || {}).map(([key, stage]) => (
                  <span key={key} title={stage.message}>{stage.label}：{capabilityStageStatus(stage)}</span>
                ))}
                {state.hardwareSelfTest.fallbackReason ? <span>回退原因：{state.hardwareSelfTest.fallbackReason}</span> : null}
              </div>
            ) : null}
          </div>
          <PathLine label="更新日志" value={state.update.updateLogPath || ''} />
          <PathLine label="状态文件" value={state.update.statusPath || ''} />
          <PathLine label="下载文件" value={state.update.packagePath || ''} />
          {isLinux ? (
            <p className="panel-intro">
              Linux 安装版由 systemd 管理。需要重启、停止或查看日志时，请在 SSH 中使用
              {' '}<code>sudo systemctl restart bili-record-2k</code>、
              {' '}<code>sudo systemctl stop bili-record-2k</code> 和
              {' '}<code>journalctl -u bili-record-2k -f</code>。
            </p>
          ) : null}
          <div className="split-buttons">
            {state.access?.required && state.access.authenticated ? (
              <form method="post" action="/api/access/logout">
                <button className="wide-button fill" type="submit">
                  退出远程登录
                </button>
              </form>
            ) : null}
            {canOpenServerPath ? (
              <button
                className="wide-button fill"
                type="button"
                onClick={() => run('open-config', recorder.openConfigDir)}
              >
                <FolderOpen size={18} />
                打开配置目录
              </button>
            ) : null}
            {canShutdownService ? (
              <button
                className="wide-button fill danger"
                type="button"
                disabled={busy.has('shutdown')}
                onClick={() => {
                  const message = hasActiveJobs
                    ? '当前有录制、合并、烧录、导出或预览任务；退出会先进入收尾流程，确定继续？'
                    : '确定退出后台服务？';
                  if (window.confirm(message)) {
                    run('shutdown', recorder.shutdown);
                  }
                }}
              >
                <Power size={18} />
                退出后台服务
              </button>
            ) : null}
          </div>
        </SettingPanel>
      </section>
    </>
  );
}
