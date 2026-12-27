const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ffmpegPath = require('ffmpeg-static');

const { LiveRecordService } = require('../src/server/app/service.cjs');
const { runCapturedProcess } = require('../src/server/shared/helpers.cjs');

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待导出状态超时。');
}

test('a dequeued export remains visible while its Scene Graph is being prepared', async () => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-export-queue-'));
  const inputPath = path.join(tempDir, '123_测试_20260825_120000.clean.mp4');
  const danmakuPath = path.join(tempDir, '123_测试_20260825_120000.danmaku.jsonl');
  const outputPath = path.join(tempDir, '123_测试_20260825_120000.clip_0-1.danmaku.mp4');
  try {
    const source = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30:d=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', inputPath
      ],
      { timeoutMs: 20_000 }
    );
    assert.equal(source.status, 0, source.stderr);
    await fsp.writeFile(danmakuPath, '', 'utf8');

    const service = new LiveRecordService();
    service.ffmpegPath = ffmpegPath;
    service.settings.outputDir = tempDir;
    service.log = () => {};
    service.recordings = [
      {
        cleanPath: inputPath,
        durationSec: 1,
        timelineHealth: { firstVideoPts: 1.03, firstAudioPts: 0 },
        streamMetadata: { firstVideoPts: 1.03, firstAudioPts: 0 }
      }
    ];
    let queuedRequest;
    const runExportClipNow = service.runExportClipNow.bind(service);
    service.runExportClipNow = async (request) => {
      queuedRequest = request;
      return runExportClipNow(request);
    };
    let releaseScenePreparation;
    const scenePreparation = new Promise((resolve) => {
      releaseScenePreparation = resolve;
    });
    const buildSceneGraphForRecording = service.buildSceneGraphForRecording.bind(service);
    service.buildSceneGraphForRecording = async (...args) => {
      await scenePreparation;
      return buildSceneGraphForRecording(...args);
    };

    service.settings.burnCodec = 'libx264';
    const queued = await service.exportClip({
      recording: { cleanPath: inputPath, danmakuPath },
      mode: 'burn',
      startTime: 0,
      endTime: 1,
      outputPath
    });
    service.settings.burnCodec = 'libx265';
    assert.equal(queued.queued, true);
    await waitFor(() => service.exportProgress?.status === 'running' && service.exportProgress?.message === '正在从 Scene Graph 直接合成');
    assert.equal(service.exportQueue.length, 0, 'the task has left the waiting list only because it is now visible as current');
    assert.match(service.exportProgress.label, /导出烧录片段/);
    assert.equal(queuedRequest?.recording?.timelineHealth?.firstVideoPts, 1.03);
    assert.equal(queuedRequest?.recording?.timelineHealth?.firstAudioPts, 0);
    assert.equal(queuedRequest?.codec, 'libx264', 'queued export keeps the codec selected when it was enqueued');

    await service.cancelExportClip();
    assert.equal(service.exportProgress.message, '正在取消准备中的导出');
    releaseScenePreparation();
    await waitFor(() => service.exportProgress?.status === 'cancelled');
    await waitFor(() => !service.exportQueueRunning);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }
});

test('short ASS clips verify the encoded output once without a second service-level frame check', async (t) => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-ass-clip-'));
  const service = new LiveRecordService();
  t.after(async () => {
    clearTimeout(service.exportProgressClearTimer);
    await fsp.rm(directory, { recursive: true, force: true });
  });
  const cleanPath = path.join(directory, '123_test_20260825_120000.clean.mp4');
  const danmakuPath = path.join(directory, '123_test_20260825_120000.danmaku.jsonl');
  const source = await runCapturedProcess(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=3',
    '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-c:a', 'aac', cleanPath
  ], { timeoutMs: 20_000 });
  assert.equal(source.status, 0, source.stderr);
  await fsp.writeFile(danmakuPath, JSON.stringify({ type: 'danmaku', time: 0.1, text: 'Visible text', user: 'Test' }) + '\n');
  service.ffmpegPath = ffmpegPath;
  service.settings.outputDir = directory;
  service.log = () => {};
  const extraCheck = t.mock.method(service, 'verifyFinalSceneTextOutput');
  const result = await service.runExportClipNow({
    recording: { cleanPath, danmakuPath }, mode: 'burn', codec: 'libx264', stylePreset: 'minimal',
    startTime: 0, endTime: 3, outputDir: directory
  });
  assert.equal(result.ok, true);
  const verification = service.exportProgress.sceneVerification;
  assert.equal(verification.pixels.ok, true);
  assert.equal(verification.finalPixels.ok, true);
  assert.notEqual(verification.finalPixels, verification.pixels);
  assert.equal(extraCheck.mock.callCount(), 0);
});

test('a short clean clip between keyframes decodes from the requested in point in MP4 and MKV', async t => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-long-gop-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.ffmpegPath = ffmpegPath;
  service.settings.outputDir = directory;
  const { probeMediaClipTimelineInfo, probeMediaFileInfo } = require('../src/server/shared/helpers.cjs');
  const run = async args => {
    const result = await runCapturedProcess(ffmpegPath, ['-v', 'error', '-y', ...args], { timeoutMs: 30000 });
    assert.equal(result.status, 0, result.stderr);
  };
  const frame = async (file, time, name) => {
    const target = path.join(directory, name + '.gray');
    await run(['-ss', String(time), '-i', file, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', target]);
    const bytes = await fsp.readFile(target);
    assert.equal(bytes.length, 640 * 360, '剪辑必须含可解码的视频画面');
    return bytes;
  };
  const mp4 = path.join(directory, 'long.clean.mp4');
  const mkv = path.join(directory, 'long.clean.mkv');
  const unrelated = path.join(directory, 'long.clip_7_7-8_9.clean.tmp.mp4');
  await fsp.writeFile(unrelated, 'unrelated previous output');
  await run(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=10',
    '-f', 'lavfi', '-i', 'sine=d=10', '-g', '150', '-keyint_min', '150', '-sc_threshold', '0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mp4]);
  await run(['-i', mp4, '-c', 'copy', mkv]);
  for (const cleanPath of [mp4, mkv]) {
    const source = await probeMediaFileInfo(ffmpegPath, cleanPath);
    const clock = await probeMediaClipTimelineInfo(ffmpegPath, cleanPath, 7.7, 1.2, source);
    assert.ok(clock.videoPacketCount > 20 && clock.audioPacketCount > 20, JSON.stringify(clock));
    assert.ok(Math.abs(clock.firstVideoPts - 7.7) < 0.04, JSON.stringify(clock));
    assert.ok(Math.abs(clock.firstAudioPts - 7.7) < 0.04);
    assert.ok(Math.abs(clock.seekVideoPts - 5) < 0.04);
    const result = await service.runExportClipNow({ mode: 'clean', cleanPath, startTime: 7.7, endTime: 8.9 });
    assert.equal(result.ok, true);
    const media = await probeMediaFileInfo(ffmpegPath, result.outputPath);
    assert.ok(media.videoInfo && media.audioInfo);
    assert.ok(Math.abs(media.durationSec - 1.2) < 0.2, JSON.stringify(media));
    const expected = await frame(cleanPath, 7.7, 'source');
    const actual = await frame(result.outputPath, 0, 'actual');
    const delta = actual.reduce((total, value, i) => total + Math.abs(value - expected[i]), 0) / actual.length;
    assert.ok(delta < (cleanPath === mp4 ? 0.01 : 3), '首帧内容偏离入点 ' + delta);
    assert.equal(service.exportProgress.codec, cleanPath === mp4 ? '' : 'libx264');
  }
  const queued = await service.exportClip({ mode: 'clean', cleanPath: mp4, startTime: 7.7, endTime: 8.9, preciseCut: true });
  await waitFor(() => !service.exportQueueRunning, 30000);
  assert.equal(service.exportProgress.status, 'completed', service.exportProgress.message);
  assert.equal(service.exportProgress.codec, 'libx264');
  const precise = await probeMediaFileInfo(ffmpegPath, queued.outputPath);
  assert.ok(precise.videoInfo && precise.audioInfo && Math.abs(precise.durationSec - 1.2) < 0.04);
  const decoded = await runCapturedProcess(ffmpegPath, ['-v', 'error', '-i', queued.outputPath,
    '-map', '0:v:0', '-f', 'framecrc', '-'], { timeoutMs: 20000 });
  assert.equal(decoded.status, 0, decoded.stderr);
  assert.equal(decoded.stdout.split(/\r?\n/).filter(line => line.startsWith('0,')).length, 36);
  for (const index of [0, 35]) {
    const expected = await frame(mp4, 7.7 + index / 30, 'reference-' + index);
    const actual = await frame(queued.outputPath, index / 30, 'precise-' + index);
    const delta = actual.reduce((total, value, i) => total + Math.abs(value - expected[i]), 0) / actual.length;
    assert.ok(delta < 3, `精确剪辑第 ${index + 1} 帧偏离原画面 ${delta}`);
  }
  await assert.rejects(service.exportClip({ mode: 'clean', cleanPath: mp4, startTime: 1, endTime: 2, preciseCut: 'false' }),
    { code: 'INVALID_REQUEST' });
  assert.equal(await fsp.readFile(unrelated, 'utf8'), 'unrelated previous output');
});

test('an export waiting for resources cannot use a different file moved onto the same path', async t => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-queue-replacement-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.settings.outputDir = directory;
  service.ffmpegPath = ffmpegPath;
  const cleanPath = path.join(directory, 'original.clean.mp4');
  const outputPath = path.join(directory, 'original.clip_0-2.clean.mp4');
  const sample = path.join(__dirname, '../assets/jetson-self-test/h264-sample.mp4');
  await fsp.copyFile(sample, cleanPath);
  await fsp.writeFile(outputPath, 'verified earlier result');
  const release = service.mediaJobs.registerExternal({ id: 'capture', type: 'recording' });
  await service.exportClip({ mode: 'clean', cleanPath, outputPath, startTime: 0, endTime: 2 });
  await waitFor(() => service.mediaJobs.snapshot().some(job => job.type === 'export' && job.status === 'queued'));
  await fsp.rename(cleanPath, path.join(directory, 'moved.clean.mp4'));
  await fsp.copyFile(sample, cleanPath);
  release();
  await waitFor(() => !service.exportQueueRunning);
  assert.equal(service.exportProgress.status, 'error');
  assert.match(service.exportProgress.message, /源文件已变化/);
  assert.equal(await fsp.readFile(outputPath, 'utf8'), 'verified earlier result');
  assert.equal(service.mediaJobs.hasActive(), false);
});

test('clip, burn and subtitle outputs cannot overwrite a source or merged recording', async t => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-output-guard-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.settings.outputDir = directory;
  const cleanPath = path.join(directory, 'file.clean.mp4');
  const other = path.join(directory, 'another.merged.mkv');
  await fsp.writeFile(cleanPath, 'original');
  await fsp.writeFile(other, 'merged');
  service.rooms.set('1', { id: '1', currentRecording: { cleanPath, danmakuPath: 'file.danmaku.jsonl' } });
  for (const outputPath of [cleanPath, other]) {
    await assert.rejects(service.exportClip({ cleanPath, outputPath, mode: 'clean', startTime: 0, endTime: 1 }),
      { code: 'OUTPUT_CONFLICT' });
    await assert.rejects(service.startBurnDanmaku('1', { outputPath }), { code: 'OUTPUT_CONFLICT' });
    await assert.rejects(service.prepareSceneTracks({ cleanPath, remuxPath: outputPath }), { code: 'OUTPUT_CONFLICT' });
  }
  assert.equal(service.exportQueue.length, 0);
  assert.equal(service.burnQueue.length, 0);
  assert.equal(await fsp.readFile(cleanPath, 'utf8'), 'original');
  assert.equal(await fsp.readFile(other, 'utf8'), 'merged');
});

test('cancellation as a lease is granted cannot leave a running placeholder blocking the next export', async () => {
  const service = new LiveRecordService();
  const started = [];
  service.exportQueue = ['first', 'second', 'third'].map(id => ({
    id, label: id, request: { name: id }, mode: 'clean', outputPath: id + '.clip_0-1.clean.mp4',
    cleanPath: id + '.clean.mp4', startTime: '0', endTime: '1'
  }));
  const acquire = service.mediaJobs.acquire.bind(service.mediaJobs);
  service.mediaJobs.acquire = async job => {
    const lease = await acquire(job);
    if (job.id === 'first') await service.cancelExportClip(job.id);
    return lease;
  };
  service.runExportClipNow = async options => {
    started.push(options.name);
    options.onProgressCreated(service.exportProgress);
    service.exportProgress.status = 'completed';
  };
  service.pumpExportQueue();
  await service.cancelExportClip('third');
  assert.equal(service.exportCancelRequested, false);
  await waitFor(() => !service.exportQueueRunning);
  assert.deepEqual(started, ['second']);
  assert.equal(service.exportQueue.length, 0);
  assert.equal(service.cancelledExportQueueIds.size, 0);
  assert.equal(service.exportCancelRequested, false);
  assert.equal(service.mediaJobs.hasActive(), false);
});
