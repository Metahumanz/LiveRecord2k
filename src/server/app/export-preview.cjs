'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { runBounded } = require('../shared/bounded-work.cjs');
const { createPreviewHlsArgs, getNativeSoftwareDecoder } = require('../recording/ffmpeg.cjs');
const { assertDiskSpace, mediaPathKey, mediaSourceSnapshot, verifyMediaSource } = require('../recording/media-safety.cjs');
const {
  compactLogLine, createFfmpegJobProgress, finishFfmpegJobProgress, probeMediaFileInfo,
  requestFfmpegStop, runFfmpegJob, updateFfmpegJobProgress
} = require('../shared/helpers.cjs');

const isActive = progress => ['queued', 'running'].includes(progress?.status);
const CAPTURE_CACHE_ID = /^[a-f0-9]{32}-capture$/;
const WORK_DIRECTORY = /^[a-f0-9]{32}(?:-capture)?\.work-[a-zA-Z0-9]{6}$/;
const CAPTURE_IDLE_MS = 10 * 60_000;

async function hasCompletePlaylist(directory) {
  try {
    const playlist = await fs.readFile(path.join(directory, 'index.m3u8'), 'utf8');
    const lines = playlist.trim().split(/\r?\n/);
    if (lines[0] !== '#EXTM3U' || lines.at(-1) !== '#EXT-X-ENDLIST') return false;
    const segments = lines.filter(line => line && !line.startsWith('#'));
    if (!segments.length || !segments.every(name => /^segment_\d+\.ts$/.test(name))) return false;
    let complete = true;
    await runBounded(segments, 8, async name => {
      if (!complete) return;
      const stat = await fs.lstat(path.join(directory, name));
      if (!stat.isFile() || !stat.size) complete = false;
    });
    return complete;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function removePreviewDirectory(directory, { skipUnknown = false } = {}) {
  const stat = await fs.lstat(directory).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return false;
  const entries = stat.isDirectory() ? await fs.readdir(directory, { withFileTypes: true }) : null;
  if (skipUnknown && !entries?.length) return false;
  if (!entries || entries.some(entry => !entry.isFile() || !/^(?:index\.m3u8|segment_\d+\.ts)(?:\.tmp)?$/.test(entry.name))) {
    if (skipUnknown) return false;
    throw new Error('缓存目录内有非预览文件，已保留。');
  }
  // A recording or a new subdirectory may appear after readdir. Never
  // recursively remove unknown files added while a migration is running.
  await runBounded(entries, 8, entry => fs.unlink(path.join(directory, entry.name)));
  await fs.rmdir(directory);
  return true;
}

// There is one compatibility preview per service. A pending request owns only
// the probe phase. Once queued, a job is identified by its progress object so
// old callbacks cannot publish over or stop the next preview.
class ExportPreviewService {
  constructor(owner, { businessError, isFfmpegHardwareDecodeError, cacheVersion }) {
    this.owner = owner;
    this.businessError = businessError;
    this.isFfmpegHardwareDecodeError = isFfmpegHardwareDecodeError;
    this.cacheVersion = cacheVersion;
    this.pendingRequest = null;
    this.captureActivity = new Map();
    this.removals = new Map();
    this.createdAt = Date.now();
  }

  // Each refresh of a growing recording can occupy as much disk as the
  // recording itself. Keep snapshots still in use by other players alive.
  touchCapture(id, now = Date.now()) {
    if (!CAPTURE_CACHE_ID.test(id) || this.owner.draining) return;
    this.captureActivity.set(id, now);
    if (!this.expiryTimer) {
      this.expiryTimer = setInterval(() => this.expireCaptures(), 60_000);
      this.expiryTimer.unref?.();
    }
  }

  async expireCaptures(now = Date.now()) {
    const owner = this.owner;
    const pending = [];
    for (const [id, lastRead] of this.captureActivity) {
      if (now - lastRead < CAPTURE_IDLE_MS) continue;
      if (owner.exportPreview?.id === id) {
        if (isActive(owner.exportPreviewProgress)) continue;
        owner.exportPreview = null;
        owner.markMediaJobDirty();
      }
      this.captureActivity.delete(id);
      pending.push(this.removeTemporaryCache(id));
    }
    if (!this.captureActivity.size) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    await Promise.all(pending);
  }

  removeTemporaryCache(id) {
    if (!CAPTURE_CACHE_ID.test(id) && !WORK_DIRECTORY.test(id)) return;
    if (this.removals.has(id)) return this.removals.get(id);
    const directory = path.join(this.owner.previewCacheDir, id);
    const removal = removePreviewDirectory(directory).catch(error => {
      this.owner.log('warn', '临时预览缓存清理失败：' + error.message);
    }).finally(() => this.removals.delete(id));
    this.removals.set(id, removal);
    return removal;
  }

  async recoverTemporaryCaches() {
    // Only after binding the service port. A second launch must not disturb
    // a running instance's HLS output. Leave completed file previews intact.
    const entries = await fs.readdir(this.owner.previewCacheDir, { withFileTypes: true });
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || (!CAPTURE_CACHE_ID.test(id) && !WORK_DIRECTORY.test(id))) continue;
      const stat = await fs.stat(path.join(this.owner.previewCacheDir, id)).catch(() => null);
      if (stat && stat.mtimeMs < this.createdAt && !this.captureActivity.has(id) && this.owner.exportPreview?.id !== id) {
        await this.removeTemporaryCache(id);
      }
    }
  }

  stopCapture(session) {
    if (this.pendingRequest?.capture === session) this.pendingRequest = null;
    const preview = this.owner.exportPreview;
    if (session.capturePath && preview?.sourcePath && CAPTURE_CACHE_ID.test(preview.id) &&
        mediaPathKey(preview.sourcePath) === mediaPathKey(session.capturePath)) {
      this.cancelCurrent(true);
    }
  }

  async start(options = {}) {
    const owner = this.owner;
    const requestedPath = String(options.cleanPath || options.path || '').trim();
    if (!requestedPath) throw this.businessError('INVALID_PREVIEW_REQUEST', '请选择要预览的视频文件。', 400);
    const sourcePath = path.resolve(requestedPath);
    if (owner.manualCleanupSourcePaths.has(mediaPathKey(sourcePath))) {
      throw this.businessError('MERGE_SOURCE_CLEANUP_PENDING', '所选文件正在清理，请使用合并成片。', 409);
    }
    const capture = [...owner.recordingSessions.values()].find(session =>
      !session.finished && session.capturePath && path.relative(sourcePath, path.resolve(session.capturePath)) === '');
    if (!capture && !owner.isKnownMediaPath(sourcePath)) {
      throw this.businessError('INVALID_PREVIEW_REQUEST', '视频路径不在录像库或输出目录内。', 400);
    }

    const request = { sourcePath, capture };
    this.pendingRequest = request;
    const checkRequest = () => {
      if (this.pendingRequest !== request || owner.draining) {
        throw this.businessError('PREVIEW_CANCELLED', '兼容预览已取消或切换到其他文件。', 409);
      }
    };
    try {
      if (owner.previewCacheReady) {
        await owner.previewCacheReady;
        checkRequest();
      }
      const stat = await fs.stat(sourcePath).catch(() => null);
      checkRequest();
      if (!stat?.isFile()) throw this.businessError('RECORDING_NOT_FOUND', '视频文件不存在。', 404);
      if (!stat.size) throw this.businessError('PREVIEW_NOT_READY', '录像尚未写入视频帧，请稍后再试。', 409);
      const snapshot = mediaSourceSnapshot(sourcePath, stat);
      const id = owner.createFileCacheId(sourcePath, stat, this.cacheVersion) + (capture ? '-capture' : '');
      if (this.removals.has(id)) {
        await this.removals.get(id);
        checkRequest();
      }
      if (this.captureActivity.has(id)) this.touchCapture(id);
      const previewDir = path.join(owner.previewCacheDir, id);
      const previewUrl = '/api/export/preview/' + id + '/index.m3u8';
      const result = { ok: true, id, previewUrl };
      if (isActive(owner.exportPreviewProgress) && owner.exportPreview?.id === id) {
        const progress = owner.exportPreviewProgress;
        return { ...result, jobId: progress.id, ready: false, cached: false, progress: { ...progress } };
      }

      const cached = await hasCompletePlaylist(previewDir);
      if (cached) await verifyMediaSource(snapshot, { allowGrowth: Boolean(capture) });
      checkRequest();
      this.cancelCurrent(true);
      if (cached) {
        if (capture) this.touchCapture(id);
        owner.exportPreviewProgress = null;
        owner.exportPreview = { id, sourcePath, previewUrl, status: 'ready', ready: true, cached: true, updatedAt: Date.now() };
        owner.log('info', '已复用兼容预览缓存：' + path.basename(sourcePath));
        owner.markMediaJobDirty();
        return { ...result, ready: true, cached: true };
      }

      const info = await probeMediaFileInfo(owner.ffmpegPath, sourcePath);
      checkRequest();
      if (!info.videoInfo) throw this.businessError('PREVIEW_NOT_READY', '尚未检测到可预览的视频帧，请稍后再试。', 409);
      const durationSec = capture ? owner.getSessionMediaDurationSec(capture) || info.durationSec
        : await owner.resolveRecordingDuration({ cleanPath: sourcePath }, info).catch(() => info.durationSec || 0);
      // H.264 is already playable in HLS. Copying the growing capture avoids
      // waiting for a CPU encoder slot until after the MKV has been removed.
      const copyVideo = Boolean(capture && getNativeSoftwareDecoder(info.videoInfo) === 'h264' && info.videoInfo.bitDepth === 8);
      if (!copyVideo) await owner.waitForRuntimeCapabilities();
      checkRequest();
      const codec = copyVideo ? 'copy' : owner.getPreviewCodec();
      if (!copyVideo) owner.requireAvailableBurnCodec(codec, '兼容预览');
      const codecKind = copyVideo ? undefined : owner.getBurnCodecInfo(codec).kind;
      const decoder = copyVideo ? { value: '', label: '直接封装', codec: info.videoInfo.codec }
        : owner.getHardwareDecoder(info.videoInfo, codec);
      const resources = copyVideo ? { resources: ['diskRead', 'diskWrite'] }
        : owner.getTranscodeResourcePlan(codec, info.videoInfo, { lightweight: true });
      if (capture && codecKind === 'software' &&
          owner.mediaJobs.snapshot().some(job => job.type === 'recording')) {
        throw this.businessError('PREVIEW_RECORDING_BUSY',
          '当前临时录像需要转码。录制期间没有可用的 H.264 硬件编码器，请先预览直播流，或在录制完成后预览成片。', 409);
      }
      const progress = createFfmpegJobProgress({
        kind: 'preview', label: '生成兼容预览：' + path.basename(sourcePath), outputPath: sourcePath, durationSec,
        codec, codecKind, decoder: decoder.value, decoderKind: decoder.kind, decoderLabel: decoder.label
      });
      progress.status = 'queued';
      progress.message = '兼容预览已排队，等待媒体资源';
      clearTimeout(owner.exportPreviewClearTimer);
      owner.exportPreviewProgress = progress;
      owner.exportPreview = { id, sourcePath, previewUrl, status: 'queued', ready: false, cached: false, updatedAt: Date.now() };
      owner.markMediaJobDirty();
      owner.log('info', '兼容预览已加入队列：' + path.basename(sourcePath) + (copyVideo ? '（H.264 直接封装）' : '（' + codec + '）'));
      void this.generate({ progress, resources, decoder, codec, copyVideo, previewDir, snapshot, capture, durationSec });
      return { ...result, jobId: progress.id, ready: false, cached: false, progress: { ...progress } };
    } finally {
      if (this.pendingRequest === request) this.pendingRequest = null;
    }
  }

  async generate({ progress, resources, decoder, codec, copyVideo, previewDir, snapshot, capture, durationSec }) {
    const owner = this.owner;
    const sourcePath = snapshot.filePath;
    const checkSource = () => verifyMediaSource(snapshot, { allowGrowth: Boolean(capture) });
    const current = () => owner.exportPreviewProgress === progress && isActive(progress);
    let lease;
    let workDir;
    try {
      lease = await owner.mediaJobs.acquire({
        id: progress.id, type: 'preview', ...resources,
        cancel: () => { if (current()) this.cancelCurrent(true); }
      });
      if (!current()) return;
      progress.status = 'running';
      progress.workStartedAt = progress.updatedAt = Date.now();
      progress.message = '正在生成兼容预览';
      Object.assign(owner.exportPreview, { status: 'running', updatedAt: Date.now() });
      owner.markMediaJobDirty();

      await fs.mkdir(owner.previewCacheDir, { recursive: true });
      await assertDiskSpace(owner.previewCacheDir, { estimatedBytes: copyVideo ? Math.ceil(snapshot.size * 1.1) : 0 });
      let activeDecoder = decoder;
      while (current()) {
        workDir = await fs.mkdtemp(previewDir + '.work-');
        await checkSource();
        if (!current()) return;
        const args = createPreviewHlsArgs({
          inputPath: sourcePath, playlistPath: path.join(workDir, 'index.m3u8'),
          segmentPattern: path.join(workDir, 'segment_%05d.ts'), codec, copyVideo,
          decoder: activeDecoder.value, sourceCodec: decoder.codec, duration: capture ? durationSec : 0
        });
        try {
          await runFfmpegJob(owner.ffmpegPath, args, line => {
            if (!current()) return;
            if (updateFfmpegJobProgress(progress, line)) owner.markMediaJobDirty();
            if (/error|failed|invalid/i.test(line)) owner.log('warn', '兼容预览：' + compactLogLine(line));
          }, { onChild: child => { owner.exportPreviewProcess = child; }, progressStallTimeoutMs: 90_000 });
          break;
        } catch (error) {
          if (!current()) return;
          if (activeDecoder.kind !== 'hardware' || !this.isFfmpegHardwareDecodeError(error)) throw error;
          owner.log('warn', '兼容预览硬件解码失败，改用 CPU 解码：' + compactLogLine(error.message));
          activeDecoder = { value: 'software', label: 'CPU', kind: 'software' };
          owner.setProgressDecoder(progress, activeDecoder, { reset: true, message: '正在使用兼容路径重新生成预览' });
          owner.markMediaJobDirty();
          await fs.rm(workDir, { recursive: true, force: true });
        } finally {
          if (owner.exportPreviewProgress === progress) owner.exportPreviewProcess = null;
        }
      }
      if (!current()) return;
      if (!(await hasCompletePlaylist(workDir))) throw new Error('兼容预览没有生成完整的 HLS 分片。');
      await checkSource();
      if (!current()) return;
      await removePreviewDirectory(previewDir);
      if (!current()) return;
      await fs.rename(workDir, previewDir);
      workDir = null;
      if (capture) this.touchCapture(path.basename(previewDir));
      if (!current()) return;
      finishFfmpegJobProgress(progress, 'completed', '兼容预览已生成');
      Object.assign(owner.exportPreview, { status: 'ready', ready: true, updatedAt: Date.now() });
      owner.log('success', '兼容预览已生成：' + path.basename(sourcePath));
    } catch (error) {
      if (!current()) return;
      finishFfmpegJobProgress(progress, 'error', '兼容预览失败：' + error.message);
      Object.assign(owner.exportPreview, { status: 'error', message: error.message, updatedAt: Date.now() });
      owner.log('error', '生成兼容预览失败：' + error.message);
    } finally {
      if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      lease?.release();
      if (owner.exportPreviewProgress === progress) {
        owner.exportPreviewProcess = null;
        owner.exportPreviewClearTimer = setTimeout(() => {
          if (owner.exportPreviewProgress !== progress) return;
          owner.exportPreviewProgress = null;
          owner.markMediaJobDirty();
        }, 5000);
        owner.exportPreviewClearTimer.unref?.();
        owner.markMediaJobDirty();
      }
    }
  }

  cancelCurrent(silent) {
    const owner = this.owner;
    const progress = owner.exportPreviewProgress;
    if (!isActive(progress)) return;
    const queued = progress.status === 'queued';
    const message = queued ? '已取消排队中的兼容预览' : '兼容预览已取消';
    // The manager may already have granted the lease before the await
    // continuation runs. Mark cancelled first to prevent reentrant cancel.
    finishFfmpegJobProgress(progress, 'cancelled', message);
    if (owner.exportPreview) Object.assign(owner.exportPreview, { status: 'cancelled', ready: false, message, updatedAt: Date.now() });
    if (queued) owner.mediaJobs.cancel(progress.id);
    if (owner.exportPreviewProcess) {
      requestFfmpegStop(owner.exportPreviewProcess, { graceful: false, timeoutMs: 1500 });
      owner.exportPreviewProcess = null;
    }
    if (!silent) owner.log('info', message + '。');
    owner.markMediaJobDirty();
  }

  cancel({ jobId, silent } = {}) {
    if (!jobId) this.pendingRequest = null;
    if (!jobId || this.owner.exportPreviewProgress?.id === jobId) this.cancelCurrent(silent);
    return this.owner.getState();
  }
}

module.exports = { ExportPreviewService, removePreviewDirectory };
