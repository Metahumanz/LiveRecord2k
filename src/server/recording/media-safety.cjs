'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { Transform, Writable } = require('node:stream');
const { runBounded } = require('../shared/bounded-work.cjs');

const DISK_WARNING_BYTES = 10 * 1024 * 1024 * 1024;
const DISK_HARD_MIN_BYTES = 2 * 1024 * 1024 * 1024;
const PUBLISH_BUFFER_BYTES = 1024 * 1024;
const publications = new Map();

function mediaPathKey(filePath) {
  const absolute = path.resolve(filePath);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function temporaryMediaPath(outputPath, extension = path.extname(outputPath)) {
  return path.join(path.dirname(outputPath), `.br2k-${crypto.randomUUID()}.tmp${extension}`);
}

async function writeJsonSidecar(outputPath, payload) {
  const temporaryPath = temporaryMediaPath(outputPath);
  try {
    await fsp.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o660, flag: 'wx' });
    await atomicReplaceFile(temporaryPath, outputPath);
    return outputPath;
  } finally {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

function mediaSourceSnapshot(filePath, stat) {
  return { filePath, size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
}

async function verifyMediaSource(snapshot, { allowGrowth = false } = {}) {
  if (!snapshot) return;
  const stat = await fsp.stat(snapshot.filePath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isFile() || stat.dev !== snapshot.dev || stat.ino !== snapshot.ino ||
      (allowGrowth ? stat.size < snapshot.size : stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs)) {
    throw Object.assign(new Error(`源文件已变化或被移走，已停止处理。请刷新后重试。${path.basename(snapshot.filePath)}`),
      { code: 'BR2K_MEDIA_SOURCE_CHANGED' });
  }
}

function atomicReplaceFile(temporaryPath, outputPath, options = {}) {
  return publishMediaFiles([{ temporaryPath, outputPath }], options);
}

// Reserve every destination before starting any I/O. A concurrent metadata
// write or overlapping merge waits for the whole set, even after a failure.
function publishMediaFiles(entries, options = {}) {
  const files = entries.map(({ temporaryPath, outputPath }) => {
    const source = path.resolve(temporaryPath);
    const output = path.resolve(outputPath);
    const id = crypto.randomUUID();
    return { source, output, publishPath: source,
      backup: path.join(path.dirname(output), `.br2k.previous-${id}`),
      partial: path.join(path.dirname(output), `.br2k.publishing-${id}`) };
  });
  const keys = new Set(files.map(file => mediaPathKey(file.output)));
  const sources = new Set(files.map(file => mediaPathKey(file.source)));
  if (!files.length || keys.size !== files.length || sources.size !== files.length ||
      [...sources].some(key => keys.has(key))) {
    return Promise.reject(new Error('临时输出和最终输出必须是互不重复的独立文件。'));
  }
  const previous = [...keys].map(key => publications.get(key)).filter(Boolean);
  const operation = Promise.allSettled(previous).then(() => replaceFilesNow(files, options));
  for (const key of keys) publications.set(key, operation);
  return operation.finally(() => {
    for (const key of keys) if (publications.get(key) === operation) publications.delete(key);
  });
}

async function copyVerified(source, partial, size, isCancelled) {
  const controller = new AbortController();
  const timer = setInterval(() => { if (isCancelled?.()) controller.abort(); }, 100);
  try {
    const expectedHash = crypto.createHash('sha256');
    const hashing = new Transform({ highWaterMark: PUBLISH_BUFFER_BYTES,
      transform(chunk, _encoding, callback) { expectedHash.update(chunk); callback(null, chunk); } });
    await pipeline(fs.createReadStream(source, { highWaterMark: PUBLISH_BUFFER_BYTES }), hashing,
      fs.createWriteStream(partial, { flags: 'wx', highWaterMark: PUBLISH_BUFFER_BYTES }), { signal: controller.signal });
    const persisted = await fsp.open(partial, 'r+');
    try { await persisted.sync(); } finally { await persisted.close(); }
    const actualHash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(partial, { highWaterMark: PUBLISH_BUFFER_BYTES }),
      new Writable({ highWaterMark: PUBLISH_BUFFER_BYTES, write(chunk, _encoding, callback) { actualHash.update(chunk); callback(); } }),
      { signal: controller.signal });
    if (expectedHash.digest('hex') !== actualHash.digest('hex') || (await fsp.stat(partial)).size !== size) {
      throw new Error('跨磁盘复制校验失败，已保留本地文件。请检查共享盘写入情况。');
    }
  } finally { clearInterval(timer); }
}

async function replaceFilesNow(files, { isCancelled, sources } = {}) {
  const throwIfCancelled = () => {
    if (isCancelled?.()) throw Object.assign(new Error('媒体发布已取消'), { code: 'BR2K_MEDIA_CANCELLED' });
  };
  try {
    // Finish all potentially slow cross-volume copies before moving any
    // previous version. Keep each original until the last rename succeeds.
    for (const file of files) {
      throwIfCancelled();
      const [source, destination] = await Promise.all([fsp.stat(file.source), fsp.stat(path.dirname(file.output))]);
      if (!source.isFile() || (await fsp.lstat(file.source)).isSymbolicLink()) {
        throw new Error('临时输出不是可安全发布的普通文件。');
      }
      if (source.dev !== destination.dev) {
        file.copyStarted = true;
        try { await copyVerified(file.source, file.partial, source.size, isCancelled); }
        catch (error) { throwIfCancelled(); throw error; }
        file.publishPath = file.partial;
      }
    }
    if (sources?.length) await runBounded(sources, 4, verifyMediaSource);
    for (const file of files) {
      throwIfCancelled();
      const existing = await fsp.lstat(file.output).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      throwIfCancelled();
      if (existing) {
        if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('最终输出不是可安全替换的普通文件。');
        await fsp.rename(file.output, file.backup);
        file.movedExisting = true;
      }
      throwIfCancelled();
      await fsp.rename(file.publishPath, file.output);
      file.committed = true;
    }
    throwIfCancelled();
    for (const file of files) {
      if (file.publishPath !== file.source) await fsp.rm(file.source, { force: true }).catch(() => {});
      if (file.movedExisting) await fsp.rm(file.backup, { force: true }).catch(() => {});
    }
  } catch (error) {
    for (const file of files.reverse()) {
      try {
        if (file.committed) await fsp.rename(file.output, file.publishPath);
        if (file.movedExisting) await fsp.rename(file.backup, file.output);
      } catch (rollbackError) {
        error.message += ` 恢复 ${file.output} 失败，${rollbackError.message}`;
        if (file.movedExisting) error.message += `。旧文件保留在 ${file.backup}`;
      }
    }
    throw error;
  } finally {
    for (const file of files) if (file.copyStarted) await fsp.rm(file.partial, { force: true }).catch(() => {});
  }
}

async function getDiskAvailability(targetPath) {
  // A mount point or cache directory may have dots in its name. Checking
  // its parent would report the wrong volume. New output files have no stat.
  const target = await fsp.stat(targetPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const directory = target?.isDirectory() ? targetPath : path.dirname(targetPath);
  const stats = await fsp.statfs(directory);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  return { directory: path.resolve(directory), freeBytes, totalBytes, warning: freeBytes < DISK_WARNING_BYTES, hardBlocked: freeBytes < DISK_HARD_MIN_BYTES };
}

async function assertDiskSpace(targetPath, options = {}) {
  const availability = await getDiskAvailability(targetPath);
  const estimatedBytes = Math.max(0, Number(options.estimatedBytes || 0));
  const requiredBytes = Math.max(DISK_HARD_MIN_BYTES, estimatedBytes + DISK_HARD_MIN_BYTES);
  if (availability.freeBytes < requiredBytes) {
    const gib = bytes => (bytes / 1024 / 1024 / 1024).toFixed(2);
    throw Object.assign(new Error(`磁盘空间不足：${availability.directory} 剩余 ${gib(availability.freeBytes)} GiB，` +
      `本任务预计需要 ${gib(estimatedBytes)} GiB，另保留 ${gib(DISK_HARD_MIN_BYTES)} GiB，` +
      `合计需要 ${gib(requiredBytes)} GiB；已拒绝开始以保护已有录像。`), {
      code: 'BR2K_DISK_SPACE_INSUFFICIENT', targetPath: availability.directory,
      freeBytes: availability.freeBytes, estimatedBytes, requiredBytes
    });
  }
  return availability;
}

async function selectSceneMediaWorkspace(outputPath, sceneDirectory, options = {}) {
  const mediaPeakBytes = Math.max(0, Number(options.mediaPeakBytes) || 0);
  const scratchBytes = Math.max(0, Number(options.scratchBytes) || 0);
  await assertDiskSpace(outputPath, { estimatedBytes: options.outputBytes });
  try {
    await assertDiskSpace(sceneDirectory, { estimatedBytes: mediaPeakBytes + scratchBytes });
    return { mediaDirectory: sceneDirectory, separateMediaDirectory: false };
  } catch (error) {
    if (error.code !== 'BR2K_DISK_SPACE_INSUFFICIENT' || !options.allowDestinationMedia) throw error;
    const destination = path.dirname(outputPath);
    const [local, remote] = await Promise.all([fsp.stat(sceneDirectory), fsp.stat(destination)]);
    // Moving intermediates within the same filesystem cannot create space.
    if (local.dev === remote.dev) throw error;
    await assertDiskSpace(sceneDirectory, { estimatedBytes: scratchBytes });
    await assertDiskSpace(outputPath, { estimatedBytes: mediaPeakBytes });
    const mediaDirectory = await fsp.mkdtemp(path.join(destination, options.directoryPrefix || '.br2k-export-media-'));
    return { mediaDirectory, separateMediaDirectory: true, localSpaceError: error.message };
  }
}

async function selectMergeMediaWorkspace(outputPath, options = {}) {
  const localDirectory = options.localDirectory || os.tmpdir();
  const storage = await selectSceneMediaWorkspace(outputPath, localDirectory, {
    mediaPeakBytes: options.estimatedBytes,
    outputBytes: options.estimatedBytes,
    allowDestinationMedia: true,
    directoryPrefix: '.br2k-merge-media-'
  });
  return {
    mediaDirectory: storage.separateMediaDirectory ? storage.mediaDirectory
      : await fsp.mkdtemp(path.join(localDirectory, 'br2k-merge-publish-')),
    localSpaceError: storage.localSpaceError || ''
  };
}

async function planLocalSceneChunk(directory, duration, bitrate) {
  const available = await getDiskAvailability(directory);
  const bytesPerSecond = Math.max(15_000_000, Number(bitrate) || 0) / 8 * 1.25;
  const scratchReserve = 256 * 1024 * 1024;
  const capacity = Math.floor((available.freeBytes - DISK_HARD_MIN_BYTES - scratchReserve) / bytesPerSecond);
  const minimum = Math.min(10, duration);
  if (capacity < minimum) await assertDiskSpace(directory, { estimatedBytes: minimum * bytesPerSecond + scratchReserve });
  return Math.min(duration, capacity);
}

module.exports = {
  DISK_WARNING_BYTES,
  DISK_HARD_MIN_BYTES,
  mediaPathKey,
  temporaryMediaPath,
  writeJsonSidecar,
  mediaSourceSnapshot,
  verifyMediaSource,
  atomicReplaceFile,
  publishMediaFiles,
  getDiskAvailability,
  assertDiskSpace,
  selectSceneMediaWorkspace,
  planLocalSceneChunk,
  selectMergeMediaWorkspace
};
