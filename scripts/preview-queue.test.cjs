const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ffmpegPath = require('ffmpeg-static');

const { LiveRecordService } = require('../src/server/app/service.cjs');
const { MediaJobManager } = require('../src/server/app/media-job-manager.cjs');
const { runCapturedProcess } = require('../src/server/shared/helpers.cjs');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('等待预览任务进入队列超时。');
}

test('compatibility preview returns a queued job immediately and can cancel it before resources are acquired', async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-preview-queue-'));
  const tempDir = path.join(tempRoot, 'PreviewQueueCase');
  await fsp.mkdir(tempDir);
  const sourcePath = path.join(tempDir, 'queue-test.clean.mp4');
  const service = new LiveRecordService();
  service.ffmpegPath = ffmpegPath;
  service.settings.outputDir = tempDir;
  service.previewCacheDir = path.join(tempDir, 'preview-cache');
  service.log = () => {};
  service.emitState = () => {};
  service.mediaJobs = new MediaJobManager({ limits: { cpu: 1, gpu: 1 } });
  const releaseRecording = service.mediaJobs.registerExternal({ id: 'recording:test', type: 'recording' });

  try {
    const source = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30:d=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sourcePath
      ],
      { timeoutMs: 20_000 }
    );
    assert.equal(source.status, 0, source.stderr);

    let startError = null;
    const startPromise = service.startExportPreview({ cleanPath: sourcePath }).catch((error) => {
      startError = error;
      throw error;
    });
    startPromise.catch(() => {});
    await waitFor(() => {
      if (startError) throw startError;
      return service.mediaJobs.snapshot().some((job) => job.type === 'preview' && job.status === 'queued');
    });

    const result = await Promise.race([startPromise, delay(100).then(() => null)]);
    assert.ok(result, 'HTTP-facing preview request should not wait for the media lease');
    assert.equal(result.ready, false);
    assert.equal(result.progress.status, 'queued');
    assert.equal(result.jobId, result.progress.id);
    assert.equal(service.exportPreviewProgress.status, 'queued');

    await service.cancelExportPreview();
    assert.equal(service.exportPreviewProgress.status, 'cancelled');
    assert.equal(service.mediaJobs.snapshot().some((job) => job.id === result.jobId), false);
  } finally {
    releaseRecording();
    await service.mediaJobs.shutdown();
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});

async function previewFixture(t, name) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-preview-snapshot-'));
  const service = new LiveRecordService();
  service.ffmpegPath = ffmpegPath;
  service.previewCacheDir = path.join(directory, 'preview-cache');
  service.settings.outputDir = directory;
  const sourcePath = path.join(directory, name);
  await fsp.copyFile(path.join(__dirname, '../assets/jetson-self-test/h264-sample.mp4'), sourcePath);
  t.after(async () => {
    await service.cancelExportPreview({ silent: true });
    await service.mediaJobs.shutdown();
    await service.exportPreviewService.expireCaptures(Infinity);
    await fsp.rm(directory, { recursive: true, force: true });
  });
  return { service, sourcePath, directory };
}

test('only the active temporary MKV can be previewed, without blocking on the recording itself', async t => {
  const { service, sourcePath, directory } = await previewFixture(t, 'source.clean.mp4');
  const capturePath = path.join(directory, 'source.recording.mkv');
  const result = await runCapturedProcess(ffmpegPath, [
    '-v', 'error', '-i', sourcePath, '-map', '0:v', '-c', 'copy', capturePath
  ]);
  assert.equal(result.status, 0, result.stderr);
  const before = await fsp.readFile(capturePath);
  await assert.rejects(service.startExportPreview({ cleanPath: capturePath }), { code: 'INVALID_PREVIEW_REQUEST' });
  const release = service.mediaJobs.registerExternal({ id: 'capture', type: 'recording' });
  service.recordingSessions.set('1', { capturePath, cleanPath: sourcePath });
  try {
    const preview = await service.startExportPreview({ cleanPath: capturePath });
    assert.equal(preview.progress.codec, 'copy');
    await waitFor(() => !['running', 'queued'].includes(service.exportPreviewProgress?.status));
    assert.equal(service.exportPreview.ready, true, service.exportPreview.message);
    const cache = path.join(service.previewCacheDir, preview.id);
    const playlist = path.join(cache, 'index.m3u8');
    assert.match(await fsp.readFile(playlist, 'utf8'), /#EXT-X-ENDLIST/);
    const decoded = await runCapturedProcess(ffmpegPath, ['-v', 'error', '-i', playlist, '-frames:v', '1', '-f', 'null', '-']);
    assert.equal(decoded.status, 0, decoded.stderr);
    assert.equal((await service.startExportPreview({ cleanPath: capturePath })).cached, true);
    await fsp.unlink(path.join(cache, 'segment_00000.ts'));
    const rebuilt = await service.startExportPreview({ cleanPath: capturePath });
    assert.equal(rebuilt.cached, false);
    await service.cancelExportPreview({ jobId: preview.jobId });
    await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
    assert.equal(service.exportPreview.ready, true);
    assert.deepEqual(await fsp.readFile(capturePath), before);
    assert.deepEqual(await fsp.readdir(service.previewCacheDir), [preview.id]);
  } finally { release(); }
});

test('an older pending preview cannot supersede another job or restart after cancellation', async t => {
  const { service, sourcePath, directory } = await previewFixture(t, 'first.clean.mp4');
  const second = path.join(directory, 'second.clean.mp4');
  await fsp.copyFile(sourcePath, second);
  const firstProbe = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  let calls = 0;
  service.waitForRuntimeCapabilities = async () => {
    if (++calls === 1) {
      firstProbe.resolve();
      await releaseProbe.promise;
    }
  };
  const release = service.mediaJobs.registerExternal({ id: 'record', type: 'recording' });
  try {
    const previous = service.startExportPreview({ cleanPath: sourcePath });
    await firstProbe.promise;
    const latest = await service.startExportPreview({ cleanPath: second });
    releaseProbe.resolve();
    await assert.rejects(previous, { code: 'PREVIEW_CANCELLED' });
    assert.equal(service.exportPreview.sourcePath, second);
    assert.equal(service.exportPreviewProgress.id, latest.jobId);
    await service.cancelExportPreview({ jobId: 'old' });
    assert.equal(service.exportPreviewProgress.status, 'queued');
    await service.cancelExportPreview({ jobId: latest.jobId });
    assert.equal(service.exportPreviewProgress.status, 'cancelled');
    const pending = service.startExportPreview({ cleanPath: sourcePath });
    await service.cancelExportPreview();
    await assert.rejects(pending, { code: 'PREVIEW_CANCELLED' });
    assert.equal(service.mediaJobs.snapshot().some(job => job.type === 'preview'), false);
  } finally { release(); }
});

test('a queued preview rejects a same-size replacement with the same modification time', async t => {
  const { service, sourcePath, directory } = await previewFixture(t, 'replace.clean.mp4');
  const replacement = path.join(directory, 'replacement.clean.mp4');
  await fsp.copyFile(sourcePath, replacement);
  const fixed = new Date('2026-01-01T01:02:03Z');
  for (const file of [sourcePath, replacement]) await fsp.utimes(file, fixed, fixed);
  const release = service.mediaJobs.registerExternal({ id: 'other', type: 'recording' });
  let first;
  try {
    first = await service.startExportPreview({ cleanPath: sourcePath });
    assert.equal(service.exportPreviewProgress.status, 'queued');
    await fsp.rename(replacement, sourcePath);
  } finally { release(); }
  await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
  assert.equal(service.exportPreview.status, 'error');
  assert.match(service.exportPreview.message, /源文件已变化/);
  await assert.rejects(fsp.access(path.join(service.previewCacheDir, first.id)), { code: 'ENOENT' });
  const second = await service.startExportPreview({ cleanPath: sourcePath });
  assert.notEqual(second.id, first.id);
  await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
  assert.equal(service.exportPreview.ready, true, service.exportPreview.message);
});

test('refreshing a growing recording expires idle snapshots without removing the active one or a completed file preview', async t => {
  const { service, sourcePath, directory } = await previewFixture(t, 'grow.clean.mp4');
  const start = async () => {
    const preview = await service.startExportPreview({ cleanPath: sourcePath });
    await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
    assert.equal(service.exportPreview.ready, true, service.exportPreview.message);
    return preview.id;
  };
  const complete = await start();
  service.recordingSessions.set('1', { capturePath: sourcePath, cleanPath: sourcePath });
  const first = await start();
  assert.notEqual(first, complete, 'a growing capture must have its own cache namespace');
  const idleSince = Date.now();
  await fsp.appendFile(sourcePath, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])); // MP4 free box
  const latest = await start();
  assert.notEqual(first, latest);
  assert.deepEqual((await fsp.readdir(service.previewCacheDir)).sort(), [first, latest, complete].sort());
  const previews = service.exportPreviewService;
  previews.touchCapture(latest, idleSince + 9 * 60_000);
  await previews.expireCaptures(idleSince + 11 * 60_000);
  assert.deepEqual((await fsp.readdir(service.previewCacheDir)).sort(), [latest, complete].sort());
  assert.equal(service.exportPreview.ready, true);
  await previews.expireCaptures(idleSince + 20 * 60_000);
  assert.deepEqual(await fsp.readdir(service.previewCacheDir), [complete]);
  assert.equal(service.exportPreview, null);
  assert.ok((await fsp.stat(path.join(directory, 'grow.clean.mp4'))).size);
});

test('a growing preview accepts appended bytes but stops waiting when that segment finishes', async t => {
  const { service, sourcePath } = await previewFixture(t, 'queued.clean.mp4');
  const capture = { capturePath: sourcePath, cleanPath: sourcePath };
  service.recordingSessions.set('1', capture);
  const release = service.mediaJobs.registerExternal({ id: 'other', type: 'recording' });
  const block = service.mediaJobs.registerExternal({ id: 'capture', type: 'recording' });
  const append = () => fsp.appendFile(sourcePath, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]));
  try {
    const first = await service.startExportPreview({ cleanPath: sourcePath });
    assert.equal(first.progress.status, 'queued');
    await append();
    release();
    await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
    assert.equal(service.exportPreview.ready, true, service.exportPreview.message);
    const restore = service.mediaJobs.registerExternal({ id: 'another', type: 'recording' });
    try {
      const next = await service.startExportPreview({ cleanPath: sourcePath });
      assert.equal(next.progress.status, 'queued');
      service.exportPreviewService.stopCapture({ capturePath: sourcePath + '.other' });
      assert.equal(service.exportPreviewProgress.status, 'queued');
      service.exportPreviewService.stopCapture(capture);
      assert.equal(service.exportPreviewProgress.status, 'cancelled');
      assert.equal(service.mediaJobs.snapshot().some(job => job.type === 'preview'), false);
    } finally { restore(); }
  } finally { release(); block(); }
});

test('stream-copy preview accounts for the snapshot size in addition to the recording disk reserve', async t => {
  const { service, sourcePath } = await previewFixture(t, 'budget.clean.mp4');
  const before = await fsp.readFile(sourcePath);
  service.recordingSessions.set('1', { capturePath: sourcePath, cleanPath: sourcePath });
  t.mock.method(fsp, 'statfs', async () => ({ bavail: 2 * 1024 ** 3 + 1, bsize: 1, blocks: 30 * 1024 ** 3 }));
  const preview = await service.startExportPreview({ cleanPath: sourcePath });
  assert.equal(preview.progress.codec, 'copy');
  await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
  assert.equal(service.exportPreview.status, 'error');
  assert.match(service.exportPreview.message, /磁盘空间不足/);
  assert.deepEqual(await fsp.readFile(sourcePath), before);
  assert.deepEqual(await fsp.readdir(service.previewCacheDir), []);
});

test('startup reclaims abandoned HLS work and temporary snapshots only after owning the port', async t => {
  const { service } = await previewFixture(t, 'restart.clean.mp4');
  const id = '0'.repeat(32);
  const removable = [id + '-capture', id + '.work-Ab123c', id + '-capture.work-Ab123c'];
  const keep = [id, 'other-capture', id + '.work-unrelated', 'a'.repeat(32) + '-capture'];
  const old = new Date('2025-01-01T01:02:03Z');
  for (const name of [...removable, ...keep]) {
    const directory = path.join(service.previewCacheDir, name);
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, 'segment_00000.ts'), 'video');
    if (name === keep.at(-1)) await fsp.writeFile(path.join(directory, 'saved.clean.mp4'), 'keep');
    await fsp.utimes(directory, old, old);
  }
  for (const method of ['loadStore', 'loadLastExportDiagnostic', 'bootstrapPersistentConfiguration', 'loadLastUpdateStatus']) {
    service[method] = async () => {};
  }
  let migrated = false;
  service.prepareVersionedCaches = async () => { migrated = true; };
  await service.init({ deferBackground: true });
  assert.equal(migrated, false);
  assert.equal((await fsp.readdir(service.previewCacheDir)).length, removable.length + keep.length);
  await service.initializePreviewCaches();
  assert.equal(migrated, true);
  assert.deepEqual((await fsp.readdir(service.previewCacheDir)).sort(), keep.sort());
});

test('an empty HLS segment cannot turn an incomplete preview into a cache hit', async t => {
  const { service, sourcePath } = await previewFixture(t, 'partial.clean.mp4');
  const first = await service.startExportPreview({ cleanPath: sourcePath });
  await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
  const segment = path.join(service.previewCacheDir, first.id, 'segment_00000.ts');
  await fsp.truncate(segment);
  const regenerated = await service.startExportPreview({ cleanPath: sourcePath });
  assert.equal(regenerated.cached, false);
  await waitFor(() => !service.mediaJobs.snapshot().some(job => job.type === 'preview'));
  assert.equal(service.exportPreview.ready, true, service.exportPreview.message);
  assert.ok((await fsp.stat(segment)).size);
});
