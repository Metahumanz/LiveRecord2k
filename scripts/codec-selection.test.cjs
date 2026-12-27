const assert = require('node:assert/strict');
const test = require('node:test');

const {
  appendWhitelistedVideoEncoderArgs,
  createBurnArgs,
  createPreviewHlsArgs
} = require('../src/server/recording/ffmpeg.cjs');
const { LiveRecordService } = require('../src/server/app/service.cjs');
const { preferSceneGraphCapableFfmpeg } = require('../src/server/shared/helpers.cjs');

test('a missing ARM library or HTTPS protocol never displaces a working system recorder', async () => {
  for (const issue of ['loader', 'protocol', 'none']) {
    const selection = await preferSceneGraphCapableFfmpeg('system', {
      bundledPath: 'bundled',
      probe: async (executable, args) => {
        const system = executable === 'system';
        if (!system && issue === 'loader') return { ok: false, error: 'GLIBC_2.38 not found' };
        if (args.includes('-protocols')) return { ok: true,
          output: 'Input:\n  http\n' + (system || issue !== 'protocol' ? '  https\n' : '') + 'Output:\n  https' };
        if (args.includes('-filters')) return { ok: true, output: ' ... ass V->V Draw ASS' };
        return { ok: !system };
      }
    });
    assert.equal(selection.path, issue === 'none' ? 'bundled' : 'system');
    if (issue === 'loader') assert.match(selection.fallbackReason, /GLIBC_2\.38/);
    if (issue === 'protocol') assert.match(selection.fallbackReason, /HTTPS/);
  }
});

test('video encoder arguments are an explicit whitelist rather than a generic CRF fallback', () => {
  const software = [];
  appendWhitelistedVideoEncoderArgs(software, { codec: 'libx264', crf: 23 });
  assert.deepEqual(software, ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23']);

  const nvenc = [];
  appendWhitelistedVideoEncoderArgs(nvenc, { codec: 'h264_nvenc', crf: 21 });
  assert.deepEqual(nvenc, ['-c:v', 'h264_nvenc', '-preset', 'p5', '-cq', '21', '-b:v', '0']);

  const v4l2 = [];
  appendWhitelistedVideoEncoderArgs(v4l2, { codec: 'h264_v4l2m2m', crf: 24 });
  assert.ok(v4l2.includes('-b:v'));
  assert.ok(!v4l2.includes('-crf'));

  const videoToolbox = [];
  appendWhitelistedVideoEncoderArgs(videoToolbox, { codec: 'hevc_videotoolbox', crf: 24 });
  assert.deepEqual(videoToolbox, ['-c:v', 'hevc_videotoolbox', '-allow_sw', '0', '-q:v', '76']);
  assert.throws(() => appendWhitelistedVideoEncoderArgs([], { codec: 'not-an-encoder', crf: 24 }), /未知或未获准/);
  assert.throws(() => appendWhitelistedVideoEncoderArgs([], { codec: 'h264_nvv4l2', crf: 24 }), /GStreamer/);
});

test('probed VideoToolbox codecs are offered for burn, preview, and compatible merges', () => {
  const service = new LiveRecordService();
  service.ffmpegCapabilities = {
    burnCodecs: ['hevc_videotoolbox', 'h264_videotoolbox', 'libx265', 'libx264'].map(value => ({ value })),
    hardwareDecoders: ['h264', 'hevc'].map(codec => ({ value: 'videotoolbox', label: 'Apple VideoToolbox', codec }))
  };
  assert.equal(service.chooseBurnCodec(''), 'hevc_videotoolbox');
  assert.equal(service.chooseBurnCodec('libx264'), 'libx264');
  assert.equal(service.getPreviewCodec(), 'h264_videotoolbox');
  assert.equal(service.getCleanClipCodec({ codec: 'h264' }), 'h264_videotoolbox');
  assert.equal(service.getCleanClipCodec({ codec: 'hevc', pixelFormat: 'yuv420p' }), 'hevc_videotoolbox');
  assert.equal(service.getCleanClipCodec({ codec: 'hevc', bitDepth: 10 }), 'libx265');
  assert.equal(service.getCleanClipCodec({ codec: 'h264', pixelFormat: 'yuv444p' }), 'libx264');
  assert.equal(service.getMergeEncoderPlan({ codec: 'hevc', pixelFormat: 'yuv420p' }).preferred, 'hevc_videotoolbox');
  assert.equal(service.getMergeEncoderPlan({ codec: 'hevc', bitDepth: 10 }).preferred, 'libx265');
  assert.equal(service.getHardwareDecoder({ codec: 'hevc', bitDepth: 10 }).value, 'videotoolbox');
  assert.equal(service.getHardwareDecoder({ codec: 'h264', pixelFormat: 'yuv444p' }).value, 'software');

  const preview = createPreviewHlsArgs({
    inputPath: 'input.mp4', playlistPath: 'index.m3u8', segmentPattern: 'segment_%03d.ts',
    codec: 'h264_videotoolbox', decoder: 'videotoolbox'
  });
  assert.equal(preview[preview.indexOf('-hwaccel') + 1], 'videotoolbox');
  assert.equal(preview[preview.indexOf('-c:v') + 1], 'h264_videotoolbox');
  assert.ok(preview.includes('-realtime'));
});

test('burn and preview argument builders reject an omitted or unknown encoder', () => {
  assert.throws(
    () => createBurnArgs({ cleanPath: 'input.mp4', assPath: 'input.ass', burnedPath: 'output.mp4', crf: 24, container: 'mp4' }),
    /未知或未获准/
  );
  assert.throws(
    () => createPreviewHlsArgs({ inputPath: 'input.mp4', playlistPath: 'index.m3u8', segmentPattern: 'segment_%03d.ts' }),
    /未知或未获准/
  );
});

test('service never invents software codecs when capability detection found none', () => {
  const service = new LiveRecordService();
  service.ffmpegCapabilities = { probedAt: Date.now(), burnCodecs: [], unavailableBurnCodecs: [] };
  assert.deepEqual(service.getAvailableBurnCodecs(), []);
  assert.equal(service.chooseBurnCodec('libx265'), '');
  assert.equal(service.chooseBurnCodec(''), '');
  assert.throws(() => service.requireAvailableBurnCodec('', '烧录'), { code: 'BURN_CODEC_UNAVAILABLE' });
});
