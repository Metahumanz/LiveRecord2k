'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  detectDesktopCudaCapability,
  detectVideoAdapters,
  testFfmpegDesktopCudaPipeline
} = require('../src/server/shared/helpers.cjs');
const {
  fingerprintEnvironment
} = require('../src/server/danmaku/desktop-cuda-conformance.cjs');
const { canUseDesktopCudaSceneProduction, CUDA_SCENE_CONFORMANCE_VERSION, DESKTOP_CUDA_SCENE_CONFORMANCE_PRESETS } = require('../src/server/danmaku/gpu-scene-conformance.cjs');
const { appendHardwareDecodeInputArgs } = require('../src/server/recording/ffmpeg.cjs');

const cudaFilters = new Set(['hwupload_cuda', 'overlay_cuda', 'scale_cuda']);
const nvenc = [{ value: 'hevc_nvenc', kind: 'hardware' }];

test('CUDA input limits decoder threads and preserves smaller explicit values', () => {
  for (const [threads, expected] of [[undefined, '4'], [16, '4'], [2, '2']]) {
    const args = [];
    appendHardwareDecodeInputArgs(args, 'cuda', { threads, cudaOutput: true });
    assert.deepEqual(args, ['-threads', expected, '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
  }
});

test('Windows discovers NVIDIA through nvidia-smi when CIM is inaccessible', async () => {
  const adapters = await detectVideoAdapters({
    platform: 'win32',
    runProcess: async (command, args) => {
      if (command !== 'nvidia-smi') return { status: 1, stdout: '', stderr: 'Access denied' };
      assert.deepEqual(args, ['--query-gpu=name', '--format=csv,noheader']);
      return { status: 0, stdout: 'NVIDIA RTX A6000\r\n' };
    }
  });
  assert.deepEqual(adapters, [{ name: 'NVIDIA RTX A6000', vendor: 'nvidia' }]);
});

test('Windows keeps CIM adapters and adds NVIDIA when CIM omits it', async () => {
  const adapters = await detectVideoAdapters({
    platform: 'win32',
    runProcess: async (command) => ({
      status: 0,
      stdout: command === 'nvidia-smi' ? 'NVIDIA RTX A6000\r\n' : '{"Name":"AMD Radeon Graphics"}'
    })
  });
  assert.deepEqual(adapters, [
    { name: 'AMD Radeon Graphics', vendor: 'amd' },
    { name: 'NVIDIA RTX A6000', vendor: 'nvidia' }
  ]);
});

test('Windows ignores an nvidia-smi response without a device', async () => {
  const adapters = await detectVideoAdapters({
    platform: 'win32',
    runProcess: async (command) => command === 'nvidia-smi'
      ? { status: 0, stdout: 'No devices were found\r\n' }
      : { status: 1, stdout: '' }
  });
  assert.deepEqual(adapters, []);
});

test('desktop CUDA capability requires a real CUDA blend and NVENC result', async () => {
  let receivedArgs = [];
  const capability = await detectDesktopCudaCapability('ffmpeg', {
    platform: 'win32',
    arch: 'x64',
    hwaccels: ['cuda'],
    filterNames: cudaFilters,
    burnCodecs: nvenc,
    hardwareDecoders: [{ value: 'cuda' }],
    runCapturedProcess: async (_command, args) => {
      receivedArgs = args;
      return { status: 0, stdout: '', stderr: '', error: null, timedOut: false };
    }
  });
  assert.equal(capability.available, true);
  assert.equal(capability.backend, 'cuda-ffmpeg');
  assert.equal(capability.decoder, 'cuda');
  assert.equal(capability.fullSceneProduction, false);
  assert.ok(receivedArgs.some((argument) => String(argument).includes('overlay_cuda')));
  assert.ok(receivedArgs.includes('hevc_nvenc'));
});

test('desktop CUDA capability does not misclassify Jetson as desktop CUDA', async () => {
  const capability = await detectDesktopCudaCapability('ffmpeg', {
    platform: 'linux', arch: 'arm64', hwaccels: ['cuda'], filterNames: cudaFilters, burnCodecs: nvenc
  });
  assert.equal(capability.available, false);
  assert.match(capability.reason, /Jetson/);
});

test('desktop CUDA probe surfaces a failed real pipeline', async () => {
  const result = await testFfmpegDesktopCudaPipeline('ffmpeg', {
    runCapturedProcess: async () => ({ status: 1, stdout: '', stderr: 'CUDA unavailable', error: null, timedOut: false })
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /CUDA unavailable/);
});

test('desktop CUDA conformance cache is tied to the runtime fingerprint', () => {
  const capability = { available: true, backend: 'cuda-ffmpeg' };
  const environment = { platform: 'win32', arch: 'x64', ffmpegVersion: 'ffmpeg version 7', gpu: [{ name: 'RTX', driver: '1', pciBusId: '01:00.0' }] };
  const fingerprint = fingerprintEnvironment(environment);
  assert.notEqual(fingerprint, fingerprintEnvironment({ ...environment, rendererRevision: 'before-alpha-fix' }));
  const report = {
    version: CUDA_SCENE_CONFORMANCE_VERSION, backend: 'cuda-ffmpeg', passed: true,
    executedAt: Date.now(),
    environmentFingerprint: fingerprint,
    cases: [
      ...DESKTOP_CUDA_SCENE_CONFORMANCE_PRESETS.flatMap((preset) => [0, 1.019].map((leadingVideoPaddingSec) => ({
        preset, leadingVideoPaddingSec, passed: true,
        coverage: { danmaku: true, avatar: true, superchat: true, gift: true, roundedCorners: true, shadow: true, move: true, fade: true, emoji: true, wideEmote: true },
        metrics: { meanAbsRgb: 0, changedRatio: 0 }
      })))
    ]
  };
  assert.equal(canUseDesktopCudaSceneProduction(capability, report, { environmentFingerprint: fingerprint }).ok, true);
  assert.equal(canUseDesktopCudaSceneProduction(capability, report, { environmentFingerprint: fingerprintEnvironment({ ...environment, gpu: [{ ...environment.gpu[0], driver: '2' }] }) }).ok, false);
});

test('busy desktop visual checks are rescheduled, can yield during work, and close without another probe', async t => {
  const { LiveRecordService } = require('../src/server/app/service.cjs');
  const { runDesktopCudaSceneConformance } = require('../src/server/danmaku/desktop-cuda-conformance.cjs');
  const service = new LiveRecordService();
  service.ffmpegCapabilities.desktopCuda = { available: true, backend: 'cuda-ffmpeg' };
  service.burnQueue.push({ id: 'waiting', roomId: 'room', recording: {} });
  t.after(() => clearTimeout(service.desktopCudaConformanceTimer));
  assert.equal(await service.ensureDesktopCudaConformance(), null);
  assert.equal(service.ffmpegCapabilities.desktopCuda.conformanceStatus, 'pending');
  assert.ok(service.desktopCudaConformanceTimer);
  let attempts = 0;
  const deferred = await runDesktopCudaSceneConformance({
    shouldYield: () => attempts > 0,
    runProcess: async () => { attempts++; }
  });
  assert.equal(attempts, 1);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.passed, false);
  service.draining = true;
  assert.equal(await service.ensureDesktopCudaConformance(), null);
});
