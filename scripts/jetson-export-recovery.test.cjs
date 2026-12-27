'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const helpers = require('../src/server/shared/helpers.cjs');
const conformance = require('../src/server/danmaku/gpu-scene-conformance.cjs');
let probeCalls = 0;
let timelineDuration = 20;
let capturedRun;
let capturedVerification;
const verifierModule = require.cache[require.resolve('../src/server/danmaku/scene-output-verifier.cjs')] ||
  (require('../src/server/danmaku/scene-output-verifier.cjs'), require.cache[require.resolve('../src/server/danmaku/scene-output-verifier.cjs')]);
const verifier = verifierModule.exports;
verifierModule.exports = { ...verifier, verifySceneOutputFrame: opts => capturedVerification(opts) };
const helpersModule = require.cache[require.resolve('../src/server/shared/helpers.cjs')];
helpersModule.exports = {
  ...helpers,
  runFfmpegJob: async () => {},
  probeMediaFileInfo: async () => { probeCalls++; return { videoInfo: { rFrameRate: '60/1' } }; },
  probeMediaTimelineInfo: async () => ({ videoPresentationDurationSec: timelineDuration, videoDurationSec: timelineDuration }),
  runCapturedProcess: (...args) => capturedRun(...args)
};
const { LiveRecordService, assessSceneExportTimeline } = require('../src/server/app/service.cjs');
helpersModule.exports = helpers;
verifierModule.exports = verifier;

test('low-fps Scene export accepts only a one-frame final boundary difference', () => {
  const target = 4925.28;
  const observed = { videoPresentationDurationSec: 4925.21, audioDurationSec: 4925.294, avDeltaSec: 0.084, timingSafeForCopy: false };
  assert.deepEqual(assessSceneExportTimeline(observed, target, 5), { ok: true, frameBoundaryToleranceApplied: true });
  assert.equal(assessSceneExportTimeline({ ...observed, audioDurationSec: target + 0.3 }, target, 5).ok, false);
  assert.equal(assessSceneExportTimeline({ ...observed, videoPresentationDurationSec: target - 0.3 }, target, 5).ok, false);
  assert.equal(assessSceneExportTimeline(observed, target, 60).ok, false);
});

function service() {
  const value = new LiveRecordService();
  value.ffmpegCapabilities.sceneGpuRenderer = {
    available: true, backend: 'cuda-gstreamer', helper: '/fake/helper', nativeNvmmScene: true
  };
  value.ffmpegCapabilities.sceneGpuVisualConformance = {
    version: conformance.CUDA_SCENE_CONFORMANCE_VERSION, passed: true,
    cases: conformance.CUDA_SCENE_CONFORMANCE_PRESETS.flatMap(preset =>
      conformance.CUDA_SCENE_CONFORMANCE_LEADS.map(leadingVideoPaddingSec => ({
        preset, leadingVideoPaddingSec, passed: true,
        coverage: Object.fromEntries(conformance.CUDA_SCENE_CONFORMANCE_COVERAGE.map(key => [key, true])),
        metrics: { meanAbsRgb: 0, changedRatio: 0 }
      })))
  };
  value.log = () => {};
  value.probeJetsonNativeSceneForSource = async () => ({ ok: true, durationSec: 5, metrics: {} });
  value.writeLegacySceneCompatibilityAss = async () => '';
  value.runJetsonGstreamerTranscode = async () => assert.fail('unexpected compatibility transcode');
  return value;
}

function options(temporaryDir) {
  const graph = helpers.buildSceneGraph([], { videoInfo: { width: 640, height: 360, fps: 60 } });
  graph.timeline.end = 65;
  return {
    graph, cleanPath: '/fake/source.mp4', outputPath: path.join(temporaryDir, 'out.mp4'),
    codec: 'hevc_nvv4l2', crf: 23, quality: 23, fps: 60, width: 640, height: 360,
    sourceCodec: 'hevc', sourceFrameRate: '60/1', startTime: 0, duration: 65,
    temporaryDir, outputContainer: 'mp4', includeAudio: true, copyAudio: true,
    decoder: { value: 'gstreamer-nvv4l2' }, label: 'test'
  };
}

test('a later native failure retains verified local chunks and a fresh service resumes from their hashes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-checkpoint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cleanPath = path.join(dir, 'source.mp4');
  await fs.writeFile(cleanPath, Buffer.alloc(2048));
  const opts = { ...options(dir), cleanPath, finalOutputPath: path.join(dir, 'final.mp4'), duration: 30, nativeChunkSeconds: 10 };
  const calls = [];
  let failThird = true;
  const make = () => {
    const app = service();
    app.lastExportDiagnosticPath = path.join(dir, 'config', 'last-export-diagnostic.json');
    app.runJetsonCudaSceneGraphTranscode = async input => {
      const start = input.nativeDecode.startTime;
      calls.push(start);
      assert.match(input.nativeVideoOutputPath, /export-chunks/);
      if (start === 20 && failThird) {
        input.onProgress(8);
        throw new Error('simulated storage mismatch');
      }
      await fs.writeFile(input.nativeVideoOutputPath, Buffer.alloc(2048, start + 1));
      return { nativeMetrics: { ptsBridge: { ok: true, sourceToSceneFrames: 600,
        sceneToEncodeFrames: 600, sourceToEncodeFrames: 600 }, outputStorageVerified: true } };
    };
    return app;
  };
  let recovery;
  await assert.rejects(make().runChunkedJetsonSceneGraphExport(opts), error => {
    recovery = error.sceneChunkRecovery;
    return recovery?.chunkCount === 2 && recovery.completedSeconds === 20;
  });
  const saved = JSON.parse(await fs.readFile(recovery.manifestPath, 'utf8'));
  for (const chunk of saved.chunks) assert.equal((await fs.stat(chunk.path)).size, 2048);
  failThird = false;
  const result = await make().runChunkedJetsonSceneGraphExport(opts);
  assert.deepEqual(calls, [0, 10, 20, 20]);
  assert.equal(result.checkpoint.chunks.length, 3);
  assert.ok(result.checkpoint.chunks.every(chunk => chunk.sceneClock === 'native'));
  const resumed = await make().runChunkedJetsonSceneGraphExport(opts);
  assert.deepEqual(calls, [0, 10, 20, 20]);
  assert.deepEqual(resumed.chunkClocks, ['native', 'native', 'native']);
  // Publication and final visual checks own cache deletion, not the mux call.
  assert.equal((await fs.stat(saved.chunks[0].path)).size, 2048);
  await result.checkpoint.discard();
  await assert.rejects(fs.stat(recovery.manifestPath), { code: 'ENOENT' });
});

test('captured native helper stops after stdout progress stalls', { timeout: 15000 }, async t => {
  // Use a real process and control only the watchdog clock. Windows worker
  // startup under concurrent tests can itself take longer than 500 ms.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = await helpers.runCapturedProcess(process.execPath, [
    '-e', 'process.stdout.write("progress\\n"); setInterval(() => {}, 1000)'
  ], { timeoutMs: 5000, idleTimeoutMs: 500,
    onStdout: () => t.mock.timers.tick(501) });
  assert.equal(result.idleTimedOut, true);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /progress/);
});

test('missing earlier windows are rebuilt and a verified later window is reused in timeline order', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-sparse-checkpoint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cleanPath = path.join(dir, 'source.mp4'); await fs.writeFile(cleanPath, Buffer.alloc(2048));
  const opts = { ...options(dir), cleanPath, finalOutputPath: path.join(dir, 'final.mp4'), duration: 40, nativeChunkSeconds: 10 };
  const calls = [];
  let fail = true;
  const make = () => {
    const app = service(); app.lastExportDiagnosticPath = path.join(dir, 'config', 'last-export-diagnostic.json');
    app.runJetsonCudaSceneGraphTranscode = async input => {
      const start = input.nativeDecode.startTime; calls.push(start);
      if (start === 30 && fail) {
        input.onProgress(8);
        throw new Error('stop in final window after native progress');
      }
      await fs.writeFile(input.nativeVideoOutputPath, Buffer.alloc(2048, start + 1));
      return { nativeMetrics: { ptsBridge: { ok: true, sourceToSceneFrames: 600,
        sceneToEncodeFrames: 600, sourceToEncodeFrames: 600 }, outputStorageVerified: true } };
    };
    return app;
  };
  let recovery;
  await assert.rejects(make().runChunkedJetsonSceneGraphExport(opts), error => {
    assert.equal(error.code, 'BR2K_NATIVE_RUNTIME_FAILED_AFTER_COMMIT');
    recovery = error.sceneChunkRecovery;
    assert.equal(recovery?.chunkCount, 3);
    return true;
  });
  const saved = JSON.parse(await fs.readFile(recovery.manifestPath, 'utf8'));
  await fs.rm(saved.chunks[0].path); await fs.rm(saved.chunks[1].path); fail = false;
  const result = await make().runChunkedJetsonSceneGraphExport(opts);
  assert.deepEqual(calls, [0, 10, 20, 30, 0, 10, 30]);
  assert.equal(result.checkpoint.chunks.length, 4);
  assert.equal(result.checkpoint.chunks[2].path, saved.chunks[2].path);
  assert.equal((await fs.readFile(saved.chunks[2].path))[0], 21);
  await result.checkpoint.discard();
});

test('native preflight retains a fatal signal even when stderr contains only normal driver chatter', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-preflight-signal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  app.probeJetsonNativeSceneForSource = LiveRecordService.prototype.probeJetsonNativeSceneForSource;
  capturedRun = async () => ({ status: null, signal: 'SIGSEGV', stderr: 'NvMMLiteOpen : Block : BlockType = 8' });
  const result = await app.probeJetsonNativeSceneForSource(options(dir));
  assert.equal(result.ok, false);
  assert.equal(result.processFailure.signal, 'SIGSEGV');
  assert.equal(result.processFailure.exitCode, null);
  assert.match(result.reason, /SIGSEGV/);
});

test('early native failure rebuilds bounded CPU windows and preserves hardware decode', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const failure = new Error('媒体信息探测超时');
  let nativeCalls = 0;
  const windows = [], diagnostics = [];
  app.runJetsonCudaSceneGraphTranscode = async () => { nativeCalls++; throw failure; };
  app.persistExportDiagnosticFailure = async (context, error) => diagnostics.push({ context, error });
  app.runJetsonGstreamerTranscode = async opts => {
    assert.equal(opts.nativeDecode.sourceFrameRate, '60/1');
    assert.equal(opts.nativeDecode.decoderPath, '/fake/helper');
    assert.ok((await fs.readFile(opts.nativeDecode.filterScriptPath, 'utf8')).length);
    windows.push(opts.nativeDecode.duration);
    await fs.writeFile(opts.createMuxArgs().at(-1), Buffer.alloc(2048));
  };
  await app.runChunkedJetsonSceneGraphExport(options(dir));
  assert.equal(nativeCalls, 1);
  assert.deepEqual(windows, [20, 20, 20, 5]);
  assert.equal(diagnostics[0].error, failure);
  assert.equal(diagnostics[0].context.fallback.decision, 'early-cpu-fallback');
});

test('committed native late failure never runs a CPU window and retains its cause', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-late-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const failure = Object.assign(new Error('PTS bridge 未通过'), { nativeFailure: { exitCode: 1 } });
  app.runJetsonCudaSceneGraphTranscode = async opts => { opts.onProgress(8); throw failure; };
  app.runJetsonGstreamerTranscode = async () => assert.fail('late failure retried on CPU');
  await assert.rejects(app.runChunkedJetsonSceneGraphExport(options(dir)), error => {
    assert.equal(error.code, 'BR2K_NATIVE_RUNTIME_FAILED_AFTER_COMMIT');
    assert.equal(error.cause, failure);
    assert.equal(error.nativeFailure.exitCode, 1);
    return true;
  });
});

test('long native export limits each NVMM run and retries only a stalled window', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-window-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const calls = [];
  app.runJetsonCudaSceneGraphTranscode = async opts => {
    calls.push({ start: opts.nativeDecode.startTime, duration: opts.nativeDecode.duration });
    if (opts.nativeDecode.startTime === 1800 && calls.filter(call => call.start === 1800).length === 1) {
      opts.onProgress(60);
      throw Object.assign(new Error('NVMM 无进展'), { nativeFailure: { idleTimedOut: true } });
    }
    await fs.writeFile(opts.nativeVideoOutputPath, Buffer.alloc(2048));
    return { nativeMetrics: { ptsBridge: {
      ok: true, sourceToSceneFrames: 100, sceneToEncodeFrames: 100, sourceToEncodeFrames: 100
    } } };
  };
  await app.runChunkedJetsonSceneGraphExport({ ...options(dir), duration: 3700 });
  assert.deepEqual(calls, [
    { start: 0, duration: 1800 },
    { start: 1800, duration: 1800 },
    { start: 1800, duration: 1800 },
    { start: 3600, duration: 100 }
  ]);
});

test('repeated NVDEC stall narrows the range and CPU-decodes only the failing 20s window', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-repair-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const nativeCalls = [], cpuCalls = [], progress = [];
  app.runJetsonCudaSceneGraphTranscode = async opts => {
    const window = [opts.nativeDecode.startTime, opts.nativeDecode.duration];
    nativeCalls.push(window);
    if (window[1] > 20 || window[0] === 20) {
      opts.onProgress(8);
      // A short bad-source window can hit its absolute process limit before
      // the longer idle watchdog; it must use the same local repair path.
      throw Object.assign(new Error('NVDEC 停滞'), { nativeFailure: window[1] > 20
        ? { idleTimedOut: true } : { timedOut: true, idleTimedOut: false } });
    }
    if (window[0] === 40) {
      opts.onProgress(16);
      throw Object.assign(new Error('NVMM CUDA Scene PTS 映射未覆盖完整媒体时间'), {
        nativeFailure: { idleTimedOut: false }
      });
    }
    await fs.writeFile(opts.nativeVideoOutputPath, Buffer.alloc(2048));
    return { nativeMetrics: { ptsBridge: {
      ok: true, sourceToSceneFrames: 100, sceneToEncodeFrames: 100, sourceToEncodeFrames: 100
    } } };
  };
  app.runJetsonGstreamerTranscode = async opts => {
    cpuCalls.push([opts.createMuxArgs().at(-1), opts.decoder.value]);
    const rawArgs = opts.createRawArgs('software');
    const filterPath = rawArgs[rawArgs.indexOf('-filter_complex_script') + 1];
    assert.match(filterPath, /\.filter$/);
    assert.match(await fs.readFile(filterPath, 'utf8'), /tpad=stop_mode=clone/);
    opts.onProgress(1);
    opts.onProgress(20);
    await fs.writeFile(opts.createMuxArgs().at(-1), Buffer.alloc(2048));
  };
  await app.runChunkedJetsonSceneGraphExport({ ...options(dir), duration: 65, nativeChunkSeconds: 60,
    onProgress: value => progress.push(value) });
  assert.deepEqual(nativeCalls, [[0, 60], [0, 60], [0, 20], [20, 20], [20, 20], [40, 20], [60, 5]]);
  assert.equal(cpuCalls.length, 2);
  assert.equal(cpuCalls[0][1], 'software');
  assert.ok(progress.every((value, index) => !index || value >= progress[index - 1]), '局部重试不得让 WebUI 进度倒退');
});

test('short CPU repair output is rejected before the full audio mux', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-short-repair-'));
  t.after(() => { timelineDuration = 20; return fs.rm(dir, { recursive: true, force: true }); });
  timelineDuration = 10;
  const app = service();
  app.runJetsonCudaSceneGraphTranscode = async () => {
    throw Object.assign(new Error('NVDEC 无进展'), { nativeFailure: { idleTimedOut: true } });
  };
  app.runJetsonGstreamerTranscode = async opts => {
    await fs.writeFile(opts.createMuxArgs().at(-1), Buffer.alloc(2048));
  };
  await assert.rejects(app.runChunkedJetsonSceneGraphExport({ ...options(dir), duration: 20 }),
    /局部修复分段 1 时长验收失败：视频 10\.000s，目标 20\.000s/);
});

test('native SIGSEGV narrows only the unfinished window and repairs only its failing 20s range', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-segv-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service(), calls = [], repairs = [];
  app.runJetsonCudaSceneGraphTranscode = async opts => {
    const start = opts.nativeDecode.startTime, duration = opts.nativeDecode.duration;
    calls.push([start, duration]);
    if (start === 60 && duration === 60 || start === 80) {
      opts.onProgress(8);
      throw Object.assign(new Error('driver crash'), { nativeFailure: { signal: 'SIGSEGV', exitCode: null } });
    }
    await fs.writeFile(opts.nativeVideoOutputPath, Buffer.alloc(2048));
    return { nativeMetrics: { ptsBridge: { ok: true, sourceToSceneFrames: 100, sceneToEncodeFrames: 100, sourceToEncodeFrames: 100 } } };
  };
  app.runJetsonGstreamerTranscode = async opts => {
    repairs.push(opts.decoder.value);
    await fs.writeFile(opts.createMuxArgs().at(-1), Buffer.alloc(2048));
  };
  await app.runChunkedJetsonSceneGraphExport({ ...options(dir), duration: 125, nativeChunkSeconds: 60 });
  assert.deepEqual(calls, [[0, 60], [60, 60], [60, 20], [80, 20], [100, 20], [120, 5]]);
  assert.deepEqual(repairs, ['software']);
});

test('SIGKILL remains fatal rather than repeatedly allocating native repair processes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-killed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  app.runJetsonCudaSceneGraphTranscode = async opts => {
    opts.onProgress(8);
    throw Object.assign(new Error('killed'), { nativeFailure: { signal: 'SIGKILL' } });
  };
  app.runJetsonGstreamerTranscode = async () => assert.fail('must not repair a killed process');
  await assert.rejects(app.runChunkedJetsonSceneGraphExport(options(dir)), { code: 'BR2K_NATIVE_RUNTIME_FAILED_AFTER_COMMIT' });
});

test('native failure message retains exit signal instead of only ordinary Argus driver chatter', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-cause-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  capturedRun = async () => ({ status: null, signal: 'SIGSEGV', stdout: '', stderr: 'Argus warning '.repeat(100) });
  await assert.rejects(service().runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'video.mkv'),
    nativeDecode: { decoderPath: '/fake/helper', sourceCodec: 'h264', sourceFrameRate: '60/1', duration: 65 },
    createRawArgs: () => [], createMuxArgs: () => []
  }), error => { assert.match(error.message, /SIGSEGV/); return true; });
});

test('native run reuses the source frame clock and does not generate unused CPU filters', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-frame-clock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  probeCalls = 0;
  capturedRun = async (command, args) => {
    const request = JSON.parse(await fs.readFile(args[1], 'utf8'));
    assert.equal(request.input.sourceFrameRate, '60/1');
    return { status: 0, stdout: JSON.stringify({ nativeNvmmMetrics: { ptsBridge: { ok: true } } }) };
  };
  await app.runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'video.mkv'),
    nativeDecode: { decoderPath: '/fake/helper', sourceCodec: 'hevc', sourceFrameRate: '60/1', duration: 65 },
    createRawArgs: () => assert.fail('CPU source unexpectedly selected'), createMuxArgs: () => []
  });
  assert.equal(probeCalls, 0);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('reused native MKV does not mark the whole export as muxing between chunks', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-phase-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const phases = [];
  const target = path.join(dir, 'chunk.mkv');
  capturedRun = async (_command, args) => {
    const request = JSON.parse(await fs.readFile(args[1], 'utf8'));
    await fs.writeFile(request.output.path, Buffer.alloc(2048));
    return { status: 0, stdout: JSON.stringify({ nativeNvmmMetrics: {
      ptsBridge: { ok: true }, outputStorageVerified: true
    } }) };
  };
  await app.runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'encoded.mkv'),
    nativeTimestampedOutput: true, nativeVideoOutputPath: target,
    nativeDecode: { decoderPath: '/fake/helper', sourceCodec: 'hevc', sourceFrameRate: '60/1', duration: 20 },
    onPhase: phase => phases.push(phase), createRawArgs: () => [], createMuxArgs: () => []
  });
  assert.equal((await fs.stat(target)).size, 2048);
  assert.deepEqual(phases, ['render']);
});

test('native scene requests and texture scratch stay local when encoded media goes to a separate volume', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-split-storage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'cache'), media = path.join(dir, 'media'); await fs.mkdir(cache); await fs.mkdir(media);
  const app = service();
  capturedRun = async (_command, args, opts) => {
    assert.equal(path.dirname(args[1]), cache); assert.equal(opts.env.TMPDIR, cache);
    const request = JSON.parse(await fs.readFile(args[1], 'utf8'));
    assert.equal(path.dirname(request.output.path), media);
    return { status: 0, stdout: JSON.stringify({ nativeNvmmMetrics: { ptsBridge: { ok: true } } }) };
  };
  await app.runJetsonCudaSceneGraphTranscode({ ...options(cache), sceneTemporaryDir: cache,
    encodedVideoPath: path.join(media, 'encoded.mkv'), nativeDecode: { decoderPath: '/fake/helper',
      sourceCodec: 'hevc', sourceFrameRate: '60/1', duration: 65 }, createRawArgs: () => [], createMuxArgs: () => [] });
  assert.deepEqual(await fs.readdir(cache), []); assert.deepEqual(await fs.readdir(media), []);
});

test('compatibility chunks separate local filter scripts from media files and clean both directories', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-chunk-storage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'cache'), media = path.join(dir, 'media'); await fs.mkdir(cache); await fs.mkdir(media);
  const app = service(); app.probeJetsonNativeSceneForSource = async () => ({ ok: false, reason: 'use compatibility' });
  let chunks = 0;
  app.runJetsonGstreamerTranscode = async opts => {
    chunks++; assert.equal(path.dirname(opts.encodedVideoPath), media);
    assert.equal(path.dirname(opts.nativeDecode.filterScriptPath), cache);
    assert.equal(opts.sceneTemporaryDir, cache);
    await fs.writeFile(opts.createMuxArgs().at(-1), Buffer.alloc(2048));
  };
  await app.runChunkedJetsonSceneGraphExport({ ...options(cache), mediaTemporaryDir: media });
  assert.equal(chunks, 4); assert.deepEqual(await fs.readdir(cache), []); assert.deepEqual(await fs.readdir(media), []);
});

test('Argus warning with late media progress never restarts native helper and keeps stderr tail', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-tail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  let calls = 0;
  capturedRun = async (command, args, opts) => {
    calls++;
    opts.onStdout(JSON.stringify({ nativeNvmmProgress: { mediaSeconds: 8 } }));
    return { status: 1, stderr: '(Argus) Connecting to daemon failed\n' + 'libass warning\n'.repeat(100) + '实际末尾错误: source PTS mismatch' };
  };
  await assert.rejects(app.runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'video.mkv'),
    nativeDecode: { decoderPath: '/fake/helper', sourceFrameRate: '60/1', duration: 65 },
    createRawArgs: () => [], createMuxArgs: () => []
  }), error => {
    assert.equal(error.code, 'BR2K_JETSON_NATIVE_SCENE_FAILED');
    assert.equal(error.nativeFailure.processedMediaSeconds, 8);
    assert.match(error.message, /实际末尾错误/);
    assert.match(error.nativeFailure.stderrTail, /source PTS mismatch/);
    return true;
  });
  assert.equal(calls, 1);
});

test('corrupt source PTS jump does not advance the visible native chunk clock', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-pts-gap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const progress = [];
  capturedRun = async (_command, _args, opts) => {
    opts.onStdout(JSON.stringify({ nativeNvmmProgress: { mediaSeconds: 10, frames: 600 } }) + '\n');
    opts.onStdout(JSON.stringify({ nativeNvmmProgress: { mediaSeconds: 65, frames: 610 } }) + '\n');
    return { status: 1, stderr: 'damaged source' };
  };
  await assert.rejects(app.runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'video.mkv'),
    nativeDecode: { decoderPath: '/fake/helper', sourceFrameRate: '60/1', duration: 65 },
    onProgress: seconds => progress.push(seconds),
    createRawArgs: () => [], createMuxArgs: () => []
  }), error => error.code === 'BR2K_JETSON_NATIVE_SCENE_FAILED');
  assert.deepEqual(progress, [10]);
});

test('native cancellation exposes the child and stops without retry or mux', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-cancel-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  let cancelled = false, calls = 0;
  const child = { pid: 123 };
  capturedRun = async (_command, _args, opts) => {
    calls++;
    assert.equal(typeof opts.onChild, 'function');
    opts.onChild(child);
    return { status: null, signal: 'SIGKILL', stderr: 'failed to initialize context' };
  };
  await assert.rejects(app.runJetsonCudaSceneGraphTranscode({
    ...options(dir), encodedVideoPath: path.join(dir, 'video.mkv'),
    nativeDecode: { decoderPath: '/fake/helper', sourceFrameRate: '60/1', duration: 65 },
    onChild: value => { assert.equal(value, child); cancelled = true; }, isCancelled: () => cancelled,
    createRawArgs: () => assert.fail('cancelled export started CPU rendering'),
    createMuxArgs: () => assert.fail('cancelled export started muxing')
  }), error => error.code === 'BR2K_MEDIA_CANCELLED');
  assert.equal(calls, 1);
});

test('CFR final verification samples actual frame times while native sampling retains source offsets', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-cfr-verification-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service(), events = [{ type: 'danmaku', time: 12.1234, text: '滚动弹幕', uid: 1 }];
  const graph = helpers.buildSceneGraph(events, { stylePreset: 'minimal', videoInfo: { width: 640, height: 360, fps: 60 }, durationSec: 40 });
  const observed = [];
  capturedVerification = async opts => {
    observed.push(opts);
    return { ok: true };
  };
  const opts = { graph, events, sceneOptions: {}, cleanPath: '/source.mp4', outputPath: '/output.mp4',
    startTime: 0, duration: 40, fps: 60, directory: dir };
  await app.verifyFinalSceneTextOutput({ ...opts, cfrSceneClock: true, cudaSceneCoordinates: true });
  assert.ok(observed.length);
  for (const sample of observed) {
    assert.ok(Math.abs(sample.sourceStart * 60 - Math.round(sample.sourceStart * 60)) < 1e-7);
    assert.ok(Math.abs(sample.outputTime * 60 - Math.round(sample.outputTime * 60)) < 1e-7);
    assert.match(await fs.readFile(sample.referenceScript, 'utf8'), /fps=fps=60:round=near/);
  }
  observed.length = 0;
  await app.verifyFinalSceneTextOutput({ ...opts, nativeSceneClock: true });
  assert.ok(observed.some(sample => Math.abs(sample.sourceStart * 60 - Math.round(sample.sourceStart * 60)) > 1e-4));
});

test('preflight selects visible text later in the clip and rejects a blank sample before full rendering', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-native-text-gate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  app.probeJetsonNativeSceneForSource = LiveRecordService.prototype.probeJetsonNativeSceneForSource;
  app.writeLegacySceneCompatibilityAss = async name => { await fs.writeFile(name, '[Script Info]\n'); return name; };
  const events = [{ type: 'danmaku', time: 12, text: '预期中文弹幕', uid: 1 }];
  const graph = helpers.buildSceneGraph(events, { stylePreset: 'minimal', videoInfo: { width: 640, height: 360, fps: 60 }, durationSec: 40 });
  let start = null;
  capturedRun = async (_command, args) => {
    const request = JSON.parse(await fs.readFile(args[1], 'utf8'));
    start = request.input.startTime;
    assert.ok(start > 5, 'preflight must not always inspect an empty opening');
    assert.equal(request.input.duration, 10);
    await fs.writeFile(request.output.path, Buffer.alloc(2048));
    return { status: 0, stdout: JSON.stringify({ nativeNvmmMetrics: { pipelineFps: 100, ptsBridge: { ok: true } } }) };
  };
  capturedVerification = async opts => {
    assert.equal(opts.sourceStart, start);
    assert.equal(opts.textMask, true);
    throw Object.assign(new Error('expected glyph missing'), { code: 'BR2K_SCENE_TEXT_VERIFICATION_FAILED' });
  };
  await assert.rejects(app.probeJetsonNativeSceneForSource({ ...options(dir), duration: 40, graph,
    textVerification: { events, options: { stylePreset: 'minimal' } }
  }), error => error.code === 'BR2K_SCENE_TEXT_VERIFICATION_FAILED' && error.diagnosticDirectory === dir);
  assert.ok((await fs.readdir(dir)).includes('native-preflight.mkv'), 'failed sample and request must remain available for diagnosis');
});

test('native final verification replaces a corrupt reference with nearby visible text', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-reference-retry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const events = [0, 6].map(time => ({ type: 'danmaku', time, text: '预期弹幕', uid: 1 }));
  const graph = helpers.buildSceneGraph(events, { stylePreset: 'minimal',
    videoInfo: { width: 640, height: 360, fps: 60 }, durationSec: 20 });
  const samples = [];
  capturedRun = async () => ({ status: 0, stdout: 'pts_time=0.000000|flags=K__\npts_time=4.000000|flags=K__\nstart_time=0.000000\n' });
  capturedVerification = async opts => {
    samples.push(opts);
    assert.equal(opts.requireCleanReference, true);
    if (samples.length === 1) {
      throw Object.assign(new Error('missing reference'), { code: 'BR2K_SCENE_REFERENCE_DECODE_FAILED' });
    }
    return { ok: true, matchedRatio: 0.8 };
  };
  const results = await app.verifyFinalSceneTextOutput({ graph, events, sceneOptions: {},
    cleanPath: '/source.mp4', outputPath: '/output.mp4', startTime: 0, duration: 20,
    fps: 60, directory: dir, nativeSceneClock: true });
  assert.equal(samples.length, 2);
  assert.equal(samples[1].sourceStart, 4.001);
  assert.equal(results.length, 1);
  assert.equal(results[0].pixels.matchedRatio, 0.8);
});

test('tail retry can seek backward and uses the reused segment clock for the replacement', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-reference-tail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = service();
  const events = [];
  const graph = helpers.buildSceneGraph(events, { stylePreset: 'current',
    videoInfo: { width: 640, height: 360, fps: 60 }, durationSec: 1000 });
  graph.objects = [10, 20, 970, 990].map(start => ({
    id: String(start), type: 'Text', start, end: start + 5, frame: { x: 15, y: 15, width: 100, height: 40 },
    props: { text: '预期弹幕', fontSize: 24 }
  }));
  capturedRun = async () => ({ status: 0, stdout: 'pts_time=970.000000|flags=K__\npts_time=990.000000|flags=K__\nstart_time=0.000000\n' });
  const samples = [];
  capturedVerification = async opts => {
    const filter = await fs.readFile(opts.referenceScript, 'utf8');
    samples.push({ ...opts, filter });
    if (opts.outputTime > 990) {
      assert.equal(opts.requireCleanReference, true);
      assert.match(filter, /setpts=PTS,/);
      throw Object.assign(new Error('missing reference'), { code: 'BR2K_SCENE_REFERENCE_DECODE_FAILED' });
    }
    return { ok: true };
  };
  await app.verifyFinalSceneTextOutput({ graph, events, sceneOptions: {},
    cleanPath: '/source.mp4', outputPath: '/output.mp4', startTime: 0, duration: 1000, fps: 60,
    directory: dir, chunkDurations: [980, 20], chunkClocks: ['software', 'native'] });
  assert.equal(samples.at(-1).sourceStart, 970.001);
  assert.equal(samples.at(-1).requireCleanReference, true);
  assert.match(samples.at(-1).filter, /setpts=PTS-STARTPTS/);
});
