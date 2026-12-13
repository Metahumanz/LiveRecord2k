'use strict';

// Opt-in check on desktop NVIDIA hardware. Compare CUDA composition with the
// frozen CPU reference for the current Scene style and legacy ASS styles.

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveWindowsTestFfmpeg } = require('./windows-test-ffmpeg.cjs');
const {
  CUDA_SCENE_CONFORMANCE_VERSION,
  DESKTOP_CUDA_SCENE_CONFORMANCE_PRESETS,
  validateCudaSceneConformance
} = require('../src/server/danmaku/gpu-scene-conformance.cjs');
const { runDesktopCudaSceneConformance, collectDesktopCudaEnvironment } = require('../src/server/danmaku/desktop-cuda-conformance.cjs');

test('desktop CUDA Scene pixels conform to CPU Scene and ASS fixtures', async (t) => {
  if (process.env.BR2K_DESKTOP_CUDA_CONFORMANCE !== '1') return t.skip('仅在本机 NVIDIA CUDA/NVENC 环境显式执行');
  const override = process.env.BR2K_DESKTOP_CUDA_FFMPEG;
  const ffmpeg = process.platform === 'win32' ? resolveWindowsTestFfmpeg(override) : override || 'ffmpeg';
  const environment = await collectDesktopCudaEnvironment({ ffmpegPath: ffmpeg });
  const report = await runDesktopCudaSceneConformance({
    ffmpegPath: ffmpeg,
    environment, environmentFingerprint: environment.fingerprint,
    keepArtifacts: process.env.BR2K_DESKTOP_CUDA_KEEP_ARTIFACTS === '1',
    onCase: (entry) => t.diagnostic(`${entry.preset}-${entry.leadingVideoPaddingSec}: mean ${entry.metrics.meanAbsRgb.toFixed(3)}, changed ${(entry.metrics.changedRatio * 100).toFixed(2)}%`)
  });
  const reportPath = String(process.env.BR2K_DESKTOP_CUDA_CONFORMANCE_REPORT || '').trim();
  if (reportPath) {
    const fs = require('node:fs/promises');
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  }
  assert.equal(report.version, CUDA_SCENE_CONFORMANCE_VERSION);
  assert.equal(report.passed, true, report.reason);
  assert.deepEqual(validateCudaSceneConformance(report, DESKTOP_CUDA_SCENE_CONFORMANCE_PRESETS), { ok: true, reason: '' });
});
