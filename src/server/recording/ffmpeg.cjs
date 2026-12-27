const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { getDanmakuEventVideoTime } = require('../danmaku/ass.cjs');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]/g, '');
}

function formatFfmpegSeconds(value) {
  const seconds = Math.max(0, Number(value) || 0);
  return seconds.toFixed(3).replace(/\.?0+$/, '') || '0';
}

function formatFrameSeek(value, inputPath, fps) {
  // FFmpeg discards pictures strictly before an input seek. Rounding the
  // 599th 30000/1001 frame up to 19.987s skips it and shifts a whole chunk.
  // Our Matroska sources have millisecond clocks, MP4 seeks use AV_TIME_BASE.
  const scale = /\.mkv$/i.test(inputPath) ? 1000 : 1_000_000;
  let seconds = Math.max(0, Number(value) || 0);
  const rate = Number(fps);
  if (Number.isFinite(rate) && rate > 0) {
    // Restore an exact frame time only when it rounds to the supplied
    // millisecond. An arbitrary cut between frames still seeks forward.
    const frameTime = Math.round(seconds * rate) / rate;
    if (Math.abs(frameTime - seconds) <= 0.000500001) seconds = frameTime;
  }
  const ticks = seconds * scale;
  return String(Math.floor(ticks + Number.EPSILON * ticks) / scale);
}

function isHevcCodec(codec) {
  const value = String(codec || '').toLowerCase();
  return value.includes('hevc') || value.includes('h265') || value.includes('x265');
}

function isV4l2M2mCodec(codec) {
  return /_v4l2m2m$/i.test(String(codec || '').trim());
}

function isJetsonGstreamerCodec(codec) {
  return /^(?:h264|hevc)_nvv4l2$/i.test(String(codec || '').trim());
}

function getJetsonGstreamerEncoder(codec) {
  if (!isJetsonGstreamerCodec(codec)) return '';
  return isHevcCodec(codec) ? 'nvv4l2h265enc' : 'nvv4l2h264enc';
}

function normalizeAvatarCompositeBackend(value) {
  const backend = String(value || '').trim().toLowerCase();
  return ['cuda', 'vaapi', 'vulkan', 'opencl'].includes(backend) ? backend : '';
}

function getAvatarCompositeGraphProfile(backend) {
  switch (normalizeAvatarCompositeBackend(backend)) {
    case 'vaapi':
      return {
        baseFormat: 'nv12',
        panelFormat: 'yuva420p',
        overlay: 'overlay_vaapi',
        download: 'hwdownload,format=nv12,format=yuv420p'
      };
    case 'vulkan':
      return {
        baseFormat: 'yuva420p',
        panelFormat: 'yuva420p',
        overlay: 'overlay_vulkan',
        download: 'hwdownload,format=yuva420p,format=yuv420p'
      };
    case 'opencl':
      return {
        baseFormat: 'yuva420p',
        panelFormat: 'yuva420p',
        overlay: 'overlay_opencl',
        download: 'hwdownload,format=yuva420p,format=yuv420p'
      };
    default:
      return null;
  }
}

function resolveAvatarPanelFps(fps, avatarOverlay) {
  const sourceFps = normalizeMergeFps(fps) || 30;
  const requested = Number(avatarOverlay?.compositeFps);
  if (Number.isFinite(requested) && requested > 0) {
    return Math.max(12, Math.min(sourceFps, Math.round(requested)));
  }
  const entryCount = Array.isArray(avatarOverlay?.entries) ? avatarOverlay.entries.length : 0;
  const cap = entryCount > 48 ? 20 : entryCount > 20 ? 24 : 30;
  return Math.min(sourceFps, cap);
}

function appendAvatarCompositeDeviceArgs(args, backend, device) {
  const value = normalizeAvatarCompositeBackend(backend);
  if (!value) return '';
  const deviceName = 'br2k_avatar';
  let deviceSpec = '';
  if (value === 'cuda') {
    deviceSpec = `cuda=${deviceName}:0`;
  } else if (value === 'vulkan') {
    deviceSpec = `vulkan=${deviceName}:0`;
  } else if (value === 'opencl') {
    deviceSpec = `opencl=${deviceName}`;
  } else if (value === 'vaapi') {
    const renderDevice = String(device || '').trim();
    if (!/^\/dev\/dri\/renderD\d+$/.test(renderDevice)) {
      throw new Error('VA-API 头像合成缺少有效的 render 设备。');
    }
    deviceSpec = `vaapi=${deviceName}:${renderDevice}`;
  }
  if (!deviceSpec) return '';
  args.push('-init_hw_device', deviceSpec, '-filter_hw_device', deviceName);
  return deviceName;
}

// V4L2 M2M encoders use a target bitrate rather than CRF.  Keep the existing
// quality control meaningful by mapping its 16–35 range to a conservative
// bitrate range; the real capability probe guarantees that this encoder can
// accept a raw FFmpeg filter output on the host before it reaches this path.
function getV4l2TargetBitrate(quality, codec, options = {}) {
  const normalizedQuality = Math.min(35, Math.max(16, Number(quality) || 24));
  const ratio = (35 - normalizedQuality) / 19;
  const isPreview = Boolean(options.preview);
  const minMbps = isPreview ? 2 : isHevcCodec(codec) ? 6 : 8;
  const maxMbps = isPreview ? 6 : isHevcCodec(codec) ? 22 : 30;
  return `${Math.round(minMbps + (maxMbps - minMbps) * ratio)}M`;
}

function getJetsonGstreamerBitrate(quality, codec, options = {}) {
  const value = getV4l2TargetBitrate(quality, codec, options);
  return Math.max(1_000_000, Number.parseInt(value, 10) * 1_000_000);
}

// Keep encoder options explicit.  Passing a generic `-crf` to an unknown
// encoder used to hide selection/probe bugs and is especially misleading on
// embedded V4L2 stacks.  Callers must first select a capability-probed codec;
// this function is the final whitelist guard before FFmpeg is spawned.
function appendWhitelistedVideoEncoderArgs(args, options = {}) {
  const codec = String(options.codec || '').trim();
  const quality = Math.max(0, Number(options.quality ?? options.crf) || 0);
  const preset = String(options.preset || 'medium');
  if (codec === 'libx264' || codec === 'libx265') {
    args.push('-c:v', codec, '-preset', preset, '-crf', String(quality || 24));
    if (options.threads) args.push('-threads', String(Math.max(1, Number(options.threads) || 1)));
    return codec;
  }
  if (/^(?:h264|hevc)_nvenc$/.test(codec)) {
    args.push('-c:v', codec, '-preset', options.preview ? 'p4' : 'p5', '-cq', String(quality || 24), '-b:v', '0');
    return codec;
  }
  if (/^(?:h264|hevc)_qsv$/.test(codec)) {
    args.push('-c:v', codec, '-global_quality', String(quality || 24));
    return codec;
  }
  if (/^(?:h264|hevc)_amf$/.test(codec)) {
    args.push('-c:v', codec, '-quality', options.preview ? 'speed' : 'balanced', '-qp_i', String(quality || 24), '-qp_p', String(quality || 24));
    return codec;
  }
  if (/^(?:h264|hevc)_videotoolbox$/.test(codec)) {
    const videoToolboxQuality = Math.max(1, Math.min(100, Math.round(100 - (quality || 24))));
    args.push('-c:v', codec, '-allow_sw', '0', '-q:v', String(videoToolboxQuality));
    if (options.preview) args.push('-realtime', '1');
    return codec;
  }
  if (/^(?:h264|hevc)_v4l2m2m$/.test(codec)) {
    args.push('-c:v', codec, '-b:v', getV4l2TargetBitrate(quality || 24, codec, { preview: Boolean(options.preview) }));
    return codec;
  }
  if (/^(?:h264|hevc)_nvv4l2$/.test(codec)) {
    throw new Error(`${codec} 只能通过已验证的 Jetson FFmpeg → I420 → GStreamer nvv4l2 管线使用。`);
  }
  throw new Error(`未知或未获准的编码器：${codec || '未选择'}。请先完成能力探测并选择可用编码器。`);
}

function formatGstreamerFramerate(value) {
  const fps = Math.max(1, Math.min(240, Number(value) || 30));
  const rounded = Math.round(fps);
  if (Math.abs(fps - rounded) < 0.0001) return `${rounded}/1`;
  const numerator = Math.max(1, Math.round(fps * 1000));
  const denominator = 1000;
  const divisor = greatestCommonDivisor(numerator, denominator);
  return `${numerator / divisor}/${denominator / divisor}`;
}

function greatestCommonDivisor(left, right) {
  let a = Math.abs(Math.trunc(left));
  let b = Math.abs(Math.trunc(right));
  while (b) {
    [a, b] = [b, a % b];
  }
  return a || 1;
}

function escapeFilterPath(filePath) {
  let value = String(filePath || '');
  if (process.platform === 'win32' || /^(?:[a-z]:[\\/]|\\\\)/i.test(value)) value = value.replace(/\\/g, '/');
  // Escape option delimiters first, then close and reopen the graph's outer
  // single quotes around each escaped apostrophe. No shell is involved.
  return value.replace(/[\\':]/g, '\\$&').replace(/'/g, "'\\''");
}

// Keep the ASS filter spelling in exactly one place. Apart from being easier
// to audit, `filename=` prevents FFmpeg's filter-option parser from treating a
// Windows drive letter as an unnamed second option.
function createAssFilter(assPath) {
  return `ass=filename='${escapeFilterPath(assPath)}'`;
}

function formatFilterNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  return number.toFixed(3).replace(/\.?0+$/, '') || '0';
}

// A software fallback must be explicit about the *native* decoder.  Some
// downstream FFmpeg builds register CUDA wrappers as the preferred H.264/HEVC
// decoder, which makes a requested CPU fallback unexpectedly try
// h264_cuvid/hevc_cuvid and fail on a host without a usable CUDA device.
function getNativeSoftwareDecoder(sourceCodec) {
  const value = String(sourceCodec?.codec || sourceCodec || '').trim().toLowerCase();
  if (isHevcCodec(value)) return 'hevc';
  if (/(?:h\.?264|avc|x264)/.test(value)) return 'h264';
  return '';
}

function appendHardwareDecodeInputArgs(args, decoder, options = {}) {
  const value = String(decoder?.value || decoder || '').trim().toLowerCase();
  let threads = options.threads;
  if (value === 'cuda') {
    // On high-core systems FFmpeg's automatic frame threading can allocate
    // more NVDEC surfaces than the driver accepts. Preserve smaller limits.
    threads = Math.min(threads || 4, 4);
  }
  if (threads) args.push('-threads', String(threads));
  if (!value || value === 'software') {
    const nativeDecoder = getNativeSoftwareDecoder(options.sourceCodec || decoder?.codec);
    if (nativeDecoder) args.push('-c:v', nativeDecoder);
    return;
  }
  // L4T's NVIDIA V4L2 decoder is an FFmpeg input codec, not an entry in
  // `ffmpeg -hwaccels`.  It must be selected before the input and must not be
  // passed to `-hwaccel` (which stock R35 FFmpeg rejects).
  if (
    value === 'h264_nvv4l2dec' ||
    value === 'hevc_nvv4l2dec' ||
    value === 'h264_v4l2m2m' ||
    value === 'hevc_v4l2m2m'
  ) {
    args.push('-c:v', value);
    return;
  }
  const supported = new Set(['cuda', 'qsv', 'd3d11va', 'dxva2', 'vaapi', 'videotoolbox']);
  if (!supported.has(value)) {
    throw new Error(`不支持的硬件解码方式：${value}`);
  }
  args.push('-hwaccel', value);
  const device = String(options.device || '').trim();
  if (device) args.push('-hwaccel_device', device);
  // A desktop CUDA Scene filter graph consumes CUDA frames directly. Keep
  // this opt-in: ordinary CPU/ASS filters still need FFmpeg to download the
  // decoder surface automatically.
  if (value === 'cuda' && options.cudaOutput === true) {
    args.push('-hwaccel_output_format', 'cuda');
  }
}

function normalizeAvatarOverlayEntries(avatarOverlay) {
  const entries = Array.isArray(avatarOverlay?.entries) ? avatarOverlay.entries : [];
  return entries
    .map((entry) => {
      const imagePath = String(entry?.imagePath || '').trim();
      const segments = Array.isArray(entry?.segments)
        ? entry.segments
            .map((segment) => ({
              start: Number(segment?.start),
              end: Number(segment?.end),
              x1: Number(segment?.x1),
              x2: Number(segment?.x2),
              y1: Number(segment?.y1),
              y2: Number(segment?.y2)
            }))
            .filter(
              (segment) =>
                Number.isFinite(segment.start) &&
                Number.isFinite(segment.end) &&
                segment.end > segment.start &&
                [segment.x1, segment.x2, segment.y1, segment.y2].every(Number.isFinite)
            )
        : [];
      return { imagePath, segments };
    })
    .filter((entry) => entry.imagePath && entry.segments.length);
}

// `color` and a looped `movie` are infinite FFmpeg sources by default.  Keep
// their lifetime bounded to the source-time range they can affect, otherwise
// some FFmpeg builds keep waiting for the transparent side layer after the
// real video has ended.
function getAvatarLayerEnd(entries, duration, timelineOffset = 0, outputDuration = 0) {
  const clockStart = Math.max(0, Number(timelineOffset) || 0);
  const lastAvatarEnd = Math.max(
    0,
    ...entries.flatMap((entry) => entry.segments.map((segment) => Number(segment.end)).filter(Number.isFinite))
  );
  const requestedEnd = Math.max(0, Number(duration) || 0);
  const outputEnd = clockStart + Math.max(0, Number(outputDuration) || 0);
  return Math.max(clockStart + 0.001, lastAvatarEnd, requestedEnd, outputEnd);
}

function avatarMotionExpression(segments, axis, offset = 0) {
  const coordinateOne = axis === 'x' ? 'x1' : 'y1';
  const coordinateTwo = axis === 'x' ? 'x2' : 'y2';
  const ordered = [...segments].sort((left, right) => left.start - right.start || left.end - right.end);
  const motionAt = (segment) => {
    const from = Number(segment[coordinateOne]) - offset;
    const to = Number(segment[coordinateTwo]) - offset;
    if (Math.abs(to - from) < 0.001 || segment.end - segment.start < 0.001) {
      return formatFilterNumber(from);
    }
    return `${formatFilterNumber(from)}+(${formatFilterNumber(to)}-${formatFilterNumber(from)})*(t-${formatFilterNumber(
      segment.start
    )})/${formatFilterNumber(segment.end - segment.start)}`;
  };
  let expression = motionAt(ordered[ordered.length - 1]);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const segment = ordered[index];
    expression = `if(between(t\\,${formatFilterNumber(segment.start)}\\,${formatFilterNumber(segment.end)})\\,${motionAt(
      segment
    )}\\,${expression})`;
  }
  return expression;
}

function avatarGpuMotionExpression(segments, axis, offset = 0) {
  const ordered = [...segments].sort((left, right) => left.start - right.start || left.end - right.end);
  const start = Math.min(...ordered.map((segment) => segment.start));
  const end = Math.max(...ordered.map((segment) => segment.end));
  // overlay_cuda does not expose FFmpeg's timeline `enable` switch. Keep the
  // source texture off-canvas outside its own queue lifetime instead; x/y are
  // still evaluated on the 60fps main timeline, so motion remains identical.
  const hidden = axis === 'x' ? '-overlay_w' : '-overlay_h';
  return `if(between(t\\,${formatFilterNumber(start)}\\,${formatFilterNumber(end)})\\,${avatarMotionExpression(
    ordered,
    axis,
    offset
  )}\\,${hidden})`;
}

function createLeadingVideoPaddingFilter(leadingVideoPaddingSec, outputDuration) {
  const padding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  if (padding <= 0.0005) return '';
  const filters = [
    `tpad=start_duration=${formatFilterNumber(padding)}:start_mode=add:color=black`
  ];
  const duration = Math.max(0, Number(outputDuration) || 0);
  // The source can begin with audio while its first decodable video frame is
  // later.  Once the black lead-in is added, trim back to the requested clip
  // length so the next independently-rendered chunk still starts on time.
  if (duration > 0) {
    filters.push(`trim=duration=${formatFilterNumber(duration)}`, 'setpts=PTS-STARTPTS');
  }
  return `,${filters.join(',')}`;
}

// `tpad` has incompatible start-PTS behavior across FFmpeg builds when it is
// appended to a filtered stream. Avatar graphs know the probed video size, so
// generate a finite black source explicitly and concatenate it before the
// rendered source. This keeps video at the same clock on Windows and Linux.
function createExplicitLeadingVideoPaddingGraph({
  sourceLabel,
  outputLabel,
  leadingVideoPaddingSec,
  outputDuration,
  fps,
  videoWidth = 0,
  videoHeight = 0,
  prefix = 'leading_video'
} = {}) {
  const padding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  if (padding <= 0.0005) return '';
  const duration = Math.max(0, Number(outputDuration) || 0);
  const frameDuration = 1 / Math.max(1, normalizeMergeFps(fps) || 30);
  const outputTrim = duration > 0 ? `,trim=duration=${formatFilterNumber(duration)}` : '';
  const width = Math.floor(Math.max(0, Number(videoWidth) || 0) / 2) * 2;
  const height = Math.floor(Math.max(0, Number(videoHeight) || 0) / 2) * 2;
  const blackPad = `${prefix}_black_pad`;
  const mainVideo = `${prefix}_main_video`;
  if (width >= 2 && height >= 2) {
    const frameRate = normalizeMergeFps(fps) || 30;
    return [
      `color=c=black:s=${width}x${height}:r=${formatFilterNumber(frameRate)}:d=${formatFilterNumber(padding)},` +
        `format=yuv420p,setpts=PTS-STARTPTS[${blackPad}]`,
      `${sourceLabel}setpts=PTS-STARTPTS[${mainVideo}]`,
      `[${blackPad}][${mainVideo}]concat=n=2:v=1:a=0${outputTrim},setpts=PTS-STARTPTS,format=yuv420p${outputLabel}`
    ].join(';\n');
  }

  // Older internal callers did not carry probed dimensions. Keep a bounded
  // fallback for those callers; normal burn/export paths always use the finite
  // color source above.
  const padSource = `${prefix}_pad_source`;
  const mainSource = `${prefix}_main_source`;
  return [
    `${sourceLabel}split=2[${padSource}][${mainSource}]`,
    `[${padSource}]trim=duration=${formatFilterNumber(frameDuration)},setpts=PTS-STARTPTS,` +
      `geq=lum=16:cb=128:cr=128,tpad=stop_duration=${formatFilterNumber(padding)}:stop_mode=clone,` +
      `trim=duration=${formatFilterNumber(padding)},` +
      `setpts=PTS-STARTPTS[${blackPad}]`,
    `[${mainSource}]setpts=PTS-STARTPTS[${mainVideo}]`,
    `[${blackPad}][${mainVideo}]concat=n=2:v=1:a=0${outputTrim},setpts=PTS-STARTPTS,format=yuv420p${outputLabel}`
  ].join(';\n');
}

function createBurnVideoFilter(assPath, fps, options = {}) {
  // Live recordings may be VFR even when their nominal stream metadata says
  // 60fps.  Re-clocking only the rendered video to that nominal rate while
  // leaving audio on its source clock creates a steadily growing A/V offset.
  // Keep the source presentation clock unless an explicit compatibility caller
  // asks for CFR; this applies to both full-file and chunked burns.
  const targetFps = options.preserveSourceFrameTiming === false ? normalizeMergeFps(fps) : 0;
  const fpsFilter = targetFps ? `,fps=${targetFps}:start_time=0` : '';
  const timelineOffset = Math.max(0, Number(options.timelineOffset) || 0);
  const leadingVideoPaddingSec = Math.max(0, Number(options.leadingVideoPaddingSec) || 0);
  const inputTrimStartSec = Math.max(0, Number(options.inputTrimStartSec) || 0);
  const rawInputTrimEndSec = Number(options.inputTrimEndSec);
  const inputTrimEndSec = Number.isFinite(rawInputTrimEndSec) && rawInputTrimEndSec > inputTrimStartSec ? rawInputTrimEndSec : 0;
  const inputTrimFilter =
    inputTrimStartSec > 0.0005 || inputTrimEndSec > 0.0005
      ? `,trim=start=${formatFilterNumber(inputTrimStartSec)}${
          inputTrimEndSec > 0.0005 ? `:end=${formatFilterNumber(inputTrimEndSec)}` : ''
        },setpts=PTS-STARTPTS`
      : '';
  // FFmpeg 4.x on JetPack R35 accepts the keyframe guard but can reject the
  // otherwise-no-op `select='1'` variant after a seek/trim. When the guard is
  // intentionally skipped, omit select altogether rather than manufacturing
  // a pass-through filter.
  const selectFilter = options.skipInitialKeyframeGuard ? '' : ",select='if(isnan(prev_selected_t)\\,key\\,1)'";
  const sourceClockFilter = timelineOffset
    ? `,settb=AVTB,setpts=PTS-STARTPTS+${formatFilterNumber(timelineOffset)}/TB`
    : '';
  const outputClockFilter = options.resetOutputTimestamps || leadingVideoPaddingSec > 0 ? ',setpts=PTS-STARTPTS' : '';
  const leadingPaddingFilter = createLeadingVideoPaddingFilter(leadingVideoPaddingSec, options.outputDuration);
  return (
    `settb=AVTB,setpts=PTS-STARTPTS${inputTrimFilter}${selectFilter}${fpsFilter}${sourceClockFilter},` +
    `${createAssFilter(assPath)}${outputClockFilter}${leadingPaddingFilter}`
  );
}

// Jetson's rawvideo bridge can avoid `tpad` completely when the source size is
// known. This is deliberately limited to the Jetson-only raw path below;
// regular FFmpeg burns on Windows and other Linux systems retain their current
// filter behavior.
function createJetsonBurnLeadingVideoFilterGraph({
  assPath,
  fps,
  timelineOffset = 0,
  leadingVideoPaddingSec = 0,
  outputDuration = 0,
  skipInitialKeyframeGuard = false,
  inputTrimStartSec = 0,
  inputTrimEndSec = 0,
  videoWidth = 0,
  videoHeight = 0
} = {}) {
  const padding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  const width = Math.floor(Math.max(0, Number(videoWidth) || 0) / 2) * 2;
  const height = Math.floor(Math.max(0, Number(videoHeight) || 0) / 2) * 2;
  if (padding <= 0.0005 || width < 2 || height < 2) return '';
  const sourceLabel = '[jetson_burn_leading_source]';
  const sourceFilter = createBurnVideoFilter(assPath, fps, {
    timelineOffset,
    resetOutputTimestamps: true,
    // `createExplicitLeadingVideoPaddingGraph` below owns the lead-in. Keeping
    // this zero prevents R35 FFmpeg 4.x from ever seeing a tpad in this path.
    leadingVideoPaddingSec: 0,
    outputDuration,
    skipInitialKeyframeGuard,
    inputTrimStartSec,
    inputTrimEndSec
  });
  return (
    `[0:v:0]${sourceFilter},format=yuv420p${sourceLabel};\n` +
    createExplicitLeadingVideoPaddingGraph({
      sourceLabel,
      outputLabel: '[vout]',
      leadingVideoPaddingSec: padding,
      outputDuration,
      fps,
      videoWidth: width,
      videoHeight: height,
      prefix: 'jetson_burn_leading'
    })
  );
}

// CUDA Scene owns all visible UI composition.  For a leading video gap it
// needs only a black-frame clock bridge, never an ASS filter.  Keeping this
// graph separate prevents a minimal system FFmpeg from rejecting the GPU
// route merely because it was built without libass.
function createJetsonDirectRawLeadingVideoFilterGraph({
  leadingVideoPaddingSec = 0,
  outputDuration = 0,
  fps,
  videoWidth = 0,
  videoHeight = 0
} = {}) {
  const padding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  const width = Math.floor(Math.max(0, Number(videoWidth) || 0) / 2) * 2;
  const height = Math.floor(Math.max(0, Number(videoHeight) || 0) / 2) * 2;
  if (padding <= 0.0005 || width < 2 || height < 2) return '';
  const sourceLabel = '[jetson_cuda_scene_source]';
  return (
    `[0:v:0]settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p${sourceLabel};\n` +
    createExplicitLeadingVideoPaddingGraph({
      sourceLabel,
      outputLabel: '[vout]',
      leadingVideoPaddingSec: padding,
      outputDuration,
      fps,
      videoWidth: width,
      videoHeight: height,
      prefix: 'jetson_cuda_scene_leading'
    })
  );
}

function avatarSegmentAt(segment, time, coordinateOne, coordinateTwo) {
  const start = Number(segment?.start);
  const end = Number(segment?.end);
  const from = Number(segment?.[coordinateOne]);
  const to = Number(segment?.[coordinateTwo]);
  if (![start, end, from, to].every(Number.isFinite) || end <= start) {
    return Number.isFinite(from) ? from : 0;
  }
  const ratio = Math.max(0, Math.min(1, (time - start) / (end - start)));
  return from + (to - from) * ratio;
}

function clipAvatarSegments(segments, start, end) {
  return segments
    .map((segment) => {
      const segmentStart = Number(segment.start);
      const segmentEnd = Number(segment.end);
      const clippedStart = Math.max(start, segmentStart);
      const clippedEnd = Math.min(end, segmentEnd);
      if (!Number.isFinite(clippedStart) || !Number.isFinite(clippedEnd) || clippedEnd <= clippedStart) {
        return null;
      }
      return {
        start: clippedStart,
        end: clippedEnd,
        x1: avatarSegmentAt(segment, clippedStart, 'x1', 'x2'),
        x2: avatarSegmentAt(segment, clippedEnd, 'x1', 'x2'),
        y1: avatarSegmentAt(segment, clippedStart, 'y1', 'y2'),
        y2: avatarSegmentAt(segment, clippedEnd, 'y1', 'y2')
      };
    })
    .filter(Boolean);
}

function clipAvatarOverlayEntries(avatarOverlay, start, end) {
  return normalizeAvatarOverlayEntries(avatarOverlay)
    .map((entry) => ({ ...entry, segments: clipAvatarSegments(entry.segments, start, end) }))
    .filter((entry) => entry.segments.length);
}

function createChunkedAvatarOverlayFilterScript({ assPath, fps, avatarOverlay, entries, duration, chunkDuration }) {
  const safeChunkDuration = Math.max(1, Number(chunkDuration) || 0);
  if (!safeChunkDuration) return '';
  const maxSegmentEnd = Math.max(
    0,
    ...entries.flatMap((entry) => entry.segments.map((segment) => Number(segment.end)).filter(Number.isFinite))
  );
  const timelineDuration = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : maxSegmentEnd;
  const chunkCount = Math.max(1, Math.ceil(timelineDuration / safeChunkDuration));
  const panel = avatarOverlay?.panel || {};
  const panelLeft = Math.max(0, Number(panel.left) || 0);
  const panelWidth = Math.max(1, Math.ceil(Number(panel.width) || 1));
  const panelHeight = Math.max(1, Math.ceil(Number(panel.height) || 1));
  const layerFps = resolveAvatarPanelFps(fps, avatarOverlay);
  const filters = [];
  const splitLabels = Array.from({ length: chunkCount }, (_unused, index) => `[avatar_chunk_input_${index}]`).join('');
  filters.push(`[0:v]${createBurnVideoFilter(assPath, fps)},split=${chunkCount}${splitLabels}`);
  const outputLabels = [];

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const chunkStart = chunkIndex * safeChunkDuration;
    const chunkEnd = Math.min(timelineDuration, (chunkIndex + 1) * safeChunkDuration);
    const chunkLayerDuration = Math.max(0.001, chunkEnd - chunkStart);
    const chunkBase = `avatar_chunk_base_${chunkIndex}`;
    const chunkOutput = `avatar_chunk_output_${chunkIndex}`;
    outputLabels.push(`[${chunkOutput}]`);
    filters.push(
      `[avatar_chunk_input_${chunkIndex}]trim=start=${formatFilterNumber(chunkStart)}:end=${formatFilterNumber(chunkEnd)}[${chunkBase}]`
    );
    const chunkEntries = entries
      .map((entry) => ({ ...entry, segments: clipAvatarSegments(entry.segments, chunkStart, chunkEnd) }))
      .filter((entry) => entry.segments.length);

    if (!chunkEntries.length) {
      filters.push(`[${chunkBase}]format=yuv420p,setpts=PTS-STARTPTS[${chunkOutput}]`);
      continue;
    }

    const firstLayer = `avatar_chunk_layer_${chunkIndex}_0`;
    filters.push(
      `color=c=black@0.0:s=${panelWidth}x${panelHeight}:r=${layerFps}:d=${formatFilterNumber(chunkLayerDuration)},format=rgba,settb=AVTB,setpts=PTS-STARTPTS+${formatFilterNumber(
        chunkStart
      )}/TB[${firstLayer}]`
    );
    let previousLayer = firstLayer;
    for (let entryIndex = 0; entryIndex < chunkEntries.length; entryIndex += 1) {
      const entry = chunkEntries[entryIndex];
      const imageLabel = `avatar_chunk_image_${chunkIndex}_${entryIndex}`;
      const nextLayer = `avatar_chunk_layer_${chunkIndex}_${entryIndex + 1}`;
      const start = Math.min(...entry.segments.map((segment) => segment.start));
      const end = Math.max(...entry.segments.map((segment) => segment.end));
      filters.push(
        `movie='${escapeFilterPath(entry.imagePath)}',loop=loop=-1:size=1:start=0,trim=duration=${formatFilterNumber(
          chunkLayerDuration
        )},settb=AVTB,setpts=PTS-STARTPTS,format=rgba[${imageLabel}]`
      );
      filters.push(
        `[${previousLayer}][${imageLabel}]overlay=` +
          `x='${avatarMotionExpression(entry.segments, 'x', panelLeft)}':` +
          `y='${avatarMotionExpression(entry.segments, 'y')}':` +
          `enable='between(t\\,${formatFilterNumber(start)}\\,${formatFilterNumber(end)})':` +
          `eof_action=repeat:repeatlast=1:format=auto[${nextLayer}]`
      );
      previousLayer = nextLayer;
    }
    filters.push(
      `[${chunkBase}][${previousLayer}]overlay=x=${formatFilterNumber(panelLeft)}:y=0:` +
        'eof_action=pass:repeatlast=0:format=auto,format=yuv420p,setpts=PTS-STARTPTS' +
        `[${chunkOutput}]`
    );
  }

  filters.push(`${outputLabels.join('')}concat=n=${chunkCount}:v=1:a=0,format=yuv420p[vout]`);
  return `${filters.join(';\n')}\n`;
}

// CPU and hybrid rendering build avatar artwork in a transparent side-panel
// stream and composite it once above ASS. CUDA's overlay filter cannot
// chain a transparent alpha main input, so its full-GPU path composites the
// same circles directly onto the already-rendered ASS video. The vector
// portrait beneath remains the failure fallback in every path.
function createAvatarOverlayFilterScript({
  assPath,
  fps,
  avatarOverlay,
  gpuComposite = false,
  gpuCompositeBackend = '',
  gpuOutputToCpu = false,
  duration,
  chunkDuration,
  timelineOffset = 0,
  resetOutputTimestamps = false,
  leadingVideoPaddingSec = 0,
  outputDuration = 0,
  skipInitialKeyframeGuard = false,
  inputTrimStartSec = 0,
  inputTrimEndSec = 0,
  preserveSourceFrameTiming = false
} = {}) {
  const entries = normalizeAvatarOverlayEntries(avatarOverlay);
  if (!entries.length) return '';
  // Existing callers only passed gpuComposite=true for CUDA. Preserve that
  // contract while allowing newer callers to explicitly request a hybrid
  // final-blend backend.
  const requestedCompositeBackend = normalizeAvatarCompositeBackend(gpuCompositeBackend);
  const avatarCompositeBackend = gpuComposite ? requestedCompositeBackend || 'cuda' : '';
  const cudaAvatarComposite = avatarCompositeBackend === 'cuda';
  const finalBlendProfile = cudaAvatarComposite ? null : getAvatarCompositeGraphProfile(avatarCompositeBackend);
  if (!gpuComposite && Number(chunkDuration) > 0) {
    return createChunkedAvatarOverlayFilterScript({ assPath, fps, avatarOverlay, entries, duration, chunkDuration });
  }
  const sourceClockOffset = Math.max(0, Number(timelineOffset) || 0);
  const layerEnd = getAvatarLayerEnd(entries, duration, sourceClockOffset, outputDuration);
  const layerDuration = Math.max(0.001, layerEnd - sourceClockOffset);
  const panelClockFilter = sourceClockOffset
    ? `settb=AVTB,setpts=PTS-STARTPTS+${formatFilterNumber(sourceClockOffset)}/TB`
    : 'settb=AVTB,setpts=PTS-STARTPTS';
  const imageClockFilter = sourceClockOffset
    ? `,settb=AVTB,setpts=PTS-STARTPTS+${formatFilterNumber(sourceClockOffset)}/TB`
    : '';
  const leadingVideoPadding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  const usesExplicitLeadingPadding = leadingVideoPadding > 0.0005;
  const outputClockFilter = resetOutputTimestamps || sourceClockOffset || leadingVideoPadding > 0 ? ',setpts=PTS-STARTPTS' : '';
  const outputLabel = usesExplicitLeadingPadding ? '[avatar_leading_source]' : '[vout]';
  const panel = avatarOverlay?.panel || {};
  const panelLeft = Math.max(0, Number(panel.left) || 0);
  const panelWidth = Math.max(1, Math.ceil(Number(panel.width) || 1));
  const panelHeight = Math.max(1, Math.ceil(Number(panel.height) || 1));
  // Portraits are animated inside a small transparent side panel. Reusing
  // those frames on a 60/120fps main video is visually equivalent but
  // removes a large amount of CPU blending work on all machines.
  const layerFps = cudaAvatarComposite ? normalizeMergeFps(fps) || 30 : resolveAvatarPanelFps(fps, avatarOverlay);
  const filters = [
    cudaAvatarComposite
      ? `[0:v]${createBurnVideoFilter(assPath, fps, {
        timelineOffset: sourceClockOffset,
        skipInitialKeyframeGuard,
        inputTrimStartSec,
        inputTrimEndSec,
        preserveSourceFrameTiming
      // ASS rendering commonly preserves the source NV12 format.  CUDA's
      // overlay filter cannot composite the alpha avatar upload (YUVA420P)
      // directly over that NV12 surface, even though both are valid CUDA
      // frames.  Normalize the rendered main layer before uploading so the
      // two CUDA inputs use the YUV420 family expected by overlay_cuda.
      })},format=yuv420p,hwupload_cuda[avatar_layer_0]`
      : `[0:v]${createBurnVideoFilter(assPath, fps, {
          timelineOffset: sourceClockOffset,
          skipInitialKeyframeGuard,
          inputTrimStartSec,
          inputTrimEndSec,
          preserveSourceFrameTiming
        })}[burn_base]`
  ];
  if (!cudaAvatarComposite) {
    filters.push(
      `color=c=black@0.0:s=${panelWidth}x${panelHeight}:r=${layerFps}:d=${formatFilterNumber(
        layerDuration
      )},format=rgba,${panelClockFilter}[avatar_layer_0]`
    );
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const imageLabel = `avatar_image_${index}`;
    const previousLayer = `avatar_layer_${index}`;
    const nextLayer = `avatar_layer_${index + 1}`;
    const start = Math.min(...entry.segments.map((segment) => segment.start));
    const end = Math.max(...entry.segments.map((segment) => segment.end));
    filters.push(
      `movie='${escapeFilterPath(entry.imagePath)}',loop=loop=-1:size=1:start=0,trim=duration=${formatFilterNumber(
        layerDuration
      )},settb=AVTB,setpts=PTS-STARTPTS,format=rgba${imageClockFilter}${cudaAvatarComposite ? ',hwupload_cuda' : ''}[${imageLabel}]`
    );
    if (cudaAvatarComposite) {
      filters.push(
        `[${previousLayer}][${imageLabel}]overlay_cuda=` +
          `x='${avatarGpuMotionExpression(entry.segments, 'x')}':` +
          `y='${avatarGpuMotionExpression(entry.segments, 'y')}':` +
          `eof_action=repeat:repeatlast=1[${nextLayer}]`
      );
    } else {
      filters.push(
        `[${previousLayer}][${imageLabel}]overlay=` +
          `x='${avatarMotionExpression(entry.segments, 'x', panelLeft)}':` +
          `y='${avatarMotionExpression(entry.segments, 'y')}':` +
          `enable='between(t\\,${formatFilterNumber(start)}\\,${formatFilterNumber(end)})':` +
          `eof_action=repeat:repeatlast=1:format=auto[${nextLayer}]`
      );
    }
  }
  if (cudaAvatarComposite) {
    filters.push(
      `[avatar_layer_${entries.length}]scale_cuda=format=yuv420p${
        usesExplicitLeadingPadding || gpuOutputToCpu ? ',hwdownload,format=yuv420p' : ''
      }${outputClockFilter}${outputLabel}`
    );
  } else if (finalBlendProfile) {
    // VA-API/Vulkan/OpenCL cannot reliably evaluate the per-avatar motion
    // expressions used by overlay_cuda. Keep that inexpensive small panel
    // on the CPU, then move the costly full-frame alpha blend to the
    // validated GPU backend.
    filters.push(
      `[burn_base]format=${finalBlendProfile.baseFormat},hwupload[avatar_gpu_base]`,
      `[avatar_layer_${entries.length}]format=${finalBlendProfile.panelFormat},hwupload[avatar_gpu_panel]`,
      `[avatar_gpu_base][avatar_gpu_panel]${finalBlendProfile.overlay}=x=${formatFilterNumber(panelLeft)}:y=0,` +
        `${finalBlendProfile.download}${outputClockFilter}${outputLabel}`
    );
  } else {
    filters.push(
      `[burn_base][avatar_layer_${entries.length}]overlay=x=${formatFilterNumber(panelLeft)}:y=0:` +
        `eof_action=pass:repeatlast=0:format=auto,format=yuv420p${outputClockFilter}${outputLabel}`
    );
  }
  if (usesExplicitLeadingPadding) {
    filters.push(
      createExplicitLeadingVideoPaddingGraph({
        sourceLabel: outputLabel,
        outputLabel: '[vout]',
        leadingVideoPaddingSec: leadingVideoPadding,
        outputDuration,
        fps,
        videoWidth: avatarOverlay?.videoWidth,
        videoHeight: avatarOverlay?.videoHeight,
        prefix: 'avatar_leading'
      })
    );
  }
  return `${filters.join(';\n')}\n`;
}

// Build only the filter graph needed for one source-time window.  This is
// intentionally separate from the legacy all-in-one chunk graph above: long
// recordings must not make FFmpeg parse thousands of windows in one process.
function createAvatarOverlayChunkFilterScript({
  assPath,
  fps,
  avatarOverlay,
  chunkStart,
  chunkEnd,
  timelineOffset,
  leadingVideoPaddingSec = 0,
  outputDuration = 0,
  inputTrimStartSec = 0,
  inputTrimEndSec = 0,
  preserveSourceFrameTiming = true,
  gpuComposite = false,
  gpuCompositeBackend = '',
  gpuOutputToCpu = false
} = {}) {
  const start = Math.max(0, Number(chunkStart) || 0);
  const end = Number(chunkEnd);
  const entries = clipAvatarOverlayEntries(avatarOverlay, start, end);
  const sourceClockOffset = Math.max(0, Number.isFinite(Number(timelineOffset)) ? Number(timelineOffset) : start);
  const leadingVideoPadding = Math.max(0, Number(leadingVideoPaddingSec) || 0);
  if (!entries.length) {
    const outputLabel = leadingVideoPadding > 0.0005 ? '[chunk_leading_source]' : '[vout]';
    const sourceFilter = `[0:v]${createBurnVideoFilter(assPath, fps, {
        timelineOffset: sourceClockOffset,
        skipInitialKeyframeGuard: true,
        resetOutputTimestamps: true,
        inputTrimStartSec,
        inputTrimEndSec,
        preserveSourceFrameTiming
      })},format=yuv420p${outputLabel}`;
    if (leadingVideoPadding <= 0.0005) return `${sourceFilter}\n`;
    return (
      `${sourceFilter};\n` +
      `${createExplicitLeadingVideoPaddingGraph({
        sourceLabel: outputLabel,
        outputLabel: '[vout]',
        leadingVideoPaddingSec: leadingVideoPadding,
        outputDuration,
        fps,
        videoWidth: avatarOverlay?.videoWidth,
        videoHeight: avatarOverlay?.videoHeight,
        prefix: 'chunk_leading'
      })}\n`
    );
  }
  return createAvatarOverlayFilterScript({
    assPath,
    fps,
    avatarOverlay: { ...(avatarOverlay || {}), entries },
    gpuComposite,
    gpuCompositeBackend,
    gpuOutputToCpu,
    timelineOffset: sourceClockOffset,
    resetOutputTimestamps: true,
    leadingVideoPaddingSec,
    outputDuration,
    skipInitialKeyframeGuard: true,
    inputTrimStartSec,
    inputTrimEndSec,
    preserveSourceFrameTiming
  });
}

function createRecordingArgs({ streamUrl, headers, outputPath, maxDurationSec, streamProtocol, streamFormat }) {
  const args = [
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:2',
    '-n',
    '-fflags',
    '+discardcorrupt',
    '-rw_timeout',
    '30000000'
  ];
  // Do not let FFmpeg transparently reconnect into the same Matroska file.
  // A reconnect can restart source timestamps and make one segment internally
  // discontinuous.  The service owns reconnects and starts a fresh segment.
  args.push('-user_agent', USER_AGENT, '-headers', headers, '-i', streamUrl);
  if (Number.isFinite(Number(maxDurationSec)) && Number(maxDurationSec) > 0) {
    args.push('-t', formatFfmpegSeconds(maxDurationSec));
  }
  args.push(
    '-ignore_unknown',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c',
    'copy',
    '-dn',
    '-sn',
    '-f',
    'matroska',
    outputPath
  );
  return args;
}

function createMp4FinalizeArgs({ inputPath, outputPath, streamCodec }) {
  const args = [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    '-i',
    inputPath,
    '-ignore_unknown',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c',
    'copy',
    '-dn',
    '-sn',
    '-avoid_negative_ts',
    'make_zero'
  ];
  if (isHevcCodec(streamCodec)) {
    args.push('-tag:v', 'hvc1');
  }
  args.push('-movflags', '+faststart', outputPath);
  return args;
}

function createBurnArgs({
  cleanPath,
  assPath,
  burnedPath,
  codec,
  crf,
  container,
  startTime,
  duration,
  fps,
  avatarOverlay,
  inputSeek = false,
  inputSeekPrerollSec = 0,
  inputTrimStartSec = 0,
  inputTrimEndSec = 0,
  timelineOffset = 0,
  leadingVideoPaddingSec = 0,
  leadingAudioPaddingSec = 0,
  includeAudio = true,
  copyAudio = false,
  decoder = 'software',
  sourceCodec = '',
  sceneCuda = false,
  sceneCudaDecode = sceneCuda
}) {
  const hasStart = Number.isFinite(Number(startTime)) && Number(startTime) > 0;
  const hasDuration = Number.isFinite(Number(duration)) && Number(duration) > 0;
  // For independently rendered chunks, seek close to the boundary quickly.
  // The generated filter graph trims this short preroll before assigning the
  // source clock, so a preceding long-GOP keyframe cannot leak into a chunk.
  const inputSeekPreroll = inputSeek && hasStart
    ? Math.min(Number(startTime), Math.max(0, Number(inputSeekPrerollSec) || 0))
    : 0;
  const inputSeekStart = Math.max(0, Number(startTime) - inputSeekPreroll);
  const hasFilterScript = Boolean(String(avatarOverlay?.filterScriptPath || '').trim());
  const avatarEntries = hasFilterScript ? normalizeAvatarOverlayEntries(avatarOverlay) : [];
  const gpuAvatarComposite = Boolean(avatarEntries.length && avatarOverlay?.gpuComposite);
  const avatarCompositeBackend = gpuAvatarComposite
    ? normalizeAvatarCompositeBackend(avatarOverlay?.gpuCompositeBackend) || 'cuda'
    : '';
  const args = ['-hide_banner', '-nostats', '-progress', 'pipe:2', '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err'];
  const sceneCudaDevice = sceneCuda ? 'br2k_scene_cuda' : '';
  if (sceneCuda) {
    args.push('-init_hw_device', `cuda=${sceneCudaDevice}:0`, '-filter_hw_device', sceneCudaDevice);
  }
  const avatarCompositeDevice = appendAvatarCompositeDeviceArgs(
    args,
    avatarCompositeBackend,
    avatarOverlay?.gpuCompositeDevice
  );
  appendHardwareDecodeInputArgs(args, decoder, {
    device: sceneCuda && String(decoder?.value || decoder || '').toLowerCase() === 'cuda'
      ? sceneCudaDevice
      : avatarCompositeBackend === 'cuda' && decoder === 'cuda' ? avatarCompositeDevice : '',
    sourceCodec,
    cudaOutput: sceneCuda && sceneCudaDecode && String(decoder?.value || decoder || '').toLowerCase() === 'cuda'
  });
  if (inputSeek && hasStart) {
    args.push('-ss', formatFrameSeek(inputSeekStart, cleanPath, fps));
  }
  args.push('-i', cleanPath);
  if (!inputSeek && hasStart) {
    args.push('-ss', formatFfmpegSeconds(startTime));
  }
  if (hasDuration) {
    args.push('-t', formatFfmpegSeconds(duration));
  }
  if (hasFilterScript) {
    args.push('-filter_complex_script', avatarOverlay.filterScriptPath, '-map', '[vout]');
    if (includeAudio) args.push('-map', '0:a?');
  } else {
    args.push('-map', '0:v:0');
    if (includeAudio) args.push('-map', '0:a?');
    args.push(
      '-vf',
      createBurnVideoFilter(assPath, fps, {
        timelineOffset,
        resetOutputTimestamps: Boolean(inputSeek) || Math.max(0, Number(leadingVideoPaddingSec) || 0) > 0,
        leadingVideoPaddingSec,
        outputDuration: duration,
        skipInitialKeyframeGuard: Boolean(inputSeek),
        inputTrimStartSec,
        inputTrimEndSec
      })
    );
  }
  appendWhitelistedVideoEncoderArgs(args, { codec, crf, preset: 'medium' });

  args.push('-avoid_negative_ts', 'make_zero');

  if (container === 'mp4') {
    if (isHevcCodec(codec)) {
      args.push('-tag:v', 'hvc1');
    }
    args.push('-movflags', '+faststart');
  }

  if (includeAudio) {
    const audioPaddingMs = Math.max(0, Math.round((Number(leadingAudioPaddingSec) || 0) * 1000));
    // A full AAC source can be muxed untouched. This is both faster and keeps
    // its exact sample clock. Clipped/padded exports still need re-encoding,
    // but must never use async resampling (which can silently alter timing).
    if (copyAudio && audioPaddingMs <= 0) {
      args.push('-c:a', 'copy');
    } else {
      const audioFilters = ['aresample=48000', 'asetpts=PTS-STARTPTS'];
      if (audioPaddingMs > 0) audioFilters.push(`adelay=${audioPaddingMs}:all=1`);
      audioFilters.push('asetpts=PTS-STARTPTS');
      args.push(
        '-af',
        audioFilters.join(','),
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ac',
        '2'
      );
    }
  } else {
    args.push('-an');
  }
  args.push(burnedPath);
  return args;
}

// Jetson's L4T FFmpeg package commonly has NVIDIA V4L2 *decode* support but
// not an encoder.  Render the existing FFmpeg filter graph to raw I420 and
// stream it into the proven nvv4l2 GStreamer encoder instead of buffering a
// multi-gigabyte raw intermediate on disk.
function createBurnRawVideoArgs({
  cleanPath,
  assPath,
  fps,
  avatarOverlay,
  startTime,
  duration,
  inputSeek = false,
  inputSeekPrerollSec = 0,
  inputTrimStartSec = 0,
  inputTrimEndSec = 0,
  timelineOffset = 0,
  leadingVideoPaddingSec = 0,
  decoder = 'software',
  sourceCodec = '',
  videoWidth = 0,
  videoHeight = 0,
  directRaw = false,
  normalizeFrameClock = false
}) {
  const hasStart = Number.isFinite(Number(startTime)) && Number(startTime) > 0;
  const hasDuration = Number.isFinite(Number(duration)) && Number(duration) > 0;
  const inputSeekPreroll = inputSeek && hasStart
    ? Math.min(Number(startTime), Math.max(0, Number(inputSeekPrerollSec) || 0))
    : 0;
  const inputSeekStart = Math.max(0, Number(startTime) - inputSeekPreroll);
  const hasFilterScript = Boolean(String(avatarOverlay?.filterScriptPath || '').trim());
  const avatarEntries = hasFilterScript ? normalizeAvatarOverlayEntries(avatarOverlay) : [];
  const gpuAvatarComposite = Boolean(avatarEntries.length && avatarOverlay?.gpuComposite);
  const avatarCompositeBackend = gpuAvatarComposite
    ? normalizeAvatarCompositeBackend(avatarOverlay?.gpuCompositeBackend) || 'cuda'
    : '';
  const args = ['-hide_banner', '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err'];
  const avatarCompositeDevice = appendAvatarCompositeDeviceArgs(
    args,
    avatarCompositeBackend,
    avatarOverlay?.gpuCompositeDevice
  );
  appendHardwareDecodeInputArgs(args, decoder, {
    device: avatarCompositeBackend === 'cuda' && decoder === 'cuda' ? avatarCompositeDevice : '',
    sourceCodec
  });
  if (inputSeek && hasStart) args.push('-ss', formatFrameSeek(inputSeekStart, cleanPath, fps));
  args.push('-i', cleanPath);
  if (!inputSeek && hasStart) args.push('-ss', formatFfmpegSeconds(startTime));
  if (hasDuration) args.push('-t', formatFfmpegSeconds(duration));
  if (directRaw) {
    // The CUDA Scene helper consumes clean I420 and owns all Scene drawing.
    // Do not let the compatibility ASS/filter path leak into this producer:
    // some Jetson system FFmpeg builds lack libass entirely.
    const leadingGraph = createJetsonDirectRawLeadingVideoFilterGraph({
      leadingVideoPaddingSec,
      outputDuration: duration,
      fps,
      videoWidth,
      videoHeight
    });
    // Output -r alone can terminate before a sparse VFR window's boundary.
    // Materialize its clock before rawvideo drops timestamps, holding the
    // last valid picture through gaps while Scene/audio keep advancing.
    const clock = normalizeFrameClock && hasDuration
      ? `fps=${formatGstreamerFramerate(fps)}:start_time=0,tpad=stop_mode=clone:stop_duration=${formatFfmpegSeconds(duration)},trim=duration=${formatFfmpegSeconds(duration)}`
      : '';
    if (leadingGraph) args.push('-filter_complex', clock
      ? leadingGraph.replace(/\[vout\]\s*$/, '[raw_clock_input]') + `;[raw_clock_input]${clock}[vout]`
      : leadingGraph, '-map', '[vout]');
    else {
      args.push('-map', '0:v:0');
      if (clock) args.push('-vf', clock);
    }
  } else if (hasFilterScript) {
    args.push('-filter_complex_script', avatarOverlay.filterScriptPath, '-map', '[vout]');
  } else {
    const jetsonLeadingGraph = createJetsonBurnLeadingVideoFilterGraph({
      assPath,
      fps,
      timelineOffset,
      leadingVideoPaddingSec,
      outputDuration: duration,
      skipInitialKeyframeGuard: Boolean(inputSeek),
      inputTrimStartSec,
      inputTrimEndSec,
      videoWidth: videoWidth || avatarOverlay?.videoWidth,
      videoHeight: videoHeight || avatarOverlay?.videoHeight
    });
    if (jetsonLeadingGraph) {
      args.push('-filter_complex', jetsonLeadingGraph, '-map', '[vout]');
    } else {
      args.push(
        '-map',
        '0:v:0',
        '-vf',
        createBurnVideoFilter(assPath, fps, {
          timelineOffset,
          resetOutputTimestamps: Boolean(inputSeek) || Math.max(0, Number(leadingVideoPaddingSec) || 0) > 0,
          leadingVideoPaddingSec,
          outputDuration: duration,
          skipInitialKeyframeGuard: Boolean(inputSeek),
          inputTrimStartSec,
          inputTrimEndSec
        })
      );
    }
  }
  // Rawvideo carries no timestamps.  Force the same CFR that rawvideoparse
  // will assign downstream so a VFR source cannot silently drift against the
  // separately muxed source audio.
  args.push(
    '-an',
    '-r',
    formatGstreamerFramerate(fps),
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'rawvideo',
    'pipe:1'
  );
  return args;
}

// Native Jetson decoding deliberately lives in GStreamer.  NVIDIA's distro
// FFmpeg is not the Scene Graph renderer: it is inconsistent across JetPack
// releases and must never be used as the authority for NVDEC availability.
// The downstream ffmpeg-full stage owns the finite output duration. It closes
// the raw pipe once enough frames have been rendered; a decoder-side EPIPE is
// therefore expected and must not be mistaken for an NVDEC failure.
function createJetsonNativeDecodeArgs({
  cleanPath,
  sourceCodec,
  width,
  height,
  fps,
  converter = 'nvvidconv',
  helperMode = false,
  startTime = 0,
  duration = 0
} = {}) {
  const normalizedConverter = String(converter || '').trim();
  const parser = isHevcCodec(sourceCodec) ? 'h265parse' : 'h264parse';
  const outputWidth = makeEvenDimension(width);
  const outputHeight = makeEvenDimension(height);
  if (!cleanPath || !outputWidth || !outputHeight || !['nvvidconv', 'nvvideoconvert'].includes(normalizedConverter)) {
    throw new Error('Jetson GStreamer 硬解缺少输入、画面尺寸或 nvvidconv。');
  }
  if (helperMode) {
    return [
      '--decode-native', '--input', String(cleanPath), '--codec', isHevcCodec(sourceCodec) ? 'hevc' : 'h264',
      '--width', String(outputWidth), '--height', String(outputHeight), '--fps', String(formatGstreamerFramerate(fps)),
      '--start', String(Math.max(0, Number(startTime) || 0)), '--duration', String(Math.max(0.001, Number(duration) || 0)),
      '--converter', normalizedConverter, '--output-fd', '3'
    ];
  }
  return [
    '-q', '-e', 'filesrc', `location=${cleanPath}`, '!', 'qtdemux', 'name=demux',
    // Fragmented MP4s can name their first video pad video_1 rather than
    // video_0. Let gst-launch select the parser-compatible dynamic pad.
    'demux.', '!', parser, '!', 'nvv4l2decoder', '!', normalizedConverter, '!',
    // Do not force the probe's rounded FPS back onto decoded NVMM frames:
    // 59.99 metadata for a true 60/1 MP4 makes Jetson reject caps negotiation.
    // The raw stream has no timestamps; ffmpeg-full assigns the requested CFR.
    'video/x-raw,format=I420',
    // Jetson multimedia libraries can print non-GStreamer diagnostics to
    // stdout. Reserve fd 3 for raw frames so those messages cannot corrupt
    // the I420 stream consumed by ffmpeg-full.
    '!', 'fdsink', 'fd=3'
  ];
}

// The middle stage of Jetson's production path.  It reads decoded I420 from
// stdin, applies the *same* complete ffmpeg-full Scene Graph script as Web/ASS
// exports, then writes I420 to the hardware encoder.  There is intentionally
// no decoder selection here: decoding has already happened in GStreamer.
function createBurnRawSceneFromPipeArgs({
  filterScriptPath,
  fps,
  width,
  height,
  duration
} = {}) {
  const outputWidth = makeEvenDimension(width);
  const outputHeight = makeEvenDimension(height);
  const outputDuration = Math.max(0, Number(duration) || 0);
  if (!filterScriptPath || !outputWidth || !outputHeight || !outputDuration) {
    throw new Error('Jetson Scene Graph I420 渲染缺少滤镜脚本或画面尺寸。');
  }
  return [
    '-hide_banner', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
    '-video_size', `${outputWidth}x${outputHeight}`, '-framerate', formatGstreamerFramerate(fps), '-i', 'pipe:0',
    '-filter_complex_script', filterScriptPath, '-map', '[vout]', '-t', formatFfmpegSeconds(outputDuration), '-an', '-r', formatGstreamerFramerate(fps),
    '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1'
  ];
}

function createJetsonGstreamerEncodeArgs({ codec, width, height, rawWidth = width, rawHeight = height, fps, quality, outputPath, preview = false, converter = 'nvvidconv', container = '' }) {
  const encoder = getJetsonGstreamerEncoder(codec);
  const outputWidth = makeEvenDimension(width);
  const outputHeight = makeEvenDimension(height);
  const normalizedConverter = String(converter || '').trim();
  if (!encoder || !outputWidth || !outputHeight || !outputPath || !['nvvidconv', 'nvvideoconvert'].includes(normalizedConverter)) {
    throw new Error('Jetson GStreamer 编码缺少有效的编码器、画面尺寸或输出路径。');
  }
  const hevc = isHevcCodec(codec);
  const parser = hevc ? 'h265parse' : 'h264parse';
  const isMkv = String(container).toLowerCase() === 'mkv';
  const encodedCaps = hevc
    ? `video/x-h265,stream-format=${isMkv ? 'hvc1' : 'byte-stream'},alignment=au`
    : `video/x-h264,stream-format=${isMkv ? 'avc' : 'byte-stream'},alignment=au`;
  return [
    '-q',
    '-e',
    'fdsrc',
    'fd=0',
    'blocksize=1048576',
    '!',
    'rawvideoparse',
    `width=${makeEvenDimension(rawWidth)}`,
    `height=${makeEvenDimension(rawHeight)}`,
    'format=i420',
    `framerate=${formatGstreamerFramerate(fps)}`,
    '!',
    normalizedConverter,
    '!',
    `video/x-raw(memory:NVMM),format=NV12,width=${outputWidth},height=${outputHeight}`,
    '!',
    encoder,
    `bitrate=${getJetsonGstreamerBitrate(quality, codec, { preview })}`,
    '!',
    parser,
    '!',
    encodedCaps,
    '!',
    ...(isMkv ? ['matroskamux', 'streamable=true', '!'] : []),
    'filesink',
    `location=${outputPath}`
  ];
}

function createBurnEncodedVideoMuxArgs({
  encodedVideoPath,
  cleanPath,
  outputPath,
  codec,
  sourceCodec = '',
  fps,
  startTime,
  duration,
  container,
  preserveVideoTimestamps = false,
  leadingAudioPaddingSec = 0,
  includeAudio = true,
  copyAudio = false
}) {
  const hasStart = Number.isFinite(Number(startTime)) && Number(startTime) > 0;
  const hasDuration = Number.isFinite(Number(duration)) && Number(duration) > 0;
  const args = [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err'
  ];
  const keepVideoTimestamps = preserveVideoTimestamps || /\.mkv$/i.test(String(encodedVideoPath || ''));
  if (!keepVideoTimestamps) args.push('-r', formatGstreamerFramerate(fps));
  // This stage stream-copies video, but FFmpeg may still initialize a decoder
  // while probing its inputs. Keep ARM64 builds from silently selecting a
  // CUDA wrapper when the Jetson pipeline deliberately uses CPU decoding.
  const encodedDecoder = keepVideoTimestamps ? '' : getNativeSoftwareDecoder(codec);
  if (encodedDecoder) args.push('-c:v', encodedDecoder);
  args.push('-i', encodedVideoPath);
  if (includeAudio) {
    if (hasStart) args.push('-ss', formatFfmpegSeconds(startTime));
    const cleanDecoder = getNativeSoftwareDecoder(sourceCodec);
    if (cleanDecoder) args.push('-c:v', cleanDecoder);
    args.push('-i', cleanPath);
  }
  if (hasDuration) args.push('-t', formatFfmpegSeconds(duration));
  args.push('-map', '0:v:0');
  if (includeAudio) {
    const audioPaddingMs = Math.max(0, Math.round((Number(leadingAudioPaddingSec) || 0) * 1000));
    if (copyAudio && audioPaddingMs <= 0) {
      // Legacy elementary H26x callers have no container timestamps. MKV
      // intermediates keep their own PTS, while the explicit output -t above
      // remains authoritative for the final clip duration.
      args.push('-map', '1:a?', '-c:a', 'copy');
    } else {
      const audioFilters = ['aresample=48000', 'asetpts=PTS-STARTPTS'];
      if (audioPaddingMs > 0) audioFilters.push(`adelay=${audioPaddingMs}:all=1`);
      if (hasDuration) audioFilters.push(`atrim=duration=${formatFfmpegSeconds(duration)}`);
      audioFilters.push('asetpts=PTS-STARTPTS');
      args.push('-map', '1:a?', '-af', audioFilters.join(','), '-c:a', 'aac', '-b:a', '160k', '-ac', '2');
    }
  } else {
    args.push('-an');
  }
  args.push('-c:v', 'copy', '-dn', '-sn', '-avoid_negative_ts', 'make_zero');
  if (container === 'mp4') {
    if (isHevcCodec(codec)) args.push('-tag:v', 'hvc1');
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

function createBurnAudioMuxArgs({
  concatPath,
  cleanPath,
  outputPath,
  codec,
  sourceCodec = '',
  crf,
  startTime,
  duration,
  container,
  leadingAudioPaddingSec = 0,
  includeAudio = true,
  copyAudio = false,
  endAtVideoEof = true
}) {
  const hasStart = Number.isFinite(Number(startTime)) && Number(startTime) > 0;
  const hasDuration = Number.isFinite(Number(duration)) && Number(duration) > 0;
  const args = [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    '-f',
    'concat',
    '-safe',
    '0'
  ];
  const concatDecoder = getNativeSoftwareDecoder(codec);
  if (concatDecoder) args.push('-c:v', concatDecoder);
  args.push('-i', concatPath);
  if (includeAudio) {
    if (hasStart) args.push('-ss', formatFfmpegSeconds(startTime));
    const cleanDecoder = getNativeSoftwareDecoder(sourceCodec);
    if (cleanDecoder) args.push('-c:v', cleanDecoder);
    args.push('-i', cleanPath);
  }
  if (hasDuration) args.push('-t', formatFfmpegSeconds(duration));
  args.push('-map', '0:v:0');
  if (includeAudio) {
    const audioPaddingMs = Math.max(0, Math.round((Number(leadingAudioPaddingSec) || 0) * 1000));
    if (copyAudio && audioPaddingMs <= 0) {
      args.push('-map', '1:a?', '-c:a', 'copy');
      if (!hasDuration) args.push('-shortest');
    } else {
      const audioFilters = ['aresample=48000', 'asetpts=PTS-STARTPTS'];
      if (audioPaddingMs > 0) audioFilters.push(`adelay=${audioPaddingMs}:all=1`);
      // A live stream may finish its audio packets before its final video
      // frames. The requested clip clock owns the mux endpoint; never let
      // -shortest discard already-rendered frames to match that audio tail.
      // Bound padding by timestamp rather than decoded sample count: live
      // AAC timestamps can contain small gaps or overlaps at the stream end.
      if (hasDuration) audioFilters.push('apad',
        `atrim=duration=${formatFfmpegSeconds(duration)}`);
      audioFilters.push('asetpts=PTS-STARTPTS');
      args.push(
        '-map',
        '1:a?',
        '-af',
        audioFilters.join(','),
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ac',
        '2'
      );
      // Callers with a verified clip window can use -t alone. Older FFmpeg
      // versions can drop delayed copied video packets when -shortest is set.
      if (endAtVideoEof) args.push('-shortest');
    }
  } else {
    args.push('-an');
  }
  args.push('-c:v', 'copy', '-dn', '-sn', '-avoid_negative_ts', 'make_zero');
  if (container === 'mp4') {
    if (isHevcCodec(codec)) args.push('-tag:v', 'hvc1');
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

function createPreviewHlsArgs({
  inputPath,
  playlistPath,
  segmentPattern,
  codec,
  decoder = 'software',
  sourceCodec = '',
  copyVideo = false,
  duration = 0
}) {
  const args = [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err'
  ];
  if (!copyVideo) appendHardwareDecodeInputArgs(args, decoder, { sourceCodec });
  args.push('-i', inputPath, '-map', '0:v:0', '-map', '0:a:0?');
  if (Number(duration) > 0) args.push('-t', formatFfmpegSeconds(duration));
  if (copyVideo) {
    if (getNativeSoftwareDecoder(sourceCodec) !== 'h264') throw new Error('仅支持直接封装 H.264 临时录像预览。');
    args.push('-c:v', 'copy');
  } else {
    args.push('-vf', `${createBoundedEvenScaleFilter(1280, 720)},format=yuv420p`);
    appendWhitelistedVideoEncoderArgs(args, { codec, quality: 28, preset: 'veryfast', preview: true });
  }
  args.push(
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ac',
    '2',
    '-dn',
    '-sn',
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_list_size',
    '0',
    '-hls_segment_filename',
    segmentPattern,
    playlistPath
  );
  return args;
}

// Runs the existing FFmpeg filter/decode stage and a Jetson GStreamer encoder
// as a bounded streaming pipeline.  FFmpeg is deliberately the child exposed
// to callers: killing it closes GStreamer's fdsrc cleanly, which causes the
// latter to receive EOS and leave a playable elementary stream for the mux
// stage.  A GStreamer failure also terminates FFmpeg so a stalled pipe cannot
// keep the recording job alive.
function runFfmpegToGstreamerJob({
  ffmpegPath,
  ffmpegArgs,
  gstreamerPath = 'gst-launch-1.0',
  gstreamerArgs,
  onFfmpegStderr,
  onGstreamerStderr,
  onChild,
  timeoutMs = 0,
  noProgressTimeoutMs = 75_000,
  gstreamerOutputPath = '',
  onBridgeProgress
}) {
  return new Promise((resolve, reject) => {
    let ffmpeg = null;
    let gstreamer = null;
    let ffmpegClosed = false;
    let gstreamerClosed = false;
    let ffmpegResult = { code: null, signal: '', error: null, stderr: '' };
    let gstreamerResult = { code: null, signal: '', error: null, stderr: '' };
    let settled = false;
    const timeout = Math.max(0, Number(timeoutMs) || 0);
    const noProgressTimeout = Math.max(0, Number(noProgressTimeoutMs) || 0);
    const progressCheckInterval = Math.max(250, Math.min(5000, Math.round(noProgressTimeout / 12) || 1000));
    let timeoutTimer = null;
    let timeoutError = null;
    let noProgressTimer = null;
    let noProgressError = null;
    let ffmpegRawBytes = 0;
    let gstreamerOutputBytes = 0;
    let lastFfmpegRawAt = Date.now();
    let lastGstreamerOutputAt = Date.now();
    // Start the encoder-stall clock only when a new raw-data burst arrives
    // after the last observed encoded-file growth. A broken encoder may keep
    // draining raw input without producing encoded bytes, so FFmpeg
    // back-pressure is not required to identify the GStreamer side as stuck.
    let rawSinceLastGstreamerOutputAt = 0;
    const outputPath = String(gstreamerOutputPath || '').trim();
    const stopReasons = { ffmpeg: '', gstreamer: '' };

    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(-4000);
    const splitArgusDiagnostics = (value) => {
      const lines = String(value || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const argusLines = [];
      const primaryLines = [];
      for (const line of lines) {
        if (/(?:\bargus\b|nvargus-daemon|socketclientdispatch|fileoperationfailed)/i.test(line)) {
          argusLines.push(line);
        } else {
          primaryLines.push(line);
        }
      }
      return { primary: compact(primaryLines.join('\n')), argus: compact(argusLines.join('\n')) };
    };
    const stop = (child, role, reason) => {
      if (!child || child.exitCode !== null || child.signalCode) return false;
      if (role && reason && !stopReasons[role]) stopReasons[role] = reason;
      try {
        child.kill('SIGKILL');
        return true;
      } catch {
        return false;
      }
    };
    const readGstreamerOutputBytes = () => {
      if (!outputPath) return 0;
      try {
        const stat = fs.statSync(outputPath);
        return stat.isFile() ? Math.max(0, Number(stat.size) || 0) : 0;
      } catch {
        return 0;
      }
    };
    const hasFailure = (result, stopReason) => {
      if (result.error && result.error !== timeoutError && result.error !== noProgressError) return true;
      if (result.code !== null && result.code !== 0) return true;
      // A signal sent by this bridge is an expected cleanup action rather
      // than a second root cause. Signals without a recorded bridge reason
      // remain real failures, for example a caller terminating FFmpeg.
      return Boolean(result.signal && !stopReason);
    };
    const finish = () => {
      if (settled || !ffmpegClosed || !gstreamerClosed) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (noProgressTimer) clearInterval(noProgressTimer);
      onChild?.(null);
      if (ffmpegResult.code === 0 && !ffmpegResult.error && gstreamerResult.code === 0 && !gstreamerResult.error) {
        resolve();
        return;
      }
      const ffmpegFailed = hasFailure(ffmpegResult, stopReasons.ffmpeg);
      const gstreamerFailed = hasFailure(gstreamerResult, stopReasons.gstreamer);
      const ffmpegDetail = compact(ffmpegResult.stderr || ffmpegResult.error?.message);
      const gstreamerDetail = splitArgusDiagnostics(gstreamerResult.stderr || gstreamerResult.error?.message);
      const details = [];
      let primaryProcess = '';
      if (noProgressError) {
        primaryProcess = noProgressError.primaryProcess || 'bridge';
        details.push(noProgressError.message);
        if (ffmpegDetail) details.push(`FFmpeg 附加输出：${ffmpegDetail}`);
        if (gstreamerDetail.primary) details.push(`GStreamer 附加输出：${gstreamerDetail.primary}`);
        if (gstreamerDetail.argus) details.push(`Argus 附加诊断：${gstreamerDetail.argus}`);
      } else if (ffmpegFailed) {
        // FFmpeg owns decode and filters. If it returned a real nonzero exit,
        // its stderr is the root cause even when we subsequently kill the
        // GStreamer side of the bridge.
        primaryProcess = 'ffmpeg';
        details.push(`FFmpeg：${ffmpegDetail || 'FFmpeg 未输出 stderr。'}`);
        if (gstreamerDetail.primary) details.push(`GStreamer 附加输出：${gstreamerDetail.primary}`);
        if (gstreamerDetail.argus) details.push(`Argus 附加诊断：${gstreamerDetail.argus}`);
      } else if (gstreamerFailed) {
        primaryProcess = 'gstreamer';
        details.push(
          `GStreamer：${
            gstreamerDetail.primary ||
            (gstreamerDetail.argus ? '管线异常（仅收到 Argus 附加诊断）' : 'GStreamer 未输出 stderr。')
          }`
        );
        if (ffmpegDetail) details.push(`FFmpeg 附加输出：${ffmpegDetail}`);
        if (gstreamerDetail.argus) details.push(`Argus 附加诊断：${gstreamerDetail.argus}`);
      } else if (timeoutError) {
        primaryProcess = 'timeout';
        details.push(timeoutError.message);
        if (ffmpegDetail) details.push(`FFmpeg 附加输出：${ffmpegDetail}`);
        if (gstreamerDetail.primary) details.push(`GStreamer 附加输出：${gstreamerDetail.primary}`);
        if (gstreamerDetail.argus) details.push(`Argus 附加诊断：${gstreamerDetail.argus}`);
      } else {
        primaryProcess = 'bridge';
        if (ffmpegDetail) details.push(`FFmpeg：${ffmpegDetail}`);
        if (gstreamerDetail.primary) details.push(`GStreamer：${gstreamerDetail.primary}`);
        if (gstreamerDetail.argus) details.push(`Argus 附加诊断：${gstreamerDetail.argus}`);
      }
      const error = new Error(
        `Jetson GStreamer 编码失败：FFmpeg 退出码 ${ffmpegResult.code ?? '-'}，GStreamer 退出码 ${
          gstreamerResult.code ?? '-'
        }${details.length ? `：${details.join('；')}` : ''}`
      );
      error.ffmpegExitCode = ffmpegResult.code;
      error.ffmpegSignal = ffmpegResult.signal || '';
      error.ffmpegStderr = compact(ffmpegResult.stderr);
      error.gstreamerExitCode = gstreamerResult.code;
      error.gstreamerSignal = gstreamerResult.signal || '';
      error.gstreamerStderr = compact(gstreamerResult.stderr);
      error.argusDiagnostics = gstreamerDetail.argus;
      error.primaryProcess = primaryProcess;
      error.code = noProgressError?.code || timeoutError?.code || error.code;
      error.noProgressTimeoutMs = noProgressError ? noProgressTimeout : 0;
      error.stalledProcess = noProgressError?.primaryProcess || '';
      error.gstreamerStoppedByPipeline = Boolean(
        ['ffmpeg-failed', 'ffmpeg-spawn-failed'].includes(stopReasons.gstreamer)
      );
      error.ffmpegStoppedByPipeline = Boolean(
        ['gstreamer-failed', 'gstreamer-stdin-closed', 'gstreamer-spawn-failed'].includes(stopReasons.ffmpeg)
      );
      reject(error);
    };

    try {
      gstreamer = spawn(gstreamerPath, gstreamerArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      ffmpeg = spawn(ffmpegPath, ffmpegArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      onChild?.(ffmpeg);
      ffmpeg.stdout.pipe(gstreamer.stdin);
      gstreamerOutputBytes = readGstreamerOutputBytes();
      ffmpeg.stdout.on('error', () => {});
      ffmpeg.stdout.on('data', (chunk) => {
        const now = Date.now();
        ffmpegRawBytes += Math.max(0, Number(chunk?.length) || 0);
        lastFfmpegRawAt = now;
        if (!rawSinceLastGstreamerOutputAt) {
          rawSinceLastGstreamerOutputAt = now;
        }
        onBridgeProgress?.({ ffmpegRawBytes, gstreamerOutputBytes, lastFfmpegRawAt, lastGstreamerOutputAt });
      });
      gstreamer.stdin.on('error', () => {
        stop(ffmpeg, 'ffmpeg', 'gstreamer-stdin-closed');
      });
      if (noProgressTimeout) {
        noProgressTimer = setInterval(() => {
          if (settled || (ffmpegClosed && gstreamerClosed)) return;
          const now = Date.now();
          const outputBytes = readGstreamerOutputBytes();
          if (outputBytes > gstreamerOutputBytes) {
            gstreamerOutputBytes = outputBytes;
            lastGstreamerOutputAt = now;
            rawSinceLastGstreamerOutputAt = 0;
            onBridgeProgress?.({ ffmpegRawBytes, gstreamerOutputBytes, lastFfmpegRawAt, lastGstreamerOutputAt });
          }
          const ffmpegIdleMs = now - lastFfmpegRawAt;
          const gstreamerIdleMs = now - lastGstreamerOutputAt;
          const rawWithoutEncodedProgressMs = rawSinceLastGstreamerOutputAt
            ? now - rawSinceLastGstreamerOutputAt
            : 0;
          let stalledProcess = '';
          // A broken encoder may continue draining raw input without
          // producing encoded bytes, so FFmpeg back-pressure is not required.
          // Start the output-stall clock when raw input first arrives after
          // the last encoded-file growth.
          if (outputPath && ffmpegRawBytes > 0 && rawWithoutEncodedProgressMs >= noProgressTimeout && gstreamerIdleMs >= noProgressTimeout) {
            stalledProcess = 'gstreamer';
          } else if (!ffmpegClosed && ffmpegIdleMs >= noProgressTimeout) {
            stalledProcess = 'ffmpeg';
          }
          if (!stalledProcess || noProgressError) return;
          const idleMs = stalledProcess === 'ffmpeg' ? ffmpegIdleMs : gstreamerIdleMs;
          const error = new Error(
            `Jetson 管线无视频数据/无进度超过 ${Math.ceil(idleMs / 1000)} 秒，已中止：${
              stalledProcess === 'ffmpeg' ? 'FFmpeg 未输出 I420 视频数据' : 'GStreamer 未生成编码视频数据'
            }。`
          );
          error.code = stalledProcess === 'ffmpeg' ? 'BR2K_JETSON_FFMPEG_STALL' : 'BR2K_JETSON_GSTREAMER_STALL';
          error.primaryProcess = stalledProcess;
          noProgressError = error;
          ffmpegResult.error = ffmpegResult.error || error;
          gstreamerResult.error = gstreamerResult.error || error;
          stop(ffmpeg, 'ffmpeg', `${stalledProcess}-no-progress`);
          stop(gstreamer, 'gstreamer', `${stalledProcess}-no-progress`);
        }, progressCheckInterval);
        noProgressTimer.unref?.();
      }
      if (timeout) {
        timeoutTimer = setTimeout(() => {
          const error = new Error(`Jetson GStreamer 编码超时（${timeout}ms）`);
          error.code = 'BR2K_MEDIA_TIMEOUT';
          timeoutError = error;
          ffmpegResult.error = ffmpegResult.error || error;
          gstreamerResult.error = gstreamerResult.error || error;
          stop(ffmpeg, 'ffmpeg', 'timeout');
          stop(gstreamer, 'gstreamer', 'timeout');
        }, timeout);
        timeoutTimer.unref?.();
      }
    } catch (error) {
      if (noProgressTimer) clearInterval(noProgressTimer);
      onChild?.(null);
      reject(error);
      return;
    }

    ffmpeg.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      ffmpegResult.stderr = `${ffmpegResult.stderr}${text}`.slice(-8000);
      onFfmpegStderr?.(text);
    });
    gstreamer.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      gstreamerResult.stderr = `${gstreamerResult.stderr}${text}`.slice(-8000);
      onGstreamerStderr?.(text);
    });
    ffmpeg.on('error', (error) => {
      ffmpegResult.error = error;
      stop(gstreamer, 'gstreamer', 'ffmpeg-spawn-failed');
    });
    gstreamer.on('error', (error) => {
      gstreamerResult.error = error;
      stop(ffmpeg, 'ffmpeg', 'gstreamer-spawn-failed');
    });
    ffmpeg.on('close', (code, signal) => {
      ffmpegResult.code = code;
      ffmpegResult.signal = signal || '';
      ffmpegClosed = true;
      if (code !== 0 || ffmpegResult.error) stop(gstreamer, 'gstreamer', 'ffmpeg-failed');
      finish();
    });
    gstreamer.on('close', (code, signal) => {
      gstreamerResult.code = code;
      gstreamerResult.signal = signal || '';
      gstreamerClosed = true;
      if (code !== 0 || gstreamerResult.error) stop(ffmpeg, 'ffmpeg', 'gstreamer-failed');
      finish();
    });
  });
}

// `qtdemux → parser → nvv4l2decoder` and `nvvidconv → nvv4l2*enc` are both
// GStreamer pipelines, with ffmpeg-full owning only Scene Graph rendering in
// the middle.  Keep all three processes streaming so an hour-long export
// never writes raw YUV to disk.
function runJetsonNativeDecodeSceneEncodeJob({
  decoderArgs,
  ffmpegPath,
  ffmpegArgs,
  encoderArgs,
  gstreamerPath = 'gst-launch-1.0',
  decoderPath = gstreamerPath,
  onDecoderStderr,
  onFfmpegStderr,
  onEncoderStderr,
  onChild,
  timeoutMs = 0,
  encodedVideoPath = '',
  frameSize = 0,
  onStageMetrics
} = {}) {
  return new Promise((resolve, reject) => {
    const results = {
      decoder: { code: null, signal: '', stderr: '', error: null },
      renderer: { code: null, signal: '', stderr: '', error: null },
      encoder: { code: null, signal: '', stderr: '', error: null }
    };
    let decoder; let renderer; let encoder; let settled = false; let timer = null;
    let firstFailureRole = '';
    const startedAt = Date.now();
    const counters = { decodedBytes: 0, sceneBytes: 0 };
    let metricsTimer = null;
    const reportMetrics = (final = false) => {
      const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
      const bytesPerFrame = Math.max(1, Number(frameSize) || 1);
      const decodedFrames = Math.floor(counters.decodedBytes / bytesPerFrame);
      const sceneFrames = Math.floor(counters.sceneBytes / bytesPerFrame);
      const decode = counters.decodedBytes / bytesPerFrame / elapsed;
      const scene = counters.sceneBytes / bytesPerFrame / elapsed;
      // renderer stdout is back-pressured by encoder.stdin; this is the rate
      // at which raw frames are actually accepted by nvv4l2, not a probe.
      onStageMetrics?.({ decode, scene, encode: scene, total: scene, elapsed, decodedFrames, sceneFrames, final });
    };
    const children = () => [decoder, renderer, encoder].filter(Boolean);
    const stopAll = () => children().forEach((child) => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {} });
    const finish = () => {
      if (settled || !Object.values(results).every((item) => item.code !== null || item.error)) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (metricsTimer) clearInterval(metricsTimer);
      reportMetrics(true);
      onChild?.(null);
      const bytesPerFrame = Math.max(1, Number(frameSize) || 1);
      const decodedFrames = Math.floor(counters.decodedBytes / bytesPerFrame);
      const sceneFrames = Math.floor(counters.sceneBytes / bytesPerFrame);
      if (decodedFrames === 0 || sceneFrames === 0) {
        const error = new Error(
          `Jetson原生硬解没有产生视频帧：decodedFrames=${decodedFrames} / sceneFrames=${sceneFrames}；` +
          `decoder stderr=${String(results.decoder.stderr || '-').replace(/\s+/g, ' ').trim().slice(-2500)}；` +
          `renderer stderr=${String(results.renderer.stderr || '-').replace(/\s+/g, ' ').trim().slice(-2500)}；` +
          `encoder stderr=${String(results.encoder.stderr || '-').replace(/\s+/g, ' ').trim().slice(-2500)}`
        );
        error.code = 'BR2K_JETSON_NATIVE_DECODE_EMPTY';
        error.primaryProcess = decodedFrames === 0 ? 'decoder' : 'renderer';
        error.decodedFrames = decodedFrames;
        error.sceneFrames = sceneFrames;
        error.decoderStderr = results.decoder.stderr;
        error.rendererStderr = results.renderer.stderr;
        error.encoderStderr = results.encoder.stderr;
        reject(error);
        return;
      }
      // Once ffmpeg-full has rendered its requested duration it closes the
      // raw stdin; fdsink then reports EPIPE while the decoder is being torn
      // down. Renderer + encoder are the authoritative finite stages.
      const failed = firstFailureRole
        ? [firstFailureRole, results[firstFailureRole]]
        : Object.entries(results).find(([role, item]) => role !== 'decoder' && (item.error || item.code !== 0));
      if (!failed) return resolve();
      const [role, item] = failed;
      const error = new Error(`Jetson 原生硬解 / Scene Graph / 硬编链路失败（${role}，退出码 ${item.code ?? '-'}，信号 ${item.signal || '-'}）：${String(item.error?.message || item.stderr || '没有错误输出').replace(/\s+/g, ' ').trim().slice(-3000)}`);
      error.primaryProcess = role === 'renderer' ? 'ffmpeg' : 'gstreamer';
      error.exitCode = item.code;
      error.signal = item.signal;
      error.gstreamerStderr = `${results.decoder.stderr}\n${results.encoder.stderr}`.slice(-8000);
      error.ffmpegStderr = results.renderer.stderr.slice(-8000);
      reject(error);
    };
    const attach = (child, role, callback) => {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8'); results[role].stderr = `${results[role].stderr}${text}`.slice(-8000); callback?.(text);
      });
      child.on('error', (error) => {
        results[role].error = error;
        if (role !== 'decoder') { firstFailureRole ||= role; stopAll(); }
        finish();
      });
      // Node reports `null` for a SIGKILL exit. Store a concrete failing
      // value so the bridge always settles instead of leaving export progress
      // stuck after one leg aborts and the other legs are cleaned up.
      child.on('close', (code, signal) => {
        results[role].code = code === null ? -1 : code;
        results[role].signal = signal || '';
        if (code !== 0 && role !== 'decoder') { firstFailureRole ||= role; stopAll(); }
        if (role === 'renderer' && code === 0) {
          // Finite rendering closes raw stdin before an upstream decoder
          // necessarily reaches EOF. Stop only that producer; the encoder
          // still needs to consume renderer stdout and flush its muxer.
          try { if (decoder?.exitCode === null) decoder.kill('SIGKILL'); } catch {}
          // Cancellation must remain effective while NVENC drains after the
          // finite renderer has exited. Transfer the active process handle.
          if (encoder?.exitCode === null) onChild?.(encoder);
        }
        finish();
      });
    };
    try {
      encoder = spawn(gstreamerPath, encoderArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      renderer = spawn(ffmpegPath, ffmpegArgs, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      decoder = spawn(decoderPath, decoderArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
      decoder.stdio[3].pipe(renderer.stdin);
      renderer.stdout.pipe(encoder.stdin);
      decoder.stdio[3].on('data', (chunk) => { counters.decodedBytes += Math.max(0, Number(chunk?.length) || 0); });
      renderer.stdout.on('data', (chunk) => { counters.sceneBytes += Math.max(0, Number(chunk?.length) || 0); });
      decoder.stdio[3].on('error', () => {}); renderer.stdout.on('error', () => {});
      renderer.stdin.on('error', (error) => {
        if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') {
          try { if (decoder?.exitCode === null) decoder.kill('SIGKILL'); } catch {}
          return;
        }
        results.renderer.error = error; firstFailureRole ||= 'renderer'; stopAll();
      });
      encoder.stdin.on('error', (error) => {
        results.encoder.error = error; firstFailureRole ||= 'encoder'; stopAll();
      });
      onChild?.(renderer);
      attach(decoder, 'decoder', onDecoderStderr);
      attach(renderer, 'renderer', onFfmpegStderr);
      attach(encoder, 'encoder', onEncoderStderr);
      metricsTimer = setInterval(() => reportMetrics(false), 1000);
      metricsTimer.unref?.();
      const timeout = Math.max(0, Number(timeoutMs) || 0);
      if (timeout) timer = setTimeout(() => { results.renderer.error = new Error(`Jetson 原生三段式链路超时（${timeout}ms）`); stopAll(); finish(); }, timeout);
    } catch (error) { stopAll(); reject(error); }
  });
}

// CUDA Scene owns its own NVMM encoder, so its middle and final stages are a
// single helper process.  This still keeps the video decoder native: the only
// bridge is the currently necessary I420 pipe, never a raw temporary file.
function runJetsonNativeDecodeCudaSceneJob({
  decoderPath = 'gst-launch-1.0',
  decoderArgs,
  helperPath,
  helperArgs,
  onDecoderStderr,
  onHelperStderr,
  onChild,
  frameSize = 0,
  onStageMetrics
} = {}) {
  return new Promise((resolve, reject) => {
    const result = { decoder: { code: null, stderr: '', error: null }, helper: { code: null, stderr: '', error: null } };
    let decoder; let helper; let settled = false;
    const startedAt = Date.now();
    let decodedBytes = 0;
    const report = (final = false) => {
      const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
      const fps = decodedBytes / Math.max(1, Number(frameSize) || 1) / elapsed;
      onStageMetrics?.({ decode: fps, scene: fps, encode: fps, total: fps, elapsed, final });
    };
    let timer = null;
    const stop = () => [decoder, helper].filter(Boolean).forEach((child) => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {} });
    const finish = () => {
      if (settled || !Object.values(result).every((item) => item.code !== null || item.error)) return;
      settled = true;
      if (timer) clearInterval(timer);
      report(true);
      onChild?.(null);
      if (result.helper.code === 0 && !result.helper.error) return resolve();
      const failed = result.helper.error || result.helper.code !== 0 ? result.helper : result.decoder;
      const error = new Error(`Jetson 原生 NVDEC / CUDA Scene 链路失败：${String(failed.stderr || failed.error?.message || `退出码 ${failed.code}`).replace(/\s+/g, ' ').trim().slice(-3000)}`);
      error.primaryProcess = result.helper.error || result.helper.code !== 0 ? 'cuda-scene' : 'decoder';
      reject(error);
    };
    const attach = (child, name, callback) => {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8'); result[name].stderr = `${result[name].stderr}${text}`.slice(-8000); callback?.(text);
      });
      child.on('error', (error) => { result[name].error = error; stop(); finish(); });
      child.on('close', (code) => { result[name].code = code === null ? -1 : code; if (code !== 0 && name !== 'decoder') stop(); finish(); });
    };
    try {
      helper = spawn(helperPath, helperArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      decoder = spawn(decoderPath, decoderArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
      decoder.stdio[3].pipe(helper.stdin);
      decoder.stdio[3].on('data', (chunk) => { decodedBytes += Math.max(0, Number(chunk?.length) || 0); });
      decoder.stdio[3].on('error', () => {}); helper.stdin.on('error', () => stop());
      onChild?.(helper);
      attach(decoder, 'decoder', onDecoderStderr);
      attach(helper, 'helper', onHelperStderr);
      timer = setInterval(() => report(false), 1000);
      timer.unref?.();
    } catch (error) { stop(); reject(error); }
  });
}

function createClipCopyArgs({ cleanPath, outputPath, startTime, duration, container }) {
  // Output-side -ss with stream copy discards the GOP containing the in point.
  // MP4 edit lists keep its decode preroll without displaying it to the user.
  const args = [
    '-hide_banner',
    '-y',
    '-nostats', '-progress', 'pipe:2',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    ...(startTime > 0 ? ['-ss', formatFfmpegSeconds(startTime)] : []),
    '-i',
    cleanPath,
    '-t',
    formatFfmpegSeconds(duration),
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c',
    'copy',
    '-dn',
    '-sn',
    '-avoid_negative_ts',
    container === 'mp4' ? 'disabled' : 'make_zero'
  ];
  if (container === 'mp4') {
    args.push('-use_editlist', '1', '-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

// Decoding from the preceding keyframe lets FFmpeg discard preroll and
// stop on the selected presentation clock, independent of packet order.
function createAccurateClipArgs({ cleanPath, outputPath, startTime, duration, fps, codec, sourceCodec, container }) {
  const args = ['-hide_banner', '-nostats', '-progress', 'pipe:2', '-y', '-fflags', '+genpts+discardcorrupt'];
  appendHardwareDecodeInputArgs(args, 'software', { sourceCodec });
  args.push('-ss', formatFrameSeek(startTime, cleanPath, fps), '-i', cleanPath, '-t', formatFfmpegSeconds(duration),
    '-map', '0:v:0', '-map', '0:a?', '-dn', '-sn', '-vsync', '0');
  appendWhitelistedVideoEncoderArgs(args, { codec, quality: 18, preset: 'veryfast' });
  args.push('-c:a', 'aac', '-b:a', '192k');
  if (container === 'mp4') {
    if (isHevcCodec(codec)) args.push('-tag:v', 'hvc1');
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

// Attach a Scene-derived ASS track without touching the original video or
// audio packets. Matroska is used because it accepts ASS as a first-class
// subtitle stream while keeping both media streams in copy mode.
function createSceneAssRemuxArgs({ cleanPath, assPath, outputPath, title = 'BiliRecord2K Scene' }) {
  if (!cleanPath || !assPath || !outputPath) {
    throw new Error('Scene ASS 封装缺少源视频、字幕或输出路径。');
  }
  if (path.extname(String(outputPath)).toLowerCase() !== '.mkv') {
    throw new Error('Scene ASS 快速封装只支持 MKV 输出。');
  }
  return [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    '-i',
    cleanPath,
    '-i',
    assPath,
    '-map',
    '0:v?',
    '-map',
    '0:a?',
    '-map',
    '1:0',
    '-c',
    'copy',
    '-metadata:s:s:0',
    'title=' + String(title || 'BiliRecord2K Scene').slice(0, 160),
    '-metadata:s:s:0',
    'language=zho',
    outputPath
  ];
}

function estimateMp4IndexReserveBytes(durationSec, fps = 60) {
  const duration = Number(durationSec);
  const frameRate = Number(fps);
  if (!(duration > 0) || !Number.isFinite(duration) || !(frameRate > 0) || !Number.isFinite(frameRate)) return 0;
  // Conservative packet-table budget for video and 48 kHz AAC. Reserving the
  // front index avoids faststart rewriting an entire long file on SMB.
  const mib = 1024 * 1024;
  const bytes = Math.ceil((duration * (frameRate + 48000 / 1024) * 80 + 2 * mib) / mib) * mib;
  return bytes <= 512 * mib ? bytes : 0;
}

function createMergeKeyframeHeaderArgs(codec) {
  // Native Jetson marks intra pictures as seek points even when they are not
  // IDRs. concat's automatic H.264 BSF only repeats headers at IDRs. Embed the
  // current segment's parameter sets at every marked keyframe before concatenation;
  // doing this after concat would repeat only the first segment's headers.
  // HEVC concat does not auto-convert each input like H.264 does. Mixed
  // NVENC and recorded HEVC otherwise inherit the first segment's hvcC and
  // decode later pictures with the wrong VPS/SPS/PPS (duplicate POC/RPS).
  if (isHevcCodec(codec)) return ['-bsf:v', 'hevc_mp4toannexb,dump_extra=freq=keyframe'];
  return /h264|avc/i.test(codec || '') ? ['-bsf:v', 'h264_mp4toannexb,dump_extra=freq=keyframe'] : [];
}

function createConcatCopyArgs({ concatPath, outputPath, container, streamCodec, moovReserveBytes = 0, reportProgress = true }) {
  const args = ['-hide_banner', '-nostats'];
  if (reportProgress) args.push('-progress', 'pipe:2');
  args.push('-y', '-f', 'concat', '-safe', '0', '-i', concatPath, '-map', '0', '-c', 'copy');
  if (container === 'mp4') {
    if (isHevcCodec(streamCodec)) {
      args.push('-tag:v', 'hvc1');
    }
    if (Number.isSafeInteger(moovReserveBytes) && moovReserveBytes > 0 && moovReserveBytes <= 2147483647) {
      args.push('-moov_size', String(moovReserveBytes));
    } else {
      args.push('-movflags', '+faststart');
    }
  }
  args.push(outputPath);
  return args;
}

function resolveMergePixelFormat(targetVideoInfo, videoCodec) {
  const sourcePixelFormat = String(targetVideoInfo?.pixelFormat || '').toLowerCase();
  const hardwareCodec = /(?:nvenc|qsv|amf|v4l2m2m)/.test(String(videoCodec || ''));
  const bitDepth = Number(targetVideoInfo?.bitDepth || 8);
  const softwarePixelFormats = new Set([
    'yuv420p', 'yuv422p', 'yuv444p',
    'yuv420p10le', 'yuv422p10le', 'yuv444p10le',
    'yuv420p12le', 'yuv422p12le', 'yuv444p12le'
  ]);
  if (hardwareCodec && bitDepth > 8) {
    return 'p010le';
  }
  if (softwarePixelFormats.has(sourcePixelFormat)) {
    return sourcePixelFormat;
  }
  return bitDepth > 8 ? 'yuv420p10le' : 'yuv420p';
}

function appendMergeEncodeArgs(args, { container, targetVideoInfo, videoCodec, softwareThreads = 4 }) {
  const codec = String(videoCodec || '').trim();
  appendWhitelistedVideoEncoderArgs(args, {
    codec,
    quality: isHevcCodec(codec) ? 24 : 20,
    preset: 'veryfast',
    threads: softwareThreads
  });
  if (targetVideoInfo?.colorPrimaries) args.push('-color_primaries', String(targetVideoInfo.colorPrimaries));
  if (targetVideoInfo?.colorTransfer) args.push('-color_trc', String(targetVideoInfo.colorTransfer));
  if (targetVideoInfo?.colorSpace) args.push('-colorspace', String(targetVideoInfo.colorSpace));
  args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-dn', '-sn', '-avoid_negative_ts', 'make_zero');
  if (container === 'mp4') {
    if (isHevcCodec(codec)) {
      args.push('-tag:v', 'hvc1');
    }
    args.push('-movflags', '+faststart');
  }
  return codec;
}

function createNormalizeSegmentArgs({
  inputPath,
  outputPath,
  container,
  durationSec,
  hasAudio,
  targetVideoInfo,
  videoCodec,
  softwareThreads = 4,
  decoder = 'software',
  sourceCodec = '',
  decoderThreads = 2,
  recoverySeekSec = 0,
  timelineAlignment = null,
  preserveVideoFilterState = false
}) {
  const width = makeEvenDimension(targetVideoInfo?.width);
  const height = makeEvenDimension(targetVideoInfo?.height);
  if (!inputPath || !outputPath) {
    throw new Error('规范化分段缺少输入或输出路径。');
  }
  if (!width || !height) {
    throw new Error('规范化分段缺少有效的目标分辨率。');
  }

  // This is intentionally a single-input graph.  Feeding every reconnect
  // segment into one concat filter keeps one decoder and several frame queues
  // alive per source, which can push a long 2K merge over the host memory
  // limit.  The service normalizes segments one at a time, then concat-copies
  // the uniform intermediates.
  const normalizedDuration = Number(durationSec);
  const requestedRecoverySeekSec = Math.max(0, Number(recoverySeekSec) || 0);
  const safeRecoverySeekSec =
    normalizedDuration > 0
      ? Math.min(requestedRecoverySeekSec, Math.max(0, normalizedDuration - 0.1))
      : requestedRecoverySeekSec;
  const args = [
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:2',
    '-y',
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    '-fflags',
    '+genpts+discardcorrupt',
    // Reconnect captures can contain a few broken HEVC NALs. Drop only those
    // packets and keep their surrounding timestamps instead of letting one
    // duplicate POC hold the entire normalization pass indefinitely.
    '-err_detect',
    'ignore_err'
  ];
  appendHardwareDecodeInputArgs(args, decoder, {
    sourceCodec: sourceCodec || targetVideoInfo?.codec,
    threads: Math.max(1, Number(decoderThreads) || 2)
  });
  if (safeRecoverySeekSec > 0) {
    args.push('-ss', formatFfmpegSeconds(safeRecoverySeekSec));
  }
  if (preserveVideoFilterState) args.push('-reinit_filter', '0');
  args.push('-i', inputPath);
  // The damaged prefix recovery only needs to seek the video decoder. Open a
  // second, unseeked input for audio so those first seconds remain audible
  // under the replacement black frames and the original A/V clock is kept.
  const recoveryAudioInputIndex = safeRecoverySeekSec > 0 && hasAudio ? 1 : 0;
  if (recoveryAudioInputIndex) {
    args.push('-i', inputPath);
  }
  const videoDurationFilter = normalizedDuration > 0 ? `trim=duration=${formatFfmpegSeconds(normalizedDuration)},` : '';
  const audioDurationFilter = normalizedDuration > 0 ? `apad,atrim=duration=${formatFfmpegSeconds(normalizedDuration)},` : '';
  const pixelFormat = resolveMergePixelFormat(targetVideoInfo, videoCodec);
  // Resetting both tracks to zero destroys a real source-side lead-in (common
  // after an HLS reconnect). Restore the relative start offset with black
  // video or silent audio before the common duration trim.
  const leadingVideoPaddingSec = Math.max(0, Number(timelineAlignment?.videoPaddingSec) || 0);
  const leadingAudioPaddingMs = Math.max(0, Math.round((Number(timelineAlignment?.audioPaddingSec) || 0) * 1000));
  const totalVideoPaddingSec = safeRecoverySeekSec + leadingVideoPaddingSec;
  const videoPaddingFilter =
    totalVideoPaddingSec > 0.0005
      ? `,tpad=start_duration=${formatFfmpegSeconds(totalVideoPaddingSec)}:start_mode=add:color=black${
          normalizedDuration > 0
            ? `,trim=duration=${formatFfmpegSeconds(normalizedDuration)},setpts=PTS-STARTPTS`
            : ''
        }`
      : '';
  // Hardware and software decoders may return the last low-fps frame before
  // the requested clip boundary. Match the audio's bounded target duration by
  // holding that final frame, never by stretching or shortening audio.
  const videoTailFilter = normalizedDuration > 0
    ? `,tpad=stop_mode=clone:stop_duration=1,trim=duration=${formatFfmpegSeconds(normalizedDuration)},setpts=PTS-STARTPTS`
    : '';
  const filters = [
    `[0:v:0]${videoDurationFilter}settb=AVTB,setpts=PTS-STARTPTS,` +
      `${createBoundedEvenScaleFilter(width, height)},` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=${pixelFormat}` +
      `${videoPaddingFilter}${videoTailFilter}[vout]`
  ];
  if (hasAudio) {
    const audioPaddingFilter = leadingAudioPaddingMs > 0 ? `adelay=${leadingAudioPaddingMs}:all=1,` : '';
    filters.push(
      `[${recoveryAudioInputIndex}:a:0]aresample=48000,asetpts=PTS-STARTPTS,${audioPaddingFilter}${audioDurationFilter}` +
        'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[aout]'
    );
  } else {
    const fallbackDurationSec = Math.max(0.001, normalizedDuration || 0.001);
    filters.push(
      `anullsrc=r=48000:cl=stereo,atrim=duration=${formatFfmpegSeconds(fallbackDurationSec)},asetpts=PTS-STARTPTS[aout]`
    );
  }
  args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]');
  appendMergeEncodeArgs(args, { container, targetVideoInfo, videoCodec, softwareThreads });
  args.push(...createMergeKeyframeHeaderArgs(videoCodec));
  args.push(outputPath);
  return args;
}

// The Jetson GStreamer encoder accepts I420 through rawvideoparse. Keep the
// expensive decode/scale/timestamp-reset graph in FFmpeg, then stream only
// its video output to nvv4l2{h264,h265}enc. Audio is muxed in a second, short
// FFmpeg pass below so normalizing a long reconnect segment never stores raw
// frames on the recording disk.
function createNormalizeRawVideoArgs({
  inputPath,
  durationSec,
  targetVideoInfo,
  decoder = 'software',
  sourceCodec = '',
  decoderThreads = 2,
  recoverySeekSec = 0,
  timelineAlignment = null,
  preserveVideoFilterState = false
}) {
  const width = makeEvenDimension(targetVideoInfo?.width);
  const height = makeEvenDimension(targetVideoInfo?.height);
  if (!inputPath) {
    throw new Error('Jetson 规范化分段缺少输入路径。');
  }
  if (!width || !height) {
    throw new Error('Jetson 规范化分段缺少有效的目标分辨率。');
  }
  const normalizedDuration = Number(durationSec);
  const requestedRecoverySeekSec = Math.max(0, Number(recoverySeekSec) || 0);
  const safeRecoverySeekSec =
    normalizedDuration > 0
      ? Math.min(requestedRecoverySeekSec, Math.max(0, normalizedDuration - 0.1))
      : requestedRecoverySeekSec;
  const args = [
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:2',
    '-y',
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err'
  ];
  appendHardwareDecodeInputArgs(args, decoder, {
    sourceCodec: sourceCodec || targetVideoInfo?.codec,
    threads: Math.max(1, Number(decoderThreads) || 2)
  });
  if (safeRecoverySeekSec > 0) {
    args.push('-ss', formatFfmpegSeconds(safeRecoverySeekSec));
  }
  // Rebuilding this graph at an in-band resolution change resets setpts/fps
  // and discards queued pictures. Scale handles new input sizes itself; keep
  // the original presentation clock and frame count through the transition.
  if (preserveVideoFilterState) args.push('-reinit_filter', '0');
  args.push('-i', inputPath);

  const videoDurationFilter = normalizedDuration > 0 ? `trim=duration=${formatFfmpegSeconds(normalizedDuration)},` : '';
  const leadingVideoPaddingSec = Math.max(0, Number(timelineAlignment?.videoPaddingSec) || 0);
  const totalVideoPaddingSec = safeRecoverySeekSec + leadingVideoPaddingSec;
  const videoPaddingFilter =
    totalVideoPaddingSec > 0.0005
      ? `,tpad=start_duration=${formatFfmpegSeconds(totalVideoPaddingSec)}:start_mode=add:color=black${
          normalizedDuration > 0
            ? `,trim=duration=${formatFfmpegSeconds(normalizedDuration)},setpts=PTS-STARTPTS`
            : ''
        }`
      : '';
  const videoTailFilter = normalizedDuration > 0
    ? `,tpad=stop_mode=clone:stop_duration=1,trim=duration=${formatFfmpegSeconds(normalizedDuration)},setpts=PTS-STARTPTS`
    : '';
  const filter =
    `[0:v:0]${videoDurationFilter}settb=AVTB,setpts=PTS-STARTPTS,` +
    `${createBoundedEvenScaleFilter(width, height)},` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p` +
    // rawvideoparse already assigns a fixed frame clock. Regularize damaged
    // source PTS before the tail trim, otherwise FFmpeg can discard two valid
    // low-fps tail frames while the audio is padded to the requested duration.
    `${videoPaddingFilter},fps=${formatGstreamerFramerate(targetVideoInfo?.fps)}${videoTailFilter}[vout]`;
  args.push(
    '-filter_complex',
    filter,
    '-map',
    '[vout]',
    '-an',
    '-r',
    formatGstreamerFramerate(targetVideoInfo?.fps),
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'rawvideo',
    'pipe:1'
  );
  return args;
}

function createNormalizeEncodedVideoMuxArgs({
  encodedVideoPath,
  inputPath,
  outputPath,
  codec,
  fps,
  container,
  durationSec,
  hasAudio,
  timelineAlignment = null
}) {
  if (!encodedVideoPath || !outputPath) {
    throw new Error('Jetson 规范化分段缺少临时视频或输出路径。');
  }
  if (path.resolve(encodedVideoPath) === path.resolve(outputPath)) {
    throw new Error('Jetson 规范化视频中间文件与封装输出不能使用同一路径。');
  }
  if (hasAudio && !inputPath) {
    throw new Error('Jetson 规范化分段缺少音频源路径。');
  }
  const normalizedDuration = Math.max(0.001, Number(durationSec) || 0.001);
  const leadingAudioPaddingMs = Math.max(0, Math.round((Number(timelineAlignment?.audioPaddingSec) || 0) * 1000));
  const keepVideoTimestamps = /\.mkv$/i.test(String(encodedVideoPath || ''));
  const args = [
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:2',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    ...(keepVideoTimestamps ? [] : ['-r', formatGstreamerFramerate(fps)]),
    '-i', encodedVideoPath
  ];
  if (hasAudio) {
    args.push('-i', inputPath);
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  }
  const audioPaddingFilter = leadingAudioPaddingMs > 0 ? `adelay=${leadingAudioPaddingMs}:all=1,` : '';
  const audioFilter = hasAudio
    ? `[1:a:0]aresample=48000,asetpts=PTS-STARTPTS,${audioPaddingFilter}apad,atrim=duration=${formatFfmpegSeconds(
        normalizedDuration
      )},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[aout]`
    : `[1:a:0]atrim=duration=${formatFfmpegSeconds(normalizedDuration)},asetpts=PTS-STARTPTS[aout]`;
  args.push(
    '-filter_complex',
    audioFilter,
    '-map',
    '0:v:0',
    '-map',
    '[aout]',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-ac',
    '2',
    '-dn',
    '-sn',
    '-avoid_negative_ts',
    'make_zero'
  );
  if (container === 'mp4') {
    if (isHevcCodec(codec)) args.push('-tag:v', 'hvc1');
    args.push('-movflags', '+faststart');
  }
  args.push(...createMergeKeyframeHeaderArgs(codec));
  args.push(outputPath);
  return args;
}

function createConcatTranscodeArgs({ segments, outputPath, container, targetVideoInfo, videoCodec, softwareThreads = 4 }) {
  const width = makeEvenDimension(targetVideoInfo?.width);
  const height = makeEvenDimension(targetVideoInfo?.height);
  if (!Array.isArray(segments) || segments.length < 2) {
    throw new Error('统一规格合并至少需要两个视频分段。');
  }
  if (!width || !height) {
    throw new Error('统一规格合并缺少有效的目标分辨率。');
  }

  const args = [
    '-hide_banner',
    '-nostats',
    '-progress',
    'pipe:2',
    '-y',
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err'
  ];
  for (const segment of segments) {
    args.push('-i', segment.filePath);
  }

  const pixelFormat = resolveMergePixelFormat(targetVideoInfo, videoCodec);
  const filters = [];
  const concatInputs = [];
  segments.forEach((segment, index) => {
    const videoDurationFilter = Number(segment.durationSec) > 0
      ? `trim=duration=${formatFfmpegSeconds(segment.durationSec)},`
      : '';
    const audioDurationFilter = Number(segment.durationSec) > 0
      ? `apad,atrim=duration=${formatFfmpegSeconds(segment.durationSec)},`
      : '';
    const leadingVideoPaddingSec = Math.max(0, Number(segment.timelineAlignment?.videoPaddingSec) || 0);
    const leadingAudioPaddingMs = Math.max(0, Math.round((Number(segment.timelineAlignment?.audioPaddingSec) || 0) * 1000));
    const videoPaddingFilter =
      leadingVideoPaddingSec > 0.0005
        ? `,tpad=start_duration=${formatFfmpegSeconds(leadingVideoPaddingSec)}:start_mode=add:color=black${
            Number(segment.durationSec) > 0
              ? `,trim=duration=${formatFfmpegSeconds(segment.durationSec)},setpts=PTS-STARTPTS`
              : ''
          }`
        : '';
    const audioPaddingFilter = leadingAudioPaddingMs > 0 ? `adelay=${leadingAudioPaddingMs}:all=1,` : '';
    filters.push(
      `[${index}:v:0]${videoDurationFilter}settb=AVTB,setpts=PTS-STARTPTS,` +
        `${createBoundedEvenScaleFilter(width, height)},` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=${pixelFormat}` +
        `${videoPaddingFilter}[v${index}]`
    );
    if (segment.hasAudio) {
      filters.push(
        `[${index}:a:0]aresample=48000,asetpts=PTS-STARTPTS,${audioPaddingFilter}${audioDurationFilter}` +
          `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${index}]`
      );
    } else {
      const durationSec = Math.max(0.001, Number(segment.durationSec) || 0.001);
      filters.push(
        `anullsrc=r=48000:cl=stereo,atrim=duration=${formatFfmpegSeconds(durationSec)},` +
          `asetpts=PTS-STARTPTS[a${index}]`
      );
    }
    concatInputs.push(`[v${index}][a${index}]`);
  });
  filters.push(`${concatInputs.join('')}concat=n=${segments.length}:v=1:a=1[vout][aout]`);

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]');
  appendMergeEncodeArgs(args, { container, targetVideoInfo, videoCodec, softwareThreads });
  args.push(outputPath);
  return args;
}

function selectHighestResolutionVideoInfo(mediaInfos) {
  const candidates = (mediaInfos || [])
    .map((mediaInfo) => mediaInfo?.videoInfo || mediaInfo)
    .filter((videoInfo) => Number(videoInfo?.width) > 0 && Number(videoInfo?.height) > 0);
  if (!candidates.length) {
    return null;
  }
  const highestResolution = candidates.reduce((best, candidate) => {
    const bestPixels = Number(best.width) * Number(best.height);
    const candidatePixels = Number(candidate.width) * Number(candidate.height);
    if (candidatePixels !== bestPixels) {
      return candidatePixels > bestPixels ? candidate : best;
    }
    if (Number(candidate.width) !== Number(best.width)) {
      return Number(candidate.width) > Number(best.width) ? candidate : best;
    }
    return Number(candidate.height) > Number(best.height) ? candidate : best;
  });
  const [rateNumerator, rateDenominator] = String(highestResolution.rFrameRate || '').split('/').map(Number);
  const sourceRate = rateDenominator > 0 ? rateNumerator / rateDenominator : 0;
  // Container averages such as 60.0017 are not a new encoder frame clock.
  // Jetson treats >60 caps as unsupported and silently encodes at 30 instead.
  const frameRate = sourceRate > 0 && sourceRate <= 240
    ? sourceRate : highestResolution.fps;
  return {
    ...highestResolution,
    width: makeEvenDimension(highestResolution.width),
    height: makeEvenDimension(highestResolution.height),
    fps: frameRate
  };
}

function shouldTranscodeConcat(mediaInfos) {
  const infos = Array.isArray(mediaInfos) ? mediaInfos : [];
  if (infos.length < 2 || infos.some((mediaInfo) => !mediaInfo?.videoInfo)) {
    return infos.length >= 2;
  }
  const signatures = new Set(infos.map(createConcatStreamSignature));
  return signatures.size > 1;
}

function assertSafeMergeTargetProfile(mediaInfos, targetVideoInfo, options = {}) {
  const videoInfos = (mediaInfos || []).map((item) => item?.videoInfo || item).filter(Boolean);
  if (!videoInfos.length || !targetVideoInfo) throw new Error('缺少可验证的合并视频 profile。');
  const hdrModes = new Set(videoInfos.map((info) => Boolean(info.hdr)));
  if (hdrModes.size > 1) {
    throw new Error('分段同时包含 HDR 与 SDR；为避免错误色彩转换，已拒绝自动合并并保留所有源分段。');
  }
  const bitDepth = (info) => Math.max(8, Number(info?.bitDepth || 8));
  const chromaRank = (info) => {
    const pixelFormat = String(info?.pixelFormat || '').toLowerCase();
    if (pixelFormat.includes('444')) return 3;
    if (pixelFormat.includes('422')) return 2;
    return 1;
  };
  const maxBitDepth = Math.max(...videoInfos.map(bitDepth));
  const maxChromaRank = Math.max(...videoInfos.map(chromaRank));
  if (bitDepth(targetVideoInfo) < maxBitDepth || chromaRank(targetVideoInfo) < maxChromaRank) {
    throw new Error(
      `真实目标 profile 无法同时覆盖源分段的 ${maxBitDepth}bit/色度规格；已拒绝静默降质并保留所有源分段。`
    );
  }
  for (const field of ['colorPrimaries', 'colorTransfer', 'colorSpace']) {
    const knownValues = new Set(
      videoInfos
        .map((info) => String(info?.[field] || '').trim().toLowerCase())
        .filter((value) => value && value !== 'unknown' && value !== 'unspecified')
    );
    if (knownValues.size > 1) {
      throw new Error(`分段 ${field} 不一致；已拒绝未经验证的色彩转换并保留所有源分段。`);
    }
  }
  if (Boolean(targetVideoInfo.hdr) && options.requiresVideoTranscode) {
    throw new Error('跨规格 HDR 合并需要重编码且可能丢失 mastering metadata；已拒绝静默降质并保留所有源分段。');
  }
  return true;
}

function createConcatStreamSignature(mediaInfo) {
  const videoInfo = mediaInfo?.videoInfo || {};
  const audioInfo = mediaInfo?.audioInfo || null;
  const videoCodec = normalizeCodecFamily(videoInfo.codec);
  const audioCodec = audioInfo ? normalizeCodecFamily(audioInfo.codec) : 'none';
  return [
    videoCodec,
    `${Number(videoInfo.width) || 0}x${Number(videoInfo.height) || 0}`,
    // Average FPS includes dropped frames and container rounding. Compare the
    // declared frame clock instead; packet/timeline verification still decides
    // whether otherwise compatible streams may be copied safely.
    normalizeMergeFps(getDeclaredMergeFrameRate(videoInfo)) || 'unknown-fps',
    String(videoInfo.profile || '').toLowerCase(),
    String(videoInfo.pixelFormat || '').toLowerCase(),
    Number(videoInfo.bitDepth || 0),
    String(videoInfo.colorSpace || '').toLowerCase(),
    String(videoInfo.colorPrimaries || '').toLowerCase(),
    String(videoInfo.colorTransfer || '').toLowerCase(),
    videoInfo.hdr ? 'hdr' : 'sdr',
    audioCodec,
    Number(audioInfo?.sampleRate) || 0,
    String(audioInfo?.channelLayout || '')
  ].join('|');
}

function getDeclaredMergeFrameRate(videoInfo) {
  const [numerator, denominator] = String(videoInfo?.rFrameRate || '').split('/').map(Number);
  const rate = denominator > 0 ? numerator / denominator : 0;
  return rate > 0 && rate <= 240 ? rate : videoInfo?.fps;
}

function normalizeCodecFamily(codec) {
  const value = String(codec || '').toLowerCase();
  if (isHevcCodec(value)) {
    return 'hevc';
  }
  if (value.includes('h264') || value.includes('avc')) {
    return 'h264';
  }
  if (value.includes('aac')) {
    return 'aac';
  }
  return value.split(/[\s,(]/)[0] || 'unknown';
}

function makeEvenDimension(value) {
  const dimension = Math.floor(Number(value) || 0);
  return dimension > 0 ? dimension - (dimension % 2) : 0;
}

function createBoundedEvenScaleFilter(width, height) {
  const targetWidth = makeEvenDimension(width);
  const targetHeight = makeEvenDimension(height);
  if (targetWidth < 2 || targetHeight < 2) {
    throw new Error('缩放滤镜缺少有效的偶数目标分辨率。');
  }
  // Jetson Ubuntu 20.04 ships an FFmpeg whose scale filter does not support
  // force_divisible_by. Calculate the same aspect-preserving bounding-box
  // scale explicitly, then round both dimensions down to even values. The
  // escaped comma is required inside FFmpeg's min() expression.
  const scaleRatio = `min(${targetWidth}/iw\\,${targetHeight}/ih)`;
  return `scale=w=trunc(${scaleRatio}*iw/2)*2:h=trunc(${scaleRatio}*ih/2)*2`;
}

function normalizeMergeFps(value) {
  const fps = Number(value);
  if (!Number.isFinite(fps) || fps <= 0) {
    return 0;
  }
  return Number(fps.toFixed(3));
}

async function writeConcatFile(concatPath, filePaths, options = {}) {
  const durations = Array.isArray(options?.durations) ? options.durations : [];
  const body = filePaths
    .map((filePath, index) => {
      const duration = Number(durations[index]);
      const lines = [`file '${escapeConcatPath(filePath)}'`];
      // H.26x B-frames make a container's final decode timestamp earlier than
      // its final presentation timestamp. The concat demuxer otherwise uses
      // that shortened value as the next chunk's origin, advancing video a
      // few frames at every boundary. FFmpeg adds these windows before
      // rescaling to the stream clock, so keep its microsecond precision.
      if (Number.isFinite(duration) && duration > 0) {
        lines.push(`duration ${Number(duration.toFixed(6))}`);
      }
      return lines.join('\n');
    })
    .join('\n');
  await fsp.writeFile(concatPath, `${body}\n`, 'utf8');
}

function escapeConcatPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/'/g, "'\\''");
}

async function mergeDanmakuFiles(segments, outputPath, options = {}) {
  const sizes = await Promise.all(segments.map(segment => segment.danmakuPath
    ? fsp.stat(segment.danmakuPath).then(stat => stat.size).catch(error => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }) : 0));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const output = await fsp.open(outputPath, 'w');
  let completed = 0;
  let eventCount = 0;
  let offset = 0;
  try {
    options.onProgress?.({ completed, total, unit: 'bytes', eventCount });
    for (let index = 0; index < segments.length; index += 1) {
      options.signal?.throwIfAborted();
      const segment = segments[index];
      if (segment.danmakuPath && sizes[index] > 0) {
        const input = fs.createReadStream(segment.danmakuPath, { encoding: 'utf8', signal: options.signal });
        const lines = readline.createInterface({ input, crlfDelay: Infinity });
        let batch = [];
        try {
          for await (const line of lines) {
            options.signal?.throwIfAborted();
            let event;
            try { event = JSON.parse(line); } catch { continue; }
            const videoTime = Math.max(0, getDanmakuEventVideoTime(event) + offset);
            batch.push(JSON.stringify({ ...event, videoTime, time: videoTime }));
            eventCount += 1;
            if (batch.length >= 256) {
              await output.writeFile(`${batch.join('\n')}\n`, 'utf8');
              batch = [];
              options.onProgress?.({ completed: completed + Math.min(input.bytesRead, sizes[index]), total,
                unit: 'bytes', eventCount });
            }
          }
          if (batch.length) await output.writeFile(`${batch.join('\n')}\n`, 'utf8');
        } finally { lines.close(); input.destroy(); }
      }
      completed += sizes[index];
      options.onProgress?.({ completed, total, unit: 'bytes', eventCount });
      // A normalized intermediate may have different start/end packet
      // boundaries. Use the exact windows supplied to the concat demuxer.
      const window = Number(options.durations?.[index]);
      offset += Number.isFinite(window) && window > 0 ? Number(window.toFixed(6))
        : getSegmentDurationForMerge(segment, segments[index + 1]);
    }
  } finally { await output.close(); }
}

function getSegmentDurationForMerge(segment, nextSegment) {
  const health = segment?.timelineHealth;
  const timing = segment?.timingInfo;
  // Video DTS can stop several frames before the last B-frame is shown.
  // Accumulating DTS here advances the subtitles at every reconnection.
  const decodeEnd = Number(health?.videoDurationSec || timing?.videoDurationSec || 0);
  const reorder = Math.max(0, Number(health?.videoReorderAllowanceSec || timing?.videoReorderAllowanceSec || 0));
  const duration = Number(health?.videoPresentationDurationSec || timing?.videoPresentationDurationSec ||
    (decodeEnd > 0 && decodeEnd + reorder) || segment?.durationSec || 0);
  if (Number.isFinite(duration) && duration > 0) {
    return duration;
  }
  // Wall-clock gaps include reconnect/network wait and must never become media
  // timeline gaps. Keep unknown duration at zero until a media probe fills it.
  return 0;
}

async function copyFirstExistingFile(candidates, outputPath, fallbackText) {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        await fsp.copyFile(candidate, outputPath);
        return outputPath;
      }
    } catch {
      // Keep looking.
    }
  }
  await fsp.writeFile(outputPath, fallbackText, 'utf8');
  return outputPath;
}

module.exports = {
  isV4l2M2mCodec,
  isJetsonGstreamerCodec,
  getJetsonGstreamerEncoder,
  normalizeAvatarCompositeBackend,
  getAvatarCompositeGraphProfile,
  resolveAvatarPanelFps,
  getNativeSoftwareDecoder,
  appendHardwareDecodeInputArgs,
  appendAvatarCompositeDeviceArgs,
  getV4l2TargetBitrate,
  getJetsonGstreamerBitrate,
  appendWhitelistedVideoEncoderArgs,
  formatFfmpegSeconds,
  formatFrameSeek,
  formatGstreamerFramerate,
  escapeFilterPath,
  createAssFilter,
  createRecordingArgs,
  createMp4FinalizeArgs,
  createBurnVideoFilter,
  createExplicitLeadingVideoPaddingGraph,
  createJetsonBurnLeadingVideoFilterGraph,
  createBurnArgs,
  createBurnRawVideoArgs,
  createJetsonNativeDecodeArgs,
  createBurnRawSceneFromPipeArgs,
  createJetsonGstreamerEncodeArgs,
  createBurnEncodedVideoMuxArgs,
  createBurnAudioMuxArgs,
  createAvatarOverlayFilterScript,
  createAvatarOverlayChunkFilterScript,
  clipAvatarOverlayEntries,
  createPreviewHlsArgs,
  runFfmpegToGstreamerJob,
  runJetsonNativeDecodeSceneEncodeJob,
  runJetsonNativeDecodeCudaSceneJob,
  createClipCopyArgs,
  createAccurateClipArgs,
  createSceneAssRemuxArgs,
  createConcatCopyArgs,
  createMergeKeyframeHeaderArgs,
  estimateMp4IndexReserveBytes,
  createNormalizeSegmentArgs,
  createNormalizeRawVideoArgs,
  createNormalizeEncodedVideoMuxArgs,
  createConcatTranscodeArgs,
  createBoundedEvenScaleFilter,
  selectHighestResolutionVideoInfo,
  shouldTranscodeConcat,
  assertSafeMergeTargetProfile,
  createConcatStreamSignature,
  writeConcatFile,
  escapeConcatPath,
  mergeDanmakuFiles,
  getSegmentDurationForMerge,
  copyFirstExistingFile
};
