const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { validateRemoteUrl } = require('./security.cjs');
const { ffmpegEnvironment } = require('../recording/fontconfig.cjs');
const { appendHardwareDecodeInputArgs, appendWhitelistedVideoEncoderArgs, formatFfmpegSeconds } = require('../recording/ffmpeg.cjs');
const { scanFullMedia } = require('../recording/media-full-scan.cjs');
const { atomicReplaceFile } = require('../recording/media-safety.cjs');

let ffmpegStatic = null;
try {
  ffmpegStatic = require('ffmpeg-static');
} catch {
  ffmpegStatic = null;
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const APP_NAME = 'BiliRecord2K';
const DEFAULT_PORT = 3263;
const STREAM_QN_PROBES = [25000, 20000, 15000, 10000, 400, 250, 150];
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const BURN_CODEC_CANDIDATES = [
  { value: 'libx265', label: 'H.265 软件编码', kind: 'software' },
  { value: 'libx264', label: 'H.264 软件编码', kind: 'software' },
  { value: 'hevc_nvenc', label: 'NVIDIA H.265 硬件编码', kind: 'hardware', vendor: 'nvidia' },
  { value: 'h264_nvenc', label: 'NVIDIA H.264 硬件编码', kind: 'hardware', vendor: 'nvidia' },
  { value: 'hevc_qsv', label: 'Intel H.265 硬件编码', kind: 'hardware', vendor: 'intel' },
  { value: 'h264_qsv', label: 'Intel H.264 硬件编码', kind: 'hardware', vendor: 'intel' },
  { value: 'hevc_amf', label: 'AMD H.265 硬件编码', kind: 'hardware', vendor: 'amd' },
  { value: 'h264_amf', label: 'AMD H.264 硬件编码', kind: 'hardware', vendor: 'amd' },
  { value: 'hevc_videotoolbox', label: 'Apple VideoToolbox H.265 硬件编码', kind: 'hardware', vendor: 'apple', platform: 'darwin' },
  { value: 'h264_videotoolbox', label: 'Apple VideoToolbox H.264 硬件编码', kind: 'hardware', vendor: 'apple', platform: 'darwin' },
  // Jetson's encoder is exposed through V4L2.  These FFmpeg codecs are
  // intentionally probed with an actual encode below: merely finding a DRM
  // card or nvidia-smi must never mark the backend usable.
  { value: 'hevc_v4l2m2m', label: 'V4L2 M2M H.265 硬件编码', kind: 'hardware', vendor: 'nvidia', platform: 'linux', backend: 'v4l2m2m' },
  { value: 'h264_v4l2m2m', label: 'V4L2 M2M H.264 硬件编码', kind: 'hardware', vendor: 'nvidia', platform: 'linux', backend: 'v4l2m2m' },
  // L4T R35's stock FFmpeg normally has only nvv4l2 decode.  The actual
  // encoder is exposed through these GStreamer elements, which the service
  // drives with a streaming raw-video bridge when their self-test succeeds.
  { value: 'hevc_nvv4l2', label: 'Jetson V4L2 H.265 硬件编码', kind: 'hardware', vendor: 'nvidia', platform: 'linux', backend: 'gstreamer', element: 'nvv4l2h265enc' },
  { value: 'h264_nvv4l2', label: 'Jetson V4L2 H.264 硬件编码', kind: 'hardware', vendor: 'nvidia', platform: 'linux', backend: 'gstreamer', element: 'nvv4l2h264enc' }
];
const BURN_CODEC_VALUES = new Set(BURN_CODEC_CANDIDATES.map((codec) => codec.value));
// JetPack images expose the NVIDIA memory converter under different element
// names.  R35 commonly ships nvvidconv, while newer stacks may provide
// nvvideoconvert instead.  A real pipeline test below chooses one; do not
// make the OS release itself a proxy for its multimedia stack.
const JETSON_GSTREAMER_CONVERTERS = ['nvvidconv', 'nvvideoconvert'];
// CUDA is able to retain every avatar overlay on-device.  Other GPU APIs
// do not consistently support our time-varying per-avatar expressions, but
// can still accelerate the expensive final alpha blend between the full
// ASS-rendered frame and the small, CPU-generated avatar panel.
const AVATAR_COMPOSITE_BACKENDS = [
  {
    value: 'cuda',
    label: 'NVIDIA CUDA 真实头像合成',
    mode: 'full',
    filters: ['hwupload_cuda', 'overlay_cuda', 'scale_cuda']
  },
  {
    value: 'vaapi',
    label: 'VA-API 透明图层最终合成',
    mode: 'final-blend',
    platform: 'linux',
    requiresRenderDevice: true,
    filters: ['hwupload', 'hwdownload', 'overlay_vaapi']
  },
  {
    value: 'vulkan',
    label: 'Vulkan 透明图层最终合成',
    mode: 'final-blend',
    filters: ['hwupload', 'hwdownload', 'overlay_vulkan']
  },
  {
    value: 'opencl',
    label: 'OpenCL 透明图层最终合成',
    mode: 'final-blend',
    filters: ['hwupload', 'hwdownload', 'overlay_opencl']
  }
];
const HARDWARE_DECODER_CANDIDATES = [
  { value: 'cuda', label: 'NVIDIA CUDA', vendor: 'nvidia' },
  { value: 'qsv', label: 'Intel Quick Sync', vendor: 'intel' },
  { value: 'd3d11va', label: 'Direct3D 11', platform: 'win32' },
  { value: 'dxva2', label: 'DirectX VA2', platform: 'win32' },
  { value: 'vaapi', label: 'VA-API', platform: 'linux', vendors: ['intel', 'amd'] },
  { value: 'videotoolbox', label: 'Apple VideoToolbox', vendor: 'apple', platform: 'darwin' },
  // Jetson's L4T FFmpeg exposes the NVIDIA decoder as a codec rather than a
  // `-hwaccel` device.  Probe the actual decoder on a matching small sample;
  // a Jetson image can list CUDA in `-hwaccels` while still lacking this
  // V4L2 decode path.
  {
    value: 'h264_nvv4l2dec',
    label: 'Jetson V4L2 H.264 硬件解码',
    vendor: 'nvidia',
    platform: 'linux',
    codec: 'h264',
    directDecoder: true
  },
  {
    value: 'hevc_nvv4l2dec',
    label: 'Jetson V4L2 H.265 硬件解码',
    vendor: 'nvidia',
    platform: 'linux',
    codec: 'hevc',
    directDecoder: true
  },
  // Some Ubuntu 22.04/24.04 FFmpeg builds expose the same V4L2 hardware as
  // the generic M2M decoder instead of NVIDIA's nvv4l2 name. Do not assume a
  // Jetson release here: the matching real decode probe decides whether this
  // path is offered.
  {
    value: 'h264_v4l2m2m',
    label: 'V4L2 M2M H.264 硬件解码',
    platform: 'linux',
    codec: 'h264',
    directDecoder: true
  },
  {
    value: 'hevc_v4l2m2m',
    label: 'V4L2 M2M H.265 硬件解码',
    platform: 'linux',
    codec: 'hevc',
    directDecoder: true
  }
];
const APP_ROOT = getAppRoot();
const APP_VERSION = getAppVersion();
const JETSON_SELF_TEST_SAMPLE_FILES = Object.freeze({
  h264: 'h264-sample.mp4',
  hevc: 'hevc-sample.mp4'
});
// 官方更新清单（releases/latest/download/update.json）与下载包共用镜像回退。
const OFFICIAL_RELEASE_DOWNLOAD_PREFIX = 'https://github.com/Metahumanz/LiveRecord2k/releases/';
const UPDATE_DOWNLOAD_MIRROR_PREFIX = 'https://gh-proxy.com/';
const UPDATE_DOWNLOAD_LOW_SPEED_BYTES_PER_SECOND = 64 * 1024;
const UPDATE_DOWNLOAD_LOW_SPEED_WINDOW_MS = 20 * 1000;

const danmakuClient = require('../danmaku/client.cjs');
const danmakuAss = require('../danmaku/ass.cjs');
const danmakuDedupe = require('../danmaku/dedupe.cjs');
const layoutEngine = require('../danmaku/layout-engine.cjs');
const sceneGraph = require('../danmaku/scene-graph.cjs');
const sceneAss = require('../danmaku/scene-ass.cjs');
const sceneRenderer = require('../danmaku/scene-renderer.cjs');
const ffmpegHelpers = require('../recording/ffmpeg.cjs');

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000, label = '网络请求', consumeResponse = null) {
  const timeout = Math.max(0, Number(timeoutMs || 0));
  if (!timeout) {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  timer.unref?.();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return consumeResponse ? await consumeResponse(response) : response;
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') {
      const timeoutError = new Error(`${label}超时（${timeout}ms）`);
      timeoutError.code = 'FETCH_TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function requestBiliJsonWithCookies(url) {
  const { response, text } = await fetchWithTimeout(
    url,
    {
      headers: {
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://passport.bilibili.com/',
        Origin: 'https://passport.bilibili.com',
        'User-Agent': USER_AGENT
      }
    },
    15000,
    'B站登录接口请求',
    async (response) => ({ response, text: await response.text() })
  );
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 120)}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`接口返回不是 JSON：${text.slice(0, 120)}`);
  }
  return {
    json,
    cookies: getSetCookieHeaders(response.headers)
  };
}

function getSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const combined = headers.get('set-cookie');
  if (!combined) {
    return [];
  }
  return splitSetCookieHeader(combined);
}

function splitSetCookieHeader(header) {
  return String(header)
    .split(/,(?=\s*[^;,=\s]+=[^;]+)/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function mergeCookieString(existingCookie, setCookieHeaders) {
  const jar = new Map();
  for (const part of String(existingCookie || '').split(';')) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index > 0) {
      jar.set(trimmed.slice(0, index), trimmed.slice(index + 1));
    }
  }

  for (const header of setCookieHeaders || []) {
    const pair = String(header).split(';')[0]?.trim();
    const index = pair.indexOf('=');
    if (index > 0) {
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  return Array.from(jar.entries())
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

function cookieHeadersFromLoginUrl(value) {
  let target;
  try {
    target = new URL(String(value || ''));
  } catch {
    return [];
  }
  const hostname = target.hostname.toLowerCase();
  if (
    hostname !== 'bilibili.com' &&
    !hostname.endsWith('.bilibili.com') &&
    hostname !== 'biligame.com' &&
    !hostname.endsWith('.biligame.com')
  ) {
    return [];
  }
  const allowedNames = new Map(
    ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3', 'buvid4'].map((name) => [
      name.toLowerCase(),
      name
    ])
  );
  const result = [];
  for (const part of target.search.slice(1).split('&')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    let name;
    try {
      name = decodeURIComponent(part.slice(0, separator).replace(/\+/g, ' '));
    } catch {
      continue;
    }
    const canonicalName = allowedNames.get(name.toLowerCase());
    const rawValue = part.slice(separator + 1);
    if (!canonicalName || !rawValue || /[\r\n;]/.test(rawValue)) continue;
    result.push(`${canonicalName}=${rawValue}`);
  }
  return result;
}

function sanitizeFilename(name) {
  return String(name || 'recording')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]/g, '').trim();
}

function createImageProxyHeaders(target, cookie) {
  const headers = {
    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'User-Agent': USER_AGENT
  };
  if (isBilibiliHost(target.hostname)) {
    headers.Referer = 'https://live.bilibili.com/';
    const safeCookie = sanitizeHeaderValue(cookie);
    if (safeCookie) {
      headers.Cookie = safeCookie;
    }
  }
  return headers;
}

function createPreviewProxyHeaders(target, cookie, rangeHeader) {
  const headers = {
    Accept: '*/*',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'User-Agent': USER_AGENT
  };
  if (isBilibiliHost(target.hostname)) {
    headers.Referer = 'https://live.bilibili.com/';
    const safeCookie = sanitizeHeaderValue(cookie);
    if (safeCookie) {
      headers.Cookie = safeCookie;
    }
  }
  const range = sanitizeHeaderValue(rangeHeader);
  if (range) {
    headers.Range = range;
  }
  return headers;
}

function isPreviewPlaylist(target, body) {
  const pathname = target.pathname.toLowerCase();
  if (pathname.endsWith('.m3u8')) {
    return true;
  }
  const prefix = body.subarray(0, 16).toString('utf8').trimStart();
  return prefix.startsWith('#EXTM3U');
}

function rewriteHlsManifest(text, baseUrl, resourcePath) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => rewriteHlsManifestLine(line, baseUrl, resourcePath))
    .join('\n');
}

function rewriteHlsManifestLine(line, baseUrl, resourcePath) {
  const trimmed = String(line || '').trim();
  if (!trimmed) {
    return line;
  }
  if (trimmed.startsWith('#')) {
    return line.replace(/URI="([^"]+)"/g, (match, uri) => {
      const resolved = resolveHlsResourceUrl(uri, baseUrl);
      return resolved ? `URI="${resourcePath(resolved)}"` : match;
    });
  }
  const resolved = resolveHlsResourceUrl(trimmed, baseUrl);
  return resolved ? resourcePath(resolved) : line;
}

function resolveHlsResourceUrl(value, baseUrl) {
  const text = String(value || '').trim();
  if (!text || /^(?:data|blob):/i.test(text)) {
    return '';
  }
  try {
    return new URL(text, baseUrl).toString();
  } catch {
    return '';
  }
}

function previewMimeType(pathname) {
  const ext = path.extname(String(pathname || '')).toLowerCase();
  return (
    {
      '.m3u8': 'application/vnd.apple.mpegurl',
      '.m4s': 'video/iso.segment',
      '.mp4': 'video/mp4',
      '.ts': 'video/mp2t',
      '.aac': 'audio/aac',
      '.mp3': 'audio/mpeg',
      '.webvtt': 'text/vtt'
    }[ext] || 'application/octet-stream'
  );
}

function isBilibiliHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'bilibili.com' ||
    host.endsWith('.bilibili.com') ||
    host === 'bilivideo.com' ||
    host.endsWith('.bilivideo.com') ||
    host === 'bilivideo.cn' ||
    host.endsWith('.bilivideo.cn') ||
    host === 'hdslb.com' ||
    host.endsWith('.hdslb.com') ||
    host === 'biliimg.com' ||
    host.endsWith('.biliimg.com')
  );
}

function getCookieValue(cookie, key) {
  const expectedKey = String(key || '').toLowerCase();
  for (const part of String(cookie || '').split(';')) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index > 0 && trimmed.slice(0, index).toLowerCase() === expectedKey) {
      return trimmed.slice(index + 1);
    }
  }
  return '';
}

function createBiliError(label, payload) {
  const code = Number(payload?.code);
  const message = String(payload?.message || payload?.msg || code || '未知错误');
  if (code === -352) {
    return new Error(
      `${label}接口返回 -352：疑似 B 站风控或登录态不足。请到设置页扫码登录；如果已登录，重新扫码刷新 Cookie 后再试。`
    );
  }
  if (code === -101) {
    return new Error(`${label}接口提示账号未登录：请到设置页扫码登录后再试。`);
  }
  return new Error(`${label}接口返回 ${Number.isNaN(code) ? message : code}：${message}`);
}

function normalizeContainer(value) {
  return value === 'mkv' ? 'mkv' : 'mp4';
}

function normalizeContainerStage(value) {
  const stage = String(value || '').trim();
  return ['capturing', 'finalizing', 'ready', 'failed'].includes(stage) ? stage : undefined;
}

function normalizeCommandCounts(value) {
  if (!value || typeof value !== 'object') {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, count]) => [String(key), Number(count || 0)])
      .filter(([key, count]) => key && Number.isFinite(count) && count > 0)
  );
}

function mergeCommandCounts(items) {
  const merged = {};
  for (const item of items || []) {
    for (const [key, count] of Object.entries(normalizeCommandCounts(item))) {
      merged[key] = (merged[key] || 0) + count;
    }
  }
  return merged;
}

function findVaapiRenderDevice() {
  if (process.platform !== 'linux') return '';
  try {
    const device = fs
      .readdirSync('/dev/dri', { withFileTypes: true })
      .filter((entry) => entry.isCharacterDevice?.() || entry.isFile?.() || entry.isSymbolicLink?.())
      .map((entry) => entry.name)
      .filter((name) => /^renderD\d+$/.test(name))
      .sort()[0];
    return device ? path.join('/dev/dri', device) : '';
  } catch {
    return '';
  }
}

function getAvatarCompositeFilterGraph(backend) {
  switch (backend) {
    case 'vaapi':
      return [
        '[0:v]format=nv12,hwupload[base]',
        '[1:v]format=yuva420p,hwupload[avatar]',
        '[base][avatar]overlay_vaapi=x=8:y=8,hwdownload,format=nv12,format=yuv420p[out]'
      ].join(';');
    case 'vulkan':
      return [
        '[0:v]format=yuva420p,hwupload[base]',
        '[1:v]format=yuva420p,hwupload[avatar]',
        '[base][avatar]overlay_vulkan=x=8:y=8,hwdownload,format=yuva420p,format=yuv420p[out]'
      ].join(';');
    case 'opencl':
      return [
        '[0:v]format=yuva420p,hwupload[base]',
        '[1:v]format=yuva420p,hwupload[avatar]',
        '[base][avatar]overlay_opencl=x=8:y=8:eof_action=pass:repeatlast=0,hwdownload,format=yuva420p,format=yuv420p[out]'
      ].join(';');
    default:
      return '';
  }
}

function getAvatarCompositeDeviceSpec(backend, deviceName, options = {}) {
  const name = String(deviceName || 'br2k_avatar_probe').trim() || 'br2k_avatar_probe';
  if (backend === 'vaapi') {
    const renderDevice = String(options.renderDevice || options.device || '').trim();
    return renderDevice ? `vaapi=${name}:${renderDevice}` : '';
  }
  if (backend === 'vulkan') return `vulkan=${name}:0`;
  if (backend === 'opencl') return `opencl=${name}`;
  return '';
}

function isSoftwareAvatarCompositeDevice(output) {
  // Vulkan/OpenCL can silently select llvmpipe, lavapipe, SwiftShader or a
  // CPU OpenCL runtime. Those paths are useful for compatibility testing,
  // but presenting them as an acceleration backend would make rendering
  // slower on many low-power machines.
  return /(?:llvmpipe|lavapipe|swiftshader|software rasterizer|\bpocl\b|portable computing language|\bcpu(?:\s+opencl|\s+device| runtime)\b)/i.test(
    String(output || '')
  );
}

async function testFfmpegAvatarCompositeBackend(ffmpegPath, backend, options = {}) {
  const value = String(typeof backend === 'string' ? backend : backend?.value || '').trim().toLowerCase();
  if (value === 'cuda') return testFfmpegCudaAvatarComposite(ffmpegPath);
  const candidate = AVATAR_COMPOSITE_BACKENDS.find((item) => item.value === value);
  if (!candidate) return { ok: false, reason: `不支持的头像合成后端：${value || '未知'}` };
  const deviceName = 'br2k_avatar_probe';
  const deviceSpec = getAvatarCompositeDeviceSpec(value, deviceName, options);
  if (!deviceSpec) {
    return { ok: false, reason: value === 'vaapi' ? '未找到 VA-API render 节点' : '无法初始化 GPU 设备' };
  }
  const filterGraph = getAvatarCompositeFilterGraph(value);
  try {
    const result = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'verbose',
        '-init_hw_device',
        deviceSpec,
        '-filter_hw_device',
        deviceName,
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=64x64:r=1:d=1,format=yuv420p',
        '-f',
        'lavfi',
        '-i',
        'color=c=white@0.5:s=16x16:r=1:d=1,format=rgba',
        '-filter_complex',
        filterGraph,
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-f',
        'null',
        '-'
      ],
      { timeoutMs: 10000, maxOutputBytes: 128 * 1024 }
    );
    const output = `${result.stderr || ''}\n${result.stdout || ''}`;
    if (result.status === 0 && !result.error) {
      if (isSoftwareAvatarCompositeDevice(output)) {
        return { ok: false, reason: '检测到软件 Vulkan/OpenCL 设备，不将其作为 GPU 加速后端' };
      }
      return { ok: true, reason: '' };
    }
    const detail = compactLogLine(output);
    return {
      ok: false,
      reason: result.timedOut
        ? `${candidate.label}测试超时`
        : detail || result.error?.message || `ffmpeg 退出码 ${result.status}`
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// A filter/encoder inventory is not evidence that a desktop NVIDIA card can
// actually create CUDA surfaces, alpha-blend them, then start an NVENC
// session. This probe performs all three on ordinary GeForce desktop and
// laptop GPUs. It intentionally has no Jetson NVMM/V4L2 dependency.
async function testFfmpegDesktopCudaPipeline(ffmpegPath, options = {}) {
  const codec = /^(?:h264|hevc)_nvenc$/.test(String(options.codec || ''))
    ? String(options.codec)
    : 'hevc_nvenc';
  const deviceName = 'br2k_desktop_cuda_probe';
  const runner = typeof options.runCapturedProcess === 'function' ? options.runCapturedProcess : runCapturedProcess;
  try {
    const result = await runner(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-init_hw_device', `cuda=${deviceName}:0`, '-filter_hw_device', deviceName,
        '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=1,format=yuv420p',
        '-f', 'lavfi', '-i', 'color=c=white@0.5:s=48x48:r=30:d=1,format=rgba',
        '-filter_complex',
        '[0:v]format=yuv420p,hwupload_cuda[base];' +
          '[1:v]format=yuva420p,hwupload_cuda[overlay];' +
          '[base][overlay]overlay_cuda=x=20:y=20,scale_cuda=format=yuv420p[out]',
        '-map', '[out]', '-frames:v', '30', '-an', '-c:v', codec, '-f', 'null', '-'
      ],
      { timeoutMs: Math.max(5_000, Number(options.timeoutMs || 15_000)), maxOutputBytes: 128 * 1024 }
    );
    if (result.status === 0 && !result.error && !result.timedOut) return { ok: true, codec, reason: '' };
    const detail = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
    return {
      ok: false,
      codec,
      reason: result.timedOut ? '桌面 CUDA 合成/NVENC 自检超时' : detail || result.error?.message || `ffmpeg 退出码 ${result.status}`
    };
  } catch (error) {
    return { ok: false, codec, reason: error.message };
  }
}

async function detectDesktopCudaCapability(ffmpegPath, options = {}) {
  // NVMM is Jetson-specific. Never relabel an ARM64 Jetson as a desktop CUDA
  // backend simply because its FFmpeg happens to expose CUDA.
  const platform = String(options.platform || process.platform);
  const arch = String(options.arch || process.arch);
  if (platform === 'linux' && arch === 'arm64') {
    return { available: false, reason: '当前为 Jetson 平台，使用 NVMM CUDA 能力模型。' };
  }
  const hwaccels = Array.isArray(options.hwaccels) ? options.hwaccels : [];
  const filterNames = options.filterNames instanceof Set ? options.filterNames : new Set(options.filterNames || []);
  const burnCodecs = Array.isArray(options.burnCodecs) ? options.burnCodecs : [];
  if (!hwaccels.includes('cuda')) return { available: false, reason: 'ffmpeg 未检测到 CUDA 硬件设备。' };
  const missing = ['hwupload_cuda', 'overlay_cuda', 'scale_cuda'].filter((filter) => !filterNames.has(filter));
  if (missing.length) return { available: false, reason: `ffmpeg 缺少 CUDA 滤镜：${missing.join('、')}。` };
  const encoder = burnCodecs.find((candidate) => /^(?:hevc|h264)_nvenc$/.test(String(candidate?.value || '')));
  if (!encoder) return { available: false, reason: '没有通过真实自检的 NVIDIA NVENC 编码器。' };
  const test = await testFfmpegDesktopCudaPipeline(ffmpegPath, {
    codec: encoder.value,
    runCapturedProcess: options.runCapturedProcess
  });
  if (!test.ok) return { available: false, reason: test.reason, encoder: encoder.value };
  const decoders = Array.isArray(options.hardwareDecoders) ? options.hardwareDecoders : [];
  return {
    available: true,
    backend: 'cuda-ffmpeg',
    encoder: encoder.value,
    compositor: 'overlay_cuda',
    decoder: decoders.some((entry) => entry?.value === 'cuda') ? 'cuda' : '',
    // This admits CUDA texture upload/blend/NVENC only. Complete text/card
    // Scene production stays behind the independent visual conformance gate.
    fullSceneProduction: false,
    reason: ''
  };
}

async function detectJetsonRuntimeIdentity(options = {}) {
  const fileSystem = options.fileSystem || fs;
  const readFile = options.readFile || ((filePath) => fileSystem.promises.readFile(filePath, 'utf8'));
  const runProcess = options.runCapturedProcess || runCapturedProcess;
  const release = await readFile('/etc/nv_tegra_release').catch(() => '');
  const packageProbe = await runProcess('dpkg-query', ['-W', '-f=${Version}', 'nvidia-l4t-core'], {
    timeoutMs: 3000,
    maxOutputBytes: 16 * 1024
  }).catch(() => ({ status: 1, stdout: '', stderr: '' }));
  const cudaProbe = await runProcess(String(options.nvidiaSmiPath || 'nvidia-smi'), ['--query-gpu=driver_version', '--format=csv,noheader'], {
    timeoutMs: 3000,
    maxOutputBytes: 16 * 1024
  }).catch(() => ({ status: 1, stdout: '', stderr: '' }));
  return {
    l4tRelease: String(release || '').trim(),
    l4tPackage: packageProbe.status === 0 ? String(packageProbe.stdout || '').trim() : '',
    cudaDriver: cudaProbe.status === 0 ? String(cudaProbe.stdout || '').trim() : '',
    elements: options.elements || {}
  };
}

async function detectFfmpegAvatarCompositeBackend(ffmpegPath, { hwaccels = [], filterNames = new Set() } = {}) {
  const attempts = [];
  let cudaReason = '';
  for (const candidate of AVATAR_COMPOSITE_BACKENDS) {
    if (candidate.platform && candidate.platform !== process.platform) continue;
    if (candidate.value === 'cuda' && !hwaccels.includes('cuda')) {
      cudaReason = '未检测到可用的 CUDA 透明图层合成链路';
      attempts.push(`${candidate.label}：${cudaReason}`);
      continue;
    }
    const missingFilter = candidate.filters.find((filter) => !filterNames.has(filter));
    if (missingFilter) {
      const reason = `ffmpeg 未包含滤镜 ${missingFilter}`;
      if (candidate.value === 'cuda') cudaReason = reason;
      attempts.push(`${candidate.label}：${reason}`);
      continue;
    }
    const renderDevice = candidate.requiresRenderDevice ? findVaapiRenderDevice() : '';
    const probe = await testFfmpegAvatarCompositeBackend(ffmpegPath, candidate, { renderDevice });
    if (probe.ok) {
      return {
        backend: {
          value: candidate.value,
          label: candidate.label,
          mode: candidate.mode,
          ...(renderDevice ? { device: renderDevice } : {})
        },
        reason: '',
        cudaReason
      };
    }
    if (candidate.value === 'cuda') cudaReason = probe.reason || 'CUDA 透明图层测试未通过';
    attempts.push(`${candidate.label}：${probe.reason || '测试未通过'}`);
  }
  return {
    backend: null,
    reason: attempts.length
      ? `未检测到可用的 GPU 透明图层合成链路（${attempts.join('；')}）`
      : '未检测到可用的 GPU 透明图层合成链路',
    cudaReason
  };
}

async function detectFfmpegCapabilities(ffmpegPath, options = {}) {
  const [encoderProbe, hwaccelProbe, filterProbe, videoAdapters] = await Promise.all([
    runFfmpegProbe(ffmpegPath, ['-hide_banner', '-encoders']),
    runFfmpegProbe(ffmpegPath, ['-hide_banner', '-hwaccels']),
    runFfmpegProbe(ffmpegPath, ['-hide_banner', '-filters']),
    detectVideoAdapters()
  ]);
  const encoderNames = parseFfmpegEncoderNames(encoderProbe.output);
  const hwaccels = parseFfmpegHwaccels(hwaccelProbe.output);
  const filterNames = parseFfmpegFilterNames(filterProbe.output);
  const burnCodecs = [];
  const unavailableBurnCodecs = [];
  const gstreamerEncoders = [];
  const jetsonBurnTests = {};

  for (const candidate of BURN_CODEC_CANDIDATES) {
    if (candidate.platform === 'darwin' && process.platform !== 'darwin') continue;
    if (process.platform === 'darwin' && candidate.kind === 'hardware' && candidate.platform !== 'darwin') continue;
    if (candidate.backend === 'gstreamer') {
      if (!shouldTestHardwareEncoder(candidate, videoAdapters)) {
        unavailableBurnCodecs.push({ ...candidate, reason: '当前平台不支持 Jetson GStreamer 编码后端' });
        continue;
      }
      let test;
      try {
        test = typeof options.testJetsonEndToEnd === 'function'
          ? await options.testJetsonEndToEnd(candidate, { encoderNames, hwaccels, filterNames, videoAdapters })
          : {
              ok: false,
              reason: '尚未运行完整 Jetson 烧录链路自检，不能标记为烧录可用。',
              stages: {}
            };
      } catch (error) {
        test = { ok: false, reason: compactLogLine(error?.message || String(error)), stages: {} };
      }
      if (!test || typeof test !== 'object') {
        test = { ok: false, reason: 'Jetson 完整烧录链路自检没有返回有效结果。', stages: {} };
      }
      jetsonBurnTests[candidate.value] = {
        codec: candidate.value,
        ok: Boolean(test?.ok),
        reason: String(test?.reason || ''),
        converter: String(test?.converter || ''),
        stages: test?.stages || {}
      };
      if (!test.ok) {
        unavailableBurnCodecs.push({ ...candidate, reason: test.reason || 'Jetson 完整烧录链路自检未通过' });
        continue;
      }
      burnCodecs.push({ ...candidate, converter: test.converter || JETSON_GSTREAMER_CONVERTERS[0] });
      gstreamerEncoders.push(candidate.value);
      continue;
    }
    if (!encoderNames.has(candidate.value)) {
      unavailableBurnCodecs.push({ ...candidate, reason: 'ffmpeg 未包含该编码器' });
      continue;
    }
    if (candidate.kind === 'hardware') {
      if (!shouldTestHardwareEncoder(candidate, videoAdapters)) {
        unavailableBurnCodecs.push({ ...candidate, reason: '未检测到对应显卡' });
        continue;
      }
      const test = await testFfmpegEncoder(ffmpegPath, candidate.value);
      if (!test.ok) {
        unavailableBurnCodecs.push({ ...candidate, reason: test.reason || '硬件编码测试未通过' });
        continue;
      }
    }
    burnCodecs.push(candidate);
  }

  const avatarComposite = await detectFfmpegAvatarCompositeBackend(ffmpegPath, {
    hwaccels,
    filterNames
  });
  const [ffmpegHardwareDecoders, jetsonHardwareDecoders] = await Promise.all([
    detectFfmpegHardwareDecoders(ffmpegPath, {
      encoderNames,
      hwaccels,
      videoAdapters
    }),
    detectJetsonGstreamerDecoders()
  ]);
  const hardwareDecoders = [
    ...jetsonHardwareDecoders,
    ...ffmpegHardwareDecoders.filter((decoder) => !/^(?:h264|hevc)_(?:nvv4l2dec|v4l2m2m)$/.test(String(decoder.value || '')))
  ];
  const desktopCuda = await detectDesktopCudaCapability(ffmpegPath, {
    hwaccels,
    filterNames,
    burnCodecs,
    hardwareDecoders
  });

  return {
    burnCodecs,
    unavailableBurnCodecs,
    hwaccels,
    hardwareDecoders,
    videoAdapters,
    gstreamerEncoders,
    jetsonBurnTests,
    // Keep the CUDA fields for existing installations and persisted
    // diagnostics. New callers should prefer avatarComposite: it can also
    // describe an actually-probed VA-API, Vulkan or OpenCL final blend.
    avatarComposite: avatarComposite.backend,
    avatarCompositeReason: avatarComposite.reason || '',
    cudaAvatarComposite: avatarComposite.backend?.value === 'cuda',
    cudaAvatarCompositeReason:
      avatarComposite.backend?.value === 'cuda'
        ? ''
        : avatarComposite.cudaReason || avatarComposite.reason || '',
    desktopCuda,
    probedAt: Date.now(),
    probeError: encoderProbe.ok ? '' : encoderProbe.error
  };
}

function shouldTestHardwareDecoder(candidate, hwaccels, adapters, platform = process.platform) {
  if (candidate.platform && candidate.platform !== platform) return false;
  // nvv4l2dec is selected with `-c:v`, not `-hwaccel`, so it is absent from
  // FFmpeg's hwaccel list. The following real decode probe is its authority.
  if (!candidate.directDecoder && !hwaccels.includes(candidate.value)) return false;
  if (candidate.vendor && platform === 'win32' && !hasVideoAdapterVendor(adapters, candidate.vendor)) return false;
  if (
    Array.isArray(candidate.vendors) &&
    adapters.length > 0 &&
    !candidate.vendors.some((vendor) => hasVideoAdapterVendor(adapters, vendor))
  ) {
    return false;
  }
  return true;
}

function getJetsonSelfTestSamplePath(sourceCodec, options = {}) {
  const codec = String(sourceCodec || '').toLowerCase();
  const configured = options.samplePaths && String(options.samplePaths[codec] || '').trim();
  const candidates = [
    configured,
    path.join(String(options.appRoot || APP_ROOT), 'assets', 'jetson-self-test', JETSON_SELF_TEST_SAMPLE_FILES[codec] || ''),
    path.resolve(__dirname, '..', '..', 'assets', 'jetson-self-test', JETSON_SELF_TEST_SAMPLE_FILES[codec] || '')
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile() && fs.statSync(candidate).size >= 1024;
    } catch {
      return false;
    }
  }) || '';
}

async function testFfmpegHardwareDecoder(ffmpegPath, accelerator, inputPath) {
  try {
    const cuda = accelerator === 'cuda';
    const videoToolbox = accelerator === 'videotoolbox';
    const inputArgs = [];
    appendHardwareDecodeInputArgs(inputArgs, accelerator, { cudaOutput: cuda });
    if (videoToolbox) inputArgs.push('-hwaccel_output_format', 'videotoolbox_vld');
    // Require a device frame so these probes cannot pass with a CPU decoder.
    const scale = 'scale=320:180,format=yuv420p';
    const filter = cuda || videoToolbox ? `hwdownload,format=nv12|p010le,${scale}` : scale;
    const result = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        ...(videoToolbox ? ['-abort_on', 'empty_output'] : []),
        ...inputArgs,
        '-i',
        inputPath,
        '-frames:v',
        '1',
        '-vf',
        filter,
        '-an',
        '-f',
        'null',
        '-'
      ],
      { timeoutMs: 10000, maxOutputBytes: 128 * 1024 }
    );
    if (result.status === 0 && !result.error && !result.timedOut) {
      return { ok: true, reason: '' };
    }
    const output = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
    return {
      ok: false,
      reason: result.timedOut ? '硬件解码测试超时' : output || result.error?.message || `ffmpeg 退出码 ${result.status}`
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

async function detectFfmpegHardwareDecoders(ffmpegPath, options = {}) {
  const hwaccels = Array.isArray(options.hwaccels) ? options.hwaccels : [];
  const videoAdapters = Array.isArray(options.videoAdapters) ? options.videoAdapters : [];
  const candidates = HARDWARE_DECODER_CANDIDATES.filter((candidate) =>
    shouldTestHardwareDecoder(candidate, hwaccels, videoAdapters)
  );
  const sourceProfiles = ['h264', 'hevc']
    .map((codec) => ({ codec, samplePath: getJetsonSelfTestSamplePath(codec, options) }))
    .filter((profile) => profile.samplePath);
  if (!candidates.length || !sourceProfiles.length) return [];
  const supported = [];
  for (const candidate of candidates) {
    for (const { codec, samplePath } of sourceProfiles) {
      if (candidate.codec && candidate.codec !== codec) continue;
      const result = await testFfmpegHardwareDecoder(ffmpegPath, candidate.value, samplePath);
      if (result.ok) {
        supported.push({
          value: candidate.value,
          label: candidate.label,
          vendor: candidate.vendor,
          codec
        });
      }
    }
  }
  return supported;
}

// Jetson NVDEC is exposed reliably by the GStreamer nvv4l2decoder element,
// not by whatever optional wrappers an NVIDIA-flavoured FFmpeg happens to
// ship.  Probe the real device as the service account, then decode 60 frames
// from each package-owned MP4 sample through qtdemux and the matching parser.
async function testJetsonGstreamerDecoder(codec, samplePath, options = {}) {
  if (String(options.platform || process.platform) !== 'linux') return { ok: false, reason: '仅在 Linux Jetson 上测试' };
  try {
    await fsp.access('/dev/v4l2-nvdec', fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    return { ok: false, reason: `/dev/v4l2-nvdec 对服务用户不可访问：${error.code || error.message}` };
  }
  const parser = String(codec) === 'hevc' ? 'h265parse' : 'h264parse';
  const result = await runCapturedProcess(options.gstreamerPath || 'gst-launch-1.0', [
    '-q', 'filesrc', `location=${samplePath}`, '!', 'qtdemux', 'name=demux', 'demux.', '!', parser, '!',
    'nvv4l2decoder', '!', 'nvvidconv', '!', 'video/x-raw,format=I420', '!', 'identity', 'eos-after=60', '!', 'fakesink', 'sync=false'
  ], { timeoutMs: 20_000, maxOutputBytes: 128 * 1024 });
  if (result.status === 0 && !result.error && !result.timedOut) return { ok: true, reason: '' };
  const detail = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
  return { ok: false, reason: result.timedOut ? 'GStreamer nvv4l2decoder 测试超时' : detail || result.error?.message || `退出码 ${result.status}` };
}

async function detectJetsonGstreamerDecoders(options = {}) {
  if (String(options.platform || process.platform) !== 'linux') return [];
  const result = [];
  for (const codec of ['h264', 'hevc']) {
    const samplePath = getJetsonSelfTestSamplePath(codec, options);
    if (!samplePath) continue;
    const probe = await testJetsonGstreamerDecoder(codec, samplePath, options);
    if (probe.ok) result.push({
      value: 'gstreamer-nvv4l2',
      label: `Jetson NVDEC ${codec.toUpperCase()}（GStreamer nvv4l2decoder）`,
      vendor: 'nvidia',
      codec,
      backend: 'gstreamer',
      element: 'nvv4l2decoder'
    });
  }
  return result;
}

async function runFfmpegProbe(ffmpegPath, args, options = {}) {
  try {
    const result = await runCapturedProcess(ffmpegPath, args, {
      onChild: options.onChild,
      timeoutMs: Number(options.timeoutMs || 8000),
      maxOutputBytes: Number(options.maxOutputBytes || 256 * 1024)
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    return {
      ok: result.status === 0 && !result.error && !result.timedOut,
      output,
      error: result.timedOut
        ? `ffmpeg 探测超时（${result.timeoutMs}ms）`
        : result.error
          ? result.error.message
          : result.status === 0
            ? ''
            : compactLogLine(output)
    };
  } catch (error) {
    return { ok: false, output: '', error: error.message };
  }
}

function parseFfmpegInputProtocols(output) {
  const lines = String(output || '').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === 'Input:');
  const end = lines.findIndex((line, index) => index > start && line.trim() === 'Output:');
  if (start < 0 || end < 0) return new Set();
  return new Set(lines.slice(start + 1, end).map((line) => line.trim()).filter((line) => /^[a-z0-9+.-]+$/i.test(line)));
}

async function probeMediaFirstVideoPacket(ffmpegPath, filePath, options = {}) {
  if (!ffmpegPath || !filePath) return false;
  const result = await runCapturedProcess(ffmpegPath, [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-i', filePath, '-map', '0:v:0', '-frames:v', '1',
    ...(options.decode ? ['-threads:v', '1'] : ['-c', 'copy']), '-f', 'framecrc', '-'
  ], { timeoutMs: Number(options.timeoutMs || 8000), maxOutputBytes: 128 * 1024 });
  return result.status === 0 && !result.timedOut && /^\s*0,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*[1-9]\d*,/m.test(result.stdout || '');
}

function runCapturedProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(0, Number(options.timeoutMs || 0));
    const idleTimeoutMs = Math.max(0, Number(options.idleTimeoutMs || 0));
    const maxOutputBytes = Math.max(1024, Number(options.maxOutputBytes || 256 * 1024));
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let idleTimedOut = false;
    let settled = false;
    let timer = null;
    let idleTimer = null;

    const resetIdleTimer = () => {
      if (!idleTimeoutMs || settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        child.kill('SIGKILL');
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const appendOutput = (current, chunk) => `${current}${chunk.toString('utf8')}`.slice(-maxOutputBytes);
    const finish = (status, signal, error = null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      options.onChild?.(null);
      resolve({ status, signal, stdout, stderr, error, timedOut, idleTimedOut, timeoutMs, idleTimeoutMs });
    };

    try {
      const hasInput = options.input !== undefined && options.input !== null;
      child = spawn(command, args, {
        windowsHide: true,
        stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: ffmpegEnvironment(options.env || process.env)
      });
      options.onChild?.(child);
      resetIdleTimer();
      if (hasInput) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(String(options.input));
      }
    } catch (error) {
      finish(null, null, error);
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdout = appendOutput(stdout, chunk);
      resetIdleTimer();
      options.onStdout?.(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendOutput(stderr, chunk);
      options.onStderr?.(chunk.toString('utf8'));
    });
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (status, signal) => finish(status, signal));

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

function parseFfmpegEncoderNames(output) {
  const names = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s*[A-Z.]{6}\s+([^\s]+)\s+/i.exec(line);
    if (match) {
      names.add(match[1]);
    }
  }
  return names;
}

function parseFfmpegHwaccels(output) {
  return String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes(':'))
    .filter((line) => /^[a-z0-9_]+$/i.test(line));
}

function parseFfmpegFilterNames(output) {
  const names = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s*[A-Z.]{3}\s+([^\s]+)/i.exec(line);
    if (match) {
      names.add(match[1]);
    }
  }
  return names;
}

async function detectVideoAdapters({ platform = process.platform, runProcess = runCapturedProcess } = {}) {
  if (platform !== 'win32' && platform !== 'linux') return [];
  const adapters = platform === 'win32' ? await detectWindowsVideoAdapters(runProcess) : await detectLinuxVideoAdapters();
  // CIM can be unavailable or omit an adapter. NVIDIA's driver query lets the
  // existing FFmpeg probes test the hardware in either case.
  if (!hasVideoAdapterVendor(adapters, 'nvidia')) {
    const result = await runProcess(
      'nvidia-smi',
      ['--query-gpu=name', '--format=csv,noheader'],
      { timeoutMs: 3000, maxOutputBytes: 32 * 1024 }
    );
    if (result.status === 0) {
      for (const line of String(result.stdout || '').split(/\r?\n/)) {
        const name = line.trim();
        if (name && name !== 'No devices were found') adapters.push({ name, vendor: 'nvidia' });
      }
    }
  }
  if (platform === 'win32') return adapters;
  return Array.from(new Map(adapters.map((adapter) => [`${adapter.vendor}:${adapter.name}`, adapter])).values());
}

async function detectLinuxVideoAdapters() {
  const adapters = [];
  const entries = await fsp.readdir('/sys/class/drm', { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!/^card\d+$/.test(entry.name)) continue;
    const deviceRoot = path.join('/sys/class/drm', entry.name, 'device');
    const [vendorId, uevent] = await Promise.all([
      fsp.readFile(path.join(deviceRoot, 'vendor'), 'utf8').catch(() => ''),
      fsp.readFile(path.join(deviceRoot, 'uevent'), 'utf8').catch(() => '')
    ]);
    const label = `${entry.name} ${vendorId.trim()} ${uevent}`.trim();
    const vendor = detectVideoAdapterVendor(label);
    if (vendor !== 'unknown') adapters.push({ name: label.split(/\r?\n/)[0], vendor });
  }
  return adapters;
}

async function detectWindowsVideoAdapters(runProcess) {
  const command =
    'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,PNPDeviceID | ConvertTo-Json -Compress';
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    try {
      const result = await runProcess(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
        timeoutMs: 8000,
        maxOutputBytes: 128 * 1024
      });
      if (result.status !== 0 || !String(result.stdout || '').trim()) {
        continue;
      }
      const parsed = JSON.parse(result.stdout);
      const adapters = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
      return adapters
        .map((adapter) => {
          const name = String(adapter.Name || '').trim();
          const compatibility = String(adapter.AdapterCompatibility || '').trim();
          const pnpDeviceId = String(adapter.PNPDeviceID || '').trim();
          return {
            name: name || compatibility || pnpDeviceId,
            vendor: detectVideoAdapterVendor(`${name} ${compatibility} ${pnpDeviceId}`)
          };
        })
        .filter((adapter) => adapter.name);
    } catch {
      // Try the next shell.
    }
  }
  return [];
}

function detectVideoAdapterVendor(value) {
  const text = String(value || '').toLowerCase();
  if (text.includes('nvidia') || text.includes('ven_10de') || text.includes('0x10de')) {
    return 'nvidia';
  }
  if (text.includes('intel') || text.includes('ven_8086') || text.includes('0x8086')) {
    return 'intel';
  }
  if (text.includes('amd') || text.includes('radeon') || text.includes('advanced micro devices') || text.includes('ven_1002') || text.includes('0x1002')) {
    return 'amd';
  }
  return 'unknown';
}

function hasVideoAdapterVendor(adapters, vendor) {
  return adapters.some((adapter) => adapter.vendor === vendor);
}

function shouldTestHardwareEncoder(candidate, adapters, platform = process.platform) {
  if (candidate.platform && candidate.platform !== platform) return false;
  return String(platform) !== 'win32' || hasVideoAdapterVendor(adapters, candidate.vendor);
}

async function testFfmpegEncoder(ffmpegPath, codec, options = {}) {
  const width = Math.max(64, Math.round(Number(options.width) || 256));
  const height = Math.max(64, Math.round(Number(options.height) || 144));
  const rate = Math.max(1, Math.round(Number(options.rate) || 1));
  const frames = Math.max(1, Math.round(Number(options.frames) || 1));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000);
  try {
    const videoToolbox = /^(?:h264|hevc)_videotoolbox$/.test(codec);
    const encoderArgs = [];
    if (videoToolbox) appendWhitelistedVideoEncoderArgs(encoderArgs, { codec, quality: 24 });
    else encoderArgs.push('-c:v', codec);
    const result = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        ...(videoToolbox ? ['-abort_on', 'empty_output'] : []),
        '-f',
        'lavfi',
        '-i',
        `testsrc2=size=${width}x${height}:rate=${rate}`,
        '-frames:v',
        String(frames),
        '-an',
        ...encoderArgs,
        '-f',
        'null',
        '-'
      ],
      {
        timeoutMs,
        maxOutputBytes: 128 * 1024
      }
    );
    if (result.status === 0 && !result.error) {
      return { ok: true, reason: '' };
    }
    const output = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
    return {
      ok: false,
      reason: result.timedOut ? '硬件编码测试超时' : output || result.error?.message || `ffmpeg 退出码 ${result.status}`
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

async function testJetsonGstreamerEncoder(candidate, options = {}) {
  const element = String(candidate?.element || '').trim();
  const codec = String(candidate?.value || '').trim();
  const platform = String(options.platform || process.platform);
  if (platform !== 'linux' || !element || !/^(?:h264|hevc)_nvv4l2$/.test(codec)) {
    return { ok: false, reason: '不是可测试的 Jetson GStreamer 编码器' };
  }
  const gstreamerPath = options.gstreamerPath || 'gst-launch-1.0';
  const inspectPath = options.inspectPath || 'gst-inspect-1.0';
  const parser = codec.startsWith('hevc_') ? 'h265parse' : 'h264parse';
  const requestedConverters = Array.isArray(options.converters)
    ? options.converters
    : options.converter
      ? [options.converter]
      : JETSON_GSTREAMER_CONVERTERS;
  const converters = [...new Set(requestedConverters.map((value) => String(value || '').trim()))].filter((value) =>
    JETSON_GSTREAMER_CONVERTERS.includes(value)
  );
  try {
    const inspected = await runCapturedProcess(inspectPath, [element], {
      timeoutMs: 5000,
      maxOutputBytes: 64 * 1024
    });
    if (inspected.status !== 0 || inspected.error || inspected.timedOut) {
      const detail = compactLogLine(`${inspected.stderr || ''}\n${inspected.stdout || ''}`);
      return {
        ok: false,
        reason: inspected.timedOut
          ? 'GStreamer 编码器检查超时'
          : detail || inspected.error?.message || `未找到 GStreamer 元素 ${element}`
      };
    }
    // The runtime bridge receives FFmpeg's unframed I420 bytes through
    // rawvideoparse.  Check it explicitly because a Jetson image can retain
    // the NVIDIA codec plugin while a minimal GStreamer installation omits
    // the base raw-parser plugin.
    const rawParser = await runCapturedProcess(inspectPath, ['rawvideoparse'], {
      timeoutMs: 5000,
      maxOutputBytes: 64 * 1024
    });
    if (rawParser.status !== 0 || rawParser.error || rawParser.timedOut) {
      const detail = compactLogLine(`${rawParser.stderr || ''}\n${rawParser.stdout || ''}`);
      return {
        ok: false,
        reason: rawParser.timedOut
          ? 'GStreamer 原始视频解析器检查超时'
          : detail || rawParser.error?.message || '未找到 GStreamer 元素 rawvideoparse'
      };
    }
    let lastFailure = '';
    for (const converter of converters) {
      const converterInspection = await runCapturedProcess(inspectPath, [converter], {
        timeoutMs: 5000,
        maxOutputBytes: 64 * 1024
      });
      if (converterInspection.status !== 0 || converterInspection.error || converterInspection.timedOut) {
        const detail = compactLogLine(`${converterInspection.stderr || ''}\n${converterInspection.stdout || ''}`);
        lastFailure = detail || converterInspection.error?.message || `未找到 GStreamer 元素 ${converter}`;
        continue;
      }
      const result = await runCapturedProcess(
        gstreamerPath,
        [
          '-q',
          '-e',
          'videotestsrc',
          'num-buffers=2',
          '!',
          'video/x-raw,format=I420,width=256,height=144,framerate=1/1',
          '!',
          converter,
          '!',
          'video/x-raw(memory:NVMM),format=NV12',
          '!',
          element,
          'bitrate=1000000',
          '!',
          parser,
          '!',
          'fakesink'
        ],
        { timeoutMs: 12000, maxOutputBytes: 128 * 1024 }
      );
      if (result.status === 0 && !result.error && !result.timedOut) {
        return { ok: true, reason: '', converter };
      }
      const output = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
      lastFailure = result.timedOut
        ? `${converter} 硬件编码测试超时`
        : `${converter}: ${output || result.error?.message || `GStreamer 退出码 ${result.status}`}`;
    }
    return {
      ok: false,
      reason:
        lastFailure ||
        `未找到可用的 Jetson 图像转换器（${JETSON_GSTREAMER_CONVERTERS.join(' / ')}）`
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

async function testFfmpegCudaAvatarComposite(ffmpegPath) {
  try {
    const result = await runCapturedProcess(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-init_hw_device',
        'cuda=br2k_avatar_probe:0',
        '-filter_hw_device',
        'br2k_avatar_probe',
        '-f',
        'lavfi',
        '-i',
        // Production recordings frequently arrive at the ASS stage as NV12.
        // Exercise that conversion explicitly: testing color's default
        // YUV420P alone would miss the overlay_cuda incompatibility that this
        // probe is meant to prevent.
        'color=c=black:s=64x64:r=1:d=1,format=nv12',
        '-f',
        'lavfi',
        '-i',
        'color=c=white@0.5:s=16x16:r=1:d=1,format=rgba',
        '-filter_complex',
        '[0:v]format=yuv420p,hwupload_cuda[base];[1:v]hwupload_cuda[avatar];[base][avatar]overlay_cuda=x=8:y=8,scale_cuda=format=yuv420p[out]',
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-f',
        'null',
        '-'
      ],
      { timeoutMs: 10000, maxOutputBytes: 128 * 1024 }
    );
    if (result.status === 0 && !result.error) {
      return { ok: true, reason: '' };
    }
    const output = compactLogLine(`${result.stderr || ''}\n${result.stdout || ''}`);
    return {
      ok: false,
      reason: result.timedOut ? 'CUDA 透明图层测试超时' : output || result.error?.message || `ffmpeg 退出码 ${result.status}`
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function normalizeBurnCodec(value) {
  const codec = String(value || '').trim();
  return BURN_CODEC_VALUES.has(codec) ? codec : '';
}

function normalizeRoomImageMode(value) {
  return value === 'cover' ? 'cover' : 'keyframe';
}

function normalizeBurnOverlayMode(value) {
  return value === 'danmaku' ? 'danmaku' : 'danmaku-gift';
}

function normalizeBurnAvatarMode(value) {
  return ['off', 'limited', 'high'].includes(String(value || '').trim()) ? String(value).trim() : 'high';
}

function normalizeExportMode(value) {
  return value === 'burn' ? 'burn' : 'clean';
}

function overlayModeLabel(value) {
  return normalizeBurnOverlayMode(value) === 'danmaku' ? '仅弹幕' : '弹幕和礼物';
}

function basenameWithoutExt(url) {
  const value = String(url || '').trim();
  if (!value) {
    return '';
  }
  return value.split('/').pop()?.split('.')[0] || '';
}

function normalizeTargetQn(value) {
  const qn = Number(value || 15000);
  if (!Number.isFinite(qn) || qn <= 0) {
    return 15000;
  }
  return qn === 20000 ? 25000 : qn;
}

function createQnProbeList(value) {
  const targetQn = normalizeTargetQn(value);
  const probes = [targetQn];
  for (const qn of STREAM_QN_PROBES) {
    if (qn <= targetQn) {
      probes.push(qn);
    }
  }
  return Array.from(new Set(probes.filter((qn) => Number.isFinite(qn) && qn > 0)));
}

function getContainerFromPath(filePath) {
  return path.extname(filePath).toLowerCase() === '.mkv' ? 'mkv' : 'mp4';
}

function deriveSiblingPath(filePath, suffix, extension) {
  const parsed = path.parse(filePath);
  const ext = extension || parsed.ext.replace(/^\./, '') || 'mp4';
  const base = parsed.name.replace(/\.clean$/i, '');
  const tail = `.${suffix}.${ext}`;
  return path.join(parsed.dir, `${fitOutputBaseName(parsed.dir, base, tail)}${tail}`);
}

function deriveAvatarManifestPath(filePath) {
  return deriveSiblingPath(filePath, 'danmaku.avatars', 'json');
}

function deriveAvatarDirectory(filePath) {
  return replaceExtension(deriveAvatarManifestPath(filePath), '');
}

function deriveBurnedPath(filePath, overlayMode) {
  return deriveSiblingPath(filePath, normalizeBurnOverlayMode(overlayMode) === 'danmaku' ? 'danmaku-only' : 'danmaku');
}

function deriveClipPath(cleanPath, outputDir, mode, startTime, endTime) {
  const parsed = path.parse(cleanPath);
  const container = parsed.ext.replace(/^\./, '') || 'mp4';
  const base = parsed.name.replace(/\.clean$/i, '');
  const suffix = createClipSuffix(startTime, endTime, mode);
  const tail = `.${suffix}.${container}`;
  return path.join(outputDir, `${fitOutputBaseName(outputDir, base, tail)}${tail}`);
}

function fitOutputBaseName(directory, baseName, tail) {
  const base = String(baseName || 'recording');
  if (process.platform !== 'win32') {
    return base;
  }
  const directoryLength = path.resolve(String(directory || '.')).length;
  const budget = Math.max(20, 240 - directoryLength - 1 - String(tail || '').length);
  if (base.length <= budget) {
    return base;
  }
  const hash = crypto.createHash('sha1').update(base).digest('hex').slice(0, 8);
  return `${base.slice(0, Math.max(8, budget - hash.length - 1)).trimEnd()}-${hash}`;
}

function replaceExtension(filePath, extension) {
  const parsed = path.parse(filePath);
  return path.join(parsed.dir, `${parsed.name}${extension}`);
}

function isPathInsideDirectory(filePath, directory) {
  const relative = path.relative(path.resolve(directory), path.resolve(filePath));
  return Boolean(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function createClipSuffix(startTime, endTime, mode) {
  const start = safeTimeSlug(startTime);
  const end = Number.isFinite(Number(endTime)) ? safeTimeSlug(endTime) : 'end';
  return `clip_${start}-${end}.${normalizeClipModeName(mode)}`;
}

function normalizeClipModeName(mode) {
  if (mode === 'clean') {
    return 'clean';
  }
  return normalizeBurnOverlayMode(mode) === 'danmaku' ? 'danmaku-only' : 'danmaku';
}

function safeTimeSlug(value) {
  return formatFfmpegSeconds(value).replace('.', '_').replace(/:/g, '');
}

function parseTimeInput(value) {
  if (value === undefined || value === null || value === '') {
    return Number.NaN;
  }
  if (typeof value === 'number') {
    return value;
  }
  const text = String(value).trim();
  if (!text) {
    return Number.NaN;
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }
  if (!/^(?:\d+:){1,2}\d+(?:\.\d+)?$/.test(text)) return Number.NaN;
  const parts = text.split(':').map((part) => Number(part));
  if (parts.some((part, index) => !Number.isFinite(part) || (index > 0 && part >= 60))) {
    return Number.NaN;
  }
  while (parts.length < 3) {
    parts.unshift(0);
  }
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

function runFfmpegJob(ffmpegPath, args, onStderr, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      env: ffmpegEnvironment(options.env || process.env),
      stdio: ['ignore', 'ignore', 'pipe']
    });
    options.onChild?.(child);
    const progressStallTimeoutMs = Math.max(0, Number(options.progressStallTimeoutMs || 0));
    const progressValueFromText = progressStallTimeoutMs > 0
      ? (options.progressValueFromText || parseFfmpegProgressTime) : null;
    let stderr = '';
    let settled = false;
    let stalledError = null;
    let lastProgressValue = Number.NEGATIVE_INFINITY;
    let lastProgressAt = Date.now();
    let lastProgressRate = 0;
    let finalizingAt = 0;
    const finalizationTimeoutMs = Math.max(progressStallTimeoutMs, Number(options.finalizationTimeoutMs) || 15 * 60_000);
    const finalizationMediaDurationSec = Number(options.finalizationMediaDurationSec);
    const finalizationMediaToleranceSec = Math.max(0, Math.min(0.5, Number(options.finalizationMediaToleranceSec) || 0.25));
    let stallTimer = null;

    const beginFinalization = (reason) => {
      if (finalizingAt) return;
      finalizingAt = Date.now();
      lastProgressAt = finalizingAt;
      options.onFinalizationStart?.(reason);
    };

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (stallTimer) clearInterval(stallTimer);
      callback(value);
    };

    const triggerProgressStall = () => {
      if (settled || stalledError || !progressValueFromText || child.exitCode !== null || child.signalCode) return;
      const elapsedMs = Date.now() - (finalizingAt || lastProgressAt);
      const timeoutMs = finalizingAt ? finalizationTimeoutMs : progressStallTimeoutMs;
      if (elapsedMs < timeoutMs) return;
      stalledError = new Error(
        finalizingAt
          ? `FFmpeg 封装收尾超过 ${Math.ceil(timeoutMs / 1000)} 秒，已终止该处理进程。`
          : `FFmpeg 已连续 ${Math.ceil(timeoutMs / 1000)} 秒没有输出媒体进度，已终止该处理进程。`
      );
      stalledError.code = finalizingAt ? 'FFMPEG_FINALIZATION_TIMEOUT' : 'FFMPEG_NO_PROGRESS';
      stalledError.ffmpegNoProgress = true;
      stalledError.ffmpegStallTimeoutMs = timeoutMs;
      stalledError.ffmpegLastProgressValue = Number.isFinite(lastProgressValue) ? lastProgressValue : null;
      stalledError.ffmpegStderr = compactLogLine(stderr);
      try {
        options.onNoProgress?.(stalledError, child);
      } catch {}
      requestFfmpegStop(child, { graceful: false, timeoutMs: 1500 });
    };

    if (progressValueFromText) {
      const intervalMs = Math.max(500, Math.min(5000, Math.floor(progressStallTimeoutMs / 4) || 1000));
      // Let pending pipe reads report progress before acting on a late
      // timer tick, particularly after a busy Windows event-loop turn.
      stallTimer = setInterval(() => setImmediate(triggerProgressStall), intervalMs);
      stallTimer.unref?.();
    }

    const consumeStderr = text => {
      stderr = `${stderr}${text}`.slice(-8000);
      if (!finalizingAt && /Starting second pass:\s*moving the moov atom/i.test(stderr)) {
        beginFinalization('faststart');
      }
      let reachedMediaEnd = false;
      if (progressValueFromText) {
        try {
          const progressValue = Number(progressValueFromText(text));
          if (Number.isFinite(progressValue) && progressValue > lastProgressValue + 0.0001) {
            const now = Date.now();
            if (Number.isFinite(lastProgressValue)) {
              lastProgressRate = (progressValue - lastProgressValue) * 1000 / Math.max(1, now - lastProgressAt);
            }
            lastProgressValue = progressValue;
            lastProgressAt = now;
          }
          // Reserved MP4 indexes do not emit the faststart second-pass message.
          // Only callers with a known media endpoint may grant trailer/flush
          // time; this remains a fixed deadline and never means output success.
          // A fast copy can process tens of media seconds between reports, and
          // its last progress report precedes the blocking trailer write.
          // Allow at most two wall seconds of measured throughput, further
          // bounded by 0.5% of the known duration and 120 media seconds.
          const mediaEndWindowSec = Math.max(finalizationMediaToleranceSec,
            Math.min(120, finalizationMediaDurationSec * 0.005, lastProgressRate * 2));
          if (Number.isFinite(finalizationMediaDurationSec) && finalizationMediaDurationSec > 0 &&
              Number.isFinite(progressValue) && progressValue > 0 &&
              progressValue >= finalizationMediaDurationSec - mediaEndWindowSec) {
            reachedMediaEnd = true;
          }
        } catch {}
      }
      onStderr?.(text);
      // Deliver the last media timestamp before the caller switches its UI to
      // trailer/flush waiting, otherwise short muxes lose their only progress.
      if (reachedMediaEnd) beginFinalization('media-end');
    };
    let pendingLine = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => {
      if (!progressValueFromText) return consumeStderr(text);
      // A pipe read can contain part of a timestamp or multiple complete
      // reports. Only complete records may advance the stall watchdog.
      const combined = pendingLine + text;
      let cursor = 0;
      for (const match of combined.matchAll(/\r\n|[\r\n]/g)) {
        const end = match.index + match[0].length;
        consumeStderr(combined.slice(cursor, end));
        cursor = end;
      }
      pendingLine = combined.slice(cursor);
      if (pendingLine.length > 8192) {
        consumeStderr(pendingLine.slice(0, -8192));
        pendingLine = pendingLine.slice(-8192);
      }
    });
    child.on('error', (error) => finish(reject, stalledError || error));
    child.on('close', (code, signal) => {
      if (pendingLine) consumeStderr(pendingLine);
      if (stalledError) {
        stalledError.ffmpegExitCode = code;
        stalledError.ffmpegSignal = signal || '';
        stalledError.ffmpegStderr = compactLogLine(stderr);
        finish(reject, stalledError);
        return;
      }
      if (code === 0) {
        finish(resolve);
        return;
      }
      const error = new Error(`ffmpeg 退出码 ${code}，信号 ${signal || '-'}：${compactLogLine(stderr)}`);
      // Keep machine-readable termination details for callers.  In particular,
      // SIGKILL can be an OOM killer action rather than an FFmpeg error, and a
      // retry with another encoder would only make that pressure worse.
      error.ffmpegExitCode = code;
      error.ffmpegSignal = signal || '';
      error.ffmpegStderr = compactLogLine(stderr);
      finish(reject, error);
    });
  });
}

const ffmpegJobProgressState = new WeakMap();
const FFMPEG_PROGRESS_SAMPLE_WINDOW_MS = 90_000;
const FFMPEG_PROGRESS_SAMPLE_LIMIT = 48;
const FFMPEG_PROGRESS_MIN_SAMPLES = 3;
const FFMPEG_PROGRESS_MIN_ELAPSED_MS = 3_000;
const FFMPEG_PROGRESS_EWMA_ALPHA = 0.2;
const FFMPEG_PROGRESS_PHASES = new Set(['prepare', 'render', 'mux', 'verify']);

function progressPhaseState(progress, phase = progress?.phase || 'render') {
  let state = ffmpegJobProgressState.get(progress);
  if (!state) {
    state = {};
    ffmpegJobProgressState.set(progress, state);
  }
  if (!state[phase]) state[phase] = { samples: [], smoothedRate: null };
  return state[phase];
}

function resetFfmpegJobProgressRate(progress, phase = progress?.phase || 'render') {
  if (!progress || typeof progress !== 'object') return;
  const state = progressPhaseState(progress, phase);
  state.samples = [];
  state.smoothedRate = null;
  if (phase === 'render') {
    progress.renderFps = null;
    progress.realtimeFactor = null;
  }
  if (progress.phase === phase) {
    progress.phaseEstimatedRemainingSec = null;
    progress.estimatedRemainingSec = null;
    progress.etaState = 'estimating';
  }
}

function setFfmpegJobPhase(progress, phase, options = {}) {
  if (!progress || typeof progress !== 'object' || !FFMPEG_PROGRESS_PHASES.has(phase)) return false;
  const now = Number(options.now) || Date.now();
  const previousPhase = progress.phase;
  const samePhase = previousPhase === phase && options.force !== true;
  if (samePhase) {
    if (options.stageLabel !== undefined) progress.stageLabel = String(options.stageLabel || '');
    progress.updatedAt = now;
    return true;
  }
  if (previousPhase === 'render' && (phase === 'mux' || phase === 'verify') && Number(progress.durationSec || 0) > 0) {
    // Compatibility fields remain at the end of media forever. Mux/verify
    // progress lives exclusively in phaseCurrentTimeSec/phasePercent.
    progress.currentTimeSec = Number(progress.durationSec || 0);
    progress.percent = 100;
  }
  progress.phase = phase;
  // Remux/verification has a new media clock. Do not display its rate as
  // live rendering speed (or carry the previous render rate into that phase).
  if (phase !== 'render') {
    progress.renderFps = null;
    progress.realtimeFactor = null;
    progress.stageFps = undefined;
  }
  progress.phaseStartedAt = now;
  progress.phaseCurrentTimeSec = 0;
  progress.phasePercent = phase === 'verify' ? null : 0;
  progress.phaseEstimatedRemainingSec = null;
  progress.estimatedRemainingSec = null;
  progress.etaState = phase === 'verify' ? 'unavailable' : 'estimating';
  progress.phaseDurationSec = Number.isFinite(Number(options.phaseDurationSec))
    ? Math.max(0, Number(options.phaseDurationSec))
    : phase === 'mux'
      ? Math.max(0, Number(progress.durationSec || 0))
      : phase === 'render'
        ? Math.max(0, Number(progress.durationSec || 0))
        : 0;
  if (options.stageLabel !== undefined) progress.stageLabel = String(options.stageLabel || '');
  if (progress.stageLabel) progress.message = progress.stageLabel;
  progress.updatedAt = now;
  resetFfmpegJobProgressRate(progress, phase);
  return true;
}

function recordFfmpegJobProgressRate(progress, phase, value, now) {
  const numericValue = Math.max(0, Number(value) || 0);
  const phaseState = progressPhaseState(progress, phase);
  let samples = phaseState.samples;
  const last = samples[samples.length - 1];
  // A retry/fallback or a new child process starts its media clock over.
  if (last && numericValue + 0.05 < last.value) {
    samples = [];
    phaseState.smoothedRate = null;
  }
  if (!samples.length || numericValue > samples[samples.length - 1].value + 0.02 || now - samples[samples.length - 1].wallTime >= 1_000) {
    samples.push({ wallTime: now, value: numericValue });
  }
  const cutoff = now - FFMPEG_PROGRESS_SAMPLE_WINDOW_MS;
  phaseState.samples = samples.filter((sample) => sample.wallTime >= cutoff).slice(-FFMPEG_PROGRESS_SAMPLE_LIMIT);
  samples = phaseState.samples;
  if (samples.length < FFMPEG_PROGRESS_MIN_SAMPLES) return null;
  const first = samples[0];
  const latest = samples[samples.length - 1];
  const elapsedMs = Math.max(0, latest.wallTime - first.wallTime);
  const deltaValue = latest.value - first.value;
  if (elapsedMs < FFMPEG_PROGRESS_MIN_ELAPSED_MS || deltaValue <= 0) return null;
  const instantRate = deltaValue / (elapsedMs / 1000);
  if (!Number.isFinite(instantRate) || instantRate <= 0) return null;
  phaseState.smoothedRate = phaseState.smoothedRate === null
    ? instantRate
    : phaseState.smoothedRate * (1 - FFMPEG_PROGRESS_EWMA_ALPHA) + instantRate * FFMPEG_PROGRESS_EWMA_ALPHA;
  return phaseState.smoothedRate;
}

function updateFfmpegJobPhaseEta(progress, phase, value, now) {
  const rate = recordFfmpegJobProgressRate(progress, phase, value, now);
  if (rate === null) {
    progress.etaState = 'estimating';
    progress.phaseEstimatedRemainingSec = null;
    progress.estimatedRemainingSec = null;
    return null;
  }
  const remaining = Math.max(0, Number(progress.phaseDurationSec || 0) - Math.max(0, Number(value) || 0));
  const eta = Number.isFinite(remaining / rate) ? remaining / rate : null;
  progress.etaState = eta === null ? 'estimating' : 'ready';
  progress.phaseEstimatedRemainingSec = eta;
  progress.estimatedRemainingSec = eta;
  return rate;
}

function updateFfmpegJobPrepareProgress(progress, objectsPrepared, objectCount, now = Date.now()) {
  if (!progress || progress.status !== 'running') return false;
  if (progress.phase !== 'prepare') setFfmpegJobPhase(progress, 'prepare', { now });
  const prepared = Math.max(0, Number(objectsPrepared) || 0);
  const total = Math.max(0, Number(objectCount) || 0);
  progress.phaseCurrentTimeSec = prepared;
  progress.phasePercent = total > 0 ? clamp((prepared / total) * 100, 0, 100) : null;
  progress.phaseDurationSec = total;
  updateFfmpegJobPhaseEta(progress, 'prepare', prepared, now);
  progress.updatedAt = now;
  return true;
}

function createFfmpegJobProgress({
  kind,
  label,
  outputPath,
  durationSec,
  roomId,
  codec,
  codecKind,
  decoder,
  decoderKind,
  decoderLabel,
  sourceFps,
  encoderBackend,
  avatarCompositeBackend
}) {
  const now = Date.now();
  const duration = Number(durationSec || 0);
  const progress = {
    id: `${kind}-${now}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    status: 'running',
    label,
    outputPath,
    roomId,
    codec: codec || '',
    codecKind: codecKind || undefined,
    decoder: decoder || undefined,
    decoderKind: decoderKind || undefined,
    decoderLabel: decoderLabel || undefined,
    sourceFps: Number.isFinite(Number(sourceFps)) && Number(sourceFps) > 0 ? Number(sourceFps) : undefined,
    encoderBackend: encoderBackend || undefined,
    avatarCompositeBackend: avatarCompositeBackend || undefined,
    // Filled only after the child processes have actually been started.  Do
    // not turn capability-probe results into a claim about the active export.
    activePipeline: undefined,
    stageFps: undefined,
    fallbackReason: undefined,
    startedAt: now,
    updatedAt: now,
    phase: 'prepare',
    phaseStartedAt: now,
    phaseCurrentTimeSec: 0,
    phasePercent: 0,
    phaseEstimatedRemainingSec: null,
    // Prepare is object-count based. It must not inherit media duration
    // before nativeNvmmPreparing supplies objectCount.
    phaseDurationSec: 0,
    etaState: 'estimating',
    currentTimeSec: 0,
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    estimatedRemainingSec: null,
    renderFps: null,
    realtimeFactor: null,
    percent: Number.isFinite(duration) && duration > 0 ? 0 : null,
    message: '准备中'
  };
  resetFfmpegJobProgressRate(progress);
  return progress;
}

function setFfmpegJobStageFps(progress, stageFps) {
  if (!progress || progress.status !== 'running' || !stageFps || typeof stageFps !== 'object') return false;
  const normalized = {};
  for (const key of ['decode', 'scene', 'encode', 'total', 'pipelineFps']) {
    const value = Number(stageFps[key]);
    if (Number.isFinite(value) && value >= 0) normalized[key] = value;
  }
  if (!Object.keys(normalized).length) return false;
  progress.stageFps = normalized;
  progress.updatedAt = Date.now();
  return true;
}

function updateFfmpegJobProgress(progress, text) {
  if (!progress || progress.status !== 'running') {
    return false;
  }
  const currentTimeSec = parseFfmpegProgressTime(text);
  if (!Number.isFinite(currentTimeSec)) {
    return false;
  }
  const now = Date.now();
  const duration = Number(progress.durationSec || 0);
  const phase = progress.phase || 'render';
  const phaseDuration = Number(progress.phaseDurationSec || (phase === 'render' ? duration : 0));
  const phasePercent = phaseDuration > 0
    ? clamp((currentTimeSec / phaseDuration) * 100, 0, phase === 'render' ? 100 : 99.5)
    : null;
  const previousPercent = Number(progress.phasePercent ?? progress.percent ?? 0);
  const previousTime = Number(progress.phaseCurrentTimeSec || progress.currentTimeSec || 0);
  const percentChanged = phasePercent === null ? Math.abs(currentTimeSec - previousTime) >= 1 : Math.abs(phasePercent - previousPercent) >= 0.4;
  // Native NVMM emits PTS telemetry every 250 ms. Keep that cadence through
  // to SSE so long recordings do not appear frozen between rounded percent
  // changes, while still bounding UI/state churn.
  if (!percentChanged && now - Number(progress.updatedAt || 0) < 250) {
    return false;
  }
  const processedSec = Math.max(0, currentTimeSec);
  progress.phaseCurrentTimeSec = phase === 'render'
    ? Math.min(duration || processedSec, processedSec)
    : processedSec;
  progress.phasePercent = phasePercent;
  if (phase === 'render') {
    progress.currentTimeSec = Math.min(duration || processedSec, processedSec);
    progress.percent = duration > 0 ? clamp((progress.currentTimeSec / duration) * 100, 0, 100) : null;
    const realtimeFactor = updateFfmpegJobPhaseEta(progress, 'render', progress.currentTimeSec, now);
    progress.realtimeFactor = realtimeFactor;
    progress.renderFps = realtimeFactor && Number(progress.sourceFps || 0) > 0
      ? realtimeFactor * Number(progress.sourceFps)
      : null;
  } else if (phase === 'mux') {
    updateFfmpegJobPhaseEta(progress, 'mux', progress.phaseCurrentTimeSec, now);
    // currentTimeSec/percent remain at the render boundary while mux owns its
    // independent phase clock and percentage.
    progress.currentTimeSec = duration > 0 ? duration : progress.currentTimeSec;
    progress.percent = duration > 0 ? 100 : progress.percent;
  } else {
    progress.etaState = 'unavailable';
    progress.phaseEstimatedRemainingSec = null;
    progress.estimatedRemainingSec = null;
  }
  progress.updatedAt = now;
  const progressText =
    phase === 'mux'
      ? `封装 ${phasePercent === null ? '' : `${Math.round(phasePercent)}%`}`
      : duration > 0
        ? `${formatDurationSeconds(progress.phaseCurrentTimeSec)} / ${formatDurationSeconds(duration)}`
        : `已处理 ${formatDurationSeconds(progress.phaseCurrentTimeSec)}`;
  const stageLabel = String(progress.stageLabel || '').trim();
  progress.message = stageLabel ? `${stageLabel} · ${progressText}` : progressText;
  return true;
}

function finishFfmpegJobProgress(progress, status, message) {
  if (!progress) {
    return;
  }
  progress.status = status;
  progress.updatedAt = Date.now();
  progress.message = message;
  if (status === 'completed') {
    progress.phaseStartedAt = progress.updatedAt;
    progress.phase = 'verify';
    progress.phasePercent = 100;
    progress.phaseCurrentTimeSec = Number(progress.phaseDurationSec || 0);
    progress.etaState = 'unavailable';
    progress.phaseEstimatedRemainingSec = null;
    progress.percent = 100;
    progress.estimatedRemainingSec = 0;
    if (Number(progress.durationSec || 0) > 0) {
      progress.currentTimeSec = Number(progress.durationSec || 0);
    }
  } else {
    progress.estimatedRemainingSec = null;
  }
}

function parseFfmpegProgressTime(text) {
  const value = String(text || '');
  let match;
  let latest = Number.NaN;
  const timePattern = /time=\s*([0-9:.]+)/gi;
  while ((match = timePattern.exec(value))) {
    latest = parseFfmpegTime(match[1]);
  }
  const outTimePattern = /out_time(?:(?:_(?:ms|us))?)=([0-9:.]+)/gi;
  while ((match = outTimePattern.exec(value))) {
    const raw = match[1];
    const parsed = raw.includes(':') ? parseFfmpegTime(raw) : Number(raw) / 1_000_000;
    latest = parsed;
  }
  return latest;
}

function parseFfmpegTime(value) {
  const parts = String(value || '')
    .trim()
    .split(':')
    .map((part) => Number(part));
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) {
    return Number.NaN;
  }
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

function parseFfmpegDuration(text) {
  const match = String(text || '').match(/Duration:\s*([0-9:.]+)/i);
  if (!match) {
    return 0;
  }
  const duration = parseFfmpegTime(match[1]);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function normalizeDurationSeconds(value) {
  const duration = Number(value || 0);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function isLikelyCommonSegmentDuration(durationSec) {
  const duration = normalizeDurationSeconds(durationSec);
  if (!duration) {
    return false;
  }
  const commonDurations = [300, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 10800, 14400];
  return commonDurations.some((candidate) => Math.abs(duration - candidate) <= Math.max(2, candidate * 0.002));
}

function isLikelySegmentPlaceholderDuration(mediaDurationSec, referenceDurationSec, segmentDurationSec) {
  const mediaDuration = normalizeDurationSeconds(mediaDurationSec);
  const referenceDuration = normalizeDurationSeconds(referenceDurationSec);
  if (!mediaDuration || !referenceDuration || referenceDuration >= mediaDuration) {
    return false;
  }

  const configuredSegment = normalizeDurationSeconds(segmentDurationSec);
  const closeToConfiguredSegment =
    configuredSegment > 0 && Math.abs(mediaDuration - configuredSegment) <= Math.max(2, Math.min(10, configuredSegment * 0.01));
  const looksLikeSegmentLimit = closeToConfiguredSegment || isLikelyCommonSegmentDuration(mediaDuration);
  const meaningfulGap = mediaDuration - referenceDuration > Math.max(10, Math.min(60, mediaDuration * 0.05));
  return looksLikeSegmentLimit && meaningfulGap;
}

function resolveReliableDurationSec({
  mediaDurationSec,
  elapsedSec,
  storedDurationSec,
  danmakuDurationSec,
  segmentDurationSec
} = {}) {
  const mediaDuration = normalizeDurationSeconds(mediaDurationSec);
  const references = [elapsedSec, storedDurationSec, danmakuDurationSec].map(normalizeDurationSeconds).filter(Boolean);
  const referenceDuration = references.length ? Math.max(...references) : 0;

  if (mediaDuration && isLikelySegmentPlaceholderDuration(mediaDuration, referenceDuration, segmentDurationSec)) {
    return referenceDuration;
  }
  return mediaDuration || referenceDuration || 0;
}

function parseRecordingStartedAtFromName(filePath) {
  const name = String(filePath || '').split(/[\\/]/).at(-1);
  const matches = Array.from(name.matchAll(/_(\d{8})_(\d{6})(?=.*\.(?:clean|merged)\.(?:mp4|mkv)$)/gi));
  const match = matches.at(-1);
  if (!match) {
    return 0;
  }
  const date = match[1];
  const time = match[2];
  const startedAt = new Date(
    Number(date.slice(0, 4)),
    Number(date.slice(4, 6)) - 1,
    Number(date.slice(6, 8)),
    Number(time.slice(0, 2)),
    Number(time.slice(2, 4)),
    Number(time.slice(4, 6))
  ).getTime();
  return Number.isFinite(startedAt) ? startedAt : 0;
}

function inferRecordingIdentity(recording = {}) {
  const explicitRoomId = String(recording.roomId || '').trim();
  const parts = String(recording.cleanPath || '').split(/[\\/]/);
  const match = (parts.at(-1) || '').match(/^([1-9]\d*)_(.+)_\d{8}_\d{6}(?:\.[^.]+)*\.(?:clean|merged)\.(?:mp4|mkv)$/i);
  const roomDirectory = (parts.at(-3) || '').match(/^([1-9]\d*)-(.+)$/);
  // Only the recorder's numeric filename prefix establishes ownership. A
  // display name or an unrelated parent directory must never combine rooms.
  const inferred = match && (!roomDirectory || roomDirectory[1] === match[1]) ? match : null;
  const session = inferred && (parts.at(-2) || '').match(/^\d{8}_\d{6}-(.+)$/);
  return {
    roomId: explicitRoomId || inferred?.[1] || '',
    anchor: String(recording.anchor || inferred?.[2] || ''),
    roomTitle: String(recording.roomTitle || session?.[1] || '')
  };
}

function estimateRecordingDurationFromStats(filePath, stat) {
  const startedAt = parseRecordingStartedAtFromName(filePath);
  const endedAt = Number(stat?.mtimeMs || 0);
  const duration = (endedAt - startedAt) / 1000;
  return Number.isFinite(duration) && duration > 0 && duration < 7 * 24 * 3600 ? duration : 0;
}

async function readDanmakuDurationSec(danmakuPath) {
  const result = await danmakuAss.inspectDanmakuFile(danmakuPath);
  return result.durationSec;
}

async function probeMediaFileInfo(ffmpegPath, filePath, options = {}) {
  if (!ffmpegPath || !filePath) {
    return { durationSec: 0, videoInfo: null, audioInfo: null };
  }
  const exists = await fsp.stat(filePath).then((stat) => stat.isFile()).catch(() => false);
  if (!exists) {
    return { durationSec: 0, videoInfo: null, audioInfo: null };
  }
  const probe = await runFfmpegProbe(ffmpegPath, ['-hide_banner', '-i', filePath], {
    onChild: options.onChild,
    timeoutMs: Number(options.timeoutMs || 8000)
  });
  if (!probe.ok && /超时/.test(probe.error || '')) {
    const error = new Error(`媒体信息探测超时：${path.basename(filePath)}`);
    error.code = 'MEDIA_PROBE_TIMEOUT';
    throw error;
  }
  const videoInfo = parseFfmpegVideoInfo(probe.output);
  const audioInfo = parseFfmpegAudioInfo(probe.output);
  const exact = await probeExactStreamTiming(ffmpegPath, filePath, options).catch(() => null);
  const exactStreams = exact?.streams;
  const exactVideo = exactStreams?.find((stream) => stream.codec_type === 'video');
  const exactAudio = exactStreams?.find((stream) => stream.codec_type === 'audio');
  // Windows portable builds may have no ffprobe. An input banner rounded
  // to 29.97 is not precise enough for hundreds of independent seeks. Ask
  // the decoder for its rational clock once for the actual export source.
  let frameClock;
  if (options.readFrameClock && !exactVideo && videoInfo?.fps && !Number.isInteger(videoInfo.fps)) {
    const clock = await runFfmpegProbe(ffmpegPath, ['-hide_banner', '-nostdin', '-threads', '2',
      '-i', filePath, '-map', '0:v:0', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-'],
    { timeoutMs: 8000, maxOutputBytes: 64 * 1024, onChild: options.onChild });
    const match = clock.ok && /config in time_base:\s*(\d+\/\d+),\s*frame_rate:\s*(\d+\/\d+)/.exec(clock.output);
    // A real VFR average can differ from the nominal rate by much more
    // than the rounding of the printed banner. Keep that measured average.
    if (match && Math.abs(parseFrameRate(match[2]) - videoInfo.fps) < 0.0051) {
      frameClock = { timeBase: match[1], rFrameRate: match[2], fps: parseFrameRate(match[2]) };
    }
  }
  return {
    durationSec: Number(exact?.format?.duration) > 0 ? Number(exact.format.duration) : parseFfmpegDuration(probe.output),
    videoInfo: videoInfo
      ? {
          ...videoInfo,
          avgFrameRate: String(exactVideo?.avg_frame_rate || ''),
          rFrameRate: String(exactVideo?.r_frame_rate || videoInfo.rFrameRate || ''),
          timeBase: String(exactVideo?.time_base || ''),
          sampleAspectRatio: String(exactVideo?.sample_aspect_ratio || ''),
          colorRange: String(exactVideo?.color_range || ''),
          colorSpace: exactVideo?.color_space && exactVideo.color_space !== 'unknown' ? exactVideo.color_space : videoInfo.colorSpace,
          colorPrimaries: exactVideo?.color_primaries && exactVideo.color_primaries !== 'unknown' ? exactVideo.color_primaries : videoInfo.colorPrimaries,
          colorTransfer: exactVideo?.color_transfer && exactVideo.color_transfer !== 'unknown' ? exactVideo.color_transfer : videoInfo.colorTransfer,
          startTime: Number.isFinite(Number(exactVideo?.start_time)) ? Number(exactVideo.start_time) : undefined,
          fps: parseFrameRate(exactVideo?.avg_frame_rate) || parseFrameRate(exactVideo?.r_frame_rate) || videoInfo.fps,
          ...frameClock
        }
      : null,
    audioInfo: audioInfo
      ? {
          ...audioInfo,
          timeBase: String(exactAudio?.time_base || ''),
          startTime: Number.isFinite(Number(exactAudio?.start_time)) ? Number(exactAudio.start_time) : undefined
        }
      : null
  };
}

function parseFrameRate(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  if (text.includes('/')) {
    const [numerator, denominator] = text.split('/').map(Number);
    return Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0 ? numerator / denominator : 0;
  }
  const number = Number(text);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

async function probeExactStreamTiming(ffmpegPath, filePath, options = {}) {
  const ffmpeg = String(ffmpegPath || '');
  const directory = path.dirname(ffmpeg);
  const candidates = [
    process.env.BR2K_FFPROBE,
    path.join(directory, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
    path.join(directory, process.platform === 'win32' ? 'ffprobe-full.exe' : 'ffprobe-full')
  ].filter(Boolean);
  let ffprobe = '';
  for (const candidate of [...new Set(candidates)]) {
    if (await fsp.stat(candidate).then((stat) => stat.isFile()).catch(() => false)) {
      ffprobe = candidate;
      break;
    }
  }
  if (!ffprobe) return null;
  const result = await runCapturedProcess(
    ffprobe,
    ['-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,avg_frame_rate,r_frame_rate,time_base,start_time,sample_aspect_ratio,color_range,color_space,color_primaries,color_transfer', '-of', 'json', filePath],
    { timeoutMs: Math.max(5_000, Number(options.timeoutMs || 8_000)), maxOutputBytes: 128 * 1024, onChild: options.onChild }
  );
  if (result.status !== 0 || result.timedOut || result.error) return null;
  const parsed = JSON.parse(String(result.stdout || '{}'));
  return Array.isArray(parsed.streams) ? parsed : null;
}

async function probeMediaTimelineInfo(ffmpegPath, filePath, mediaInfo = {}, options = {}) {
  const fullScan = options.fullScan || await scanFullMedia(ffmpegPath, filePath, options, runCapturedProcess);
  const videoDurationSec = fullScan.video.dtsEnd;
  const videoPresentationDurationSec = fullScan.video.ptsEnd;
  const audioDurationSec = mediaInfo.audioInfo ? Number(fullScan.audio?.ptsEnd || 0) : 0;
  // DTS can end several frames before the last presented B-frame, especially
  // for low-fps live streams. Compare presentation endpoints directly rather
  // than guessing a fixed reordering allowance from the nominal frame rate.
  const videoReorderAllowanceSec = Math.max(0, videoPresentationDurationSec - videoDurationSec);
  const measuredAvDeltaSec = mediaInfo.audioInfo ? audioDurationSec - videoPresentationDurationSec : 0;
  const avDeltaSec = measuredAvDeltaSec;
  const containerDurationSec = Number(mediaInfo.durationSec || 0);
  const streamDurationSec = Math.max(videoDurationSec, audioDurationSec);
  return {
    containerDurationSec,
    videoDurationSec,
    videoPresentationDurationSec,
    audioDurationSec,
    avDeltaSec,
    measuredAvDeltaSec,
    videoReorderAllowanceSec,
    containerDeltaSec: containerDurationSec && streamDurationSec ? containerDurationSec - streamDurationSec : 0,
    timingSafeForCopy: !mediaInfo.audioInfo || Math.abs(avDeltaSec) <= 0.08
  };
}

function parseDebugTimestamp(line, field) {
  const match = new RegExp(`${field}_time:([-+]?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)`, 'i').exec(String(line || ''));
  const value = Number(match?.[1]);
  return Number.isFinite(value) ? value : Number.NaN;
}

async function scanMediaPacketTimeline(ffmpegPath, filePath, selector, options = {}) {
  const timeoutMs = Math.max(5_000, Number(options.timeoutMs || 120_000));
  const sampleDurationSec = Math.max(0, Number(options.packetSampleDurationSec || 0));
  return new Promise((resolve, reject) => {
    let child;
    let timer;
    let stderrTail = '';
    let residual = '';
    let settled = false;
    const result = {
      seekPts: null,
      firstPts: null,
      firstDts: null,
      lastPts: null,
      lastDts: null,
      ptsMonotonic: true,
      dtsMonotonic: true,
      ptsBackwardCount: 0,
      dtsBackwardCount: 0,
      ptsMaxBackwardSec: 0,
      dtsMaxBackwardSec: 0,
      packetCount: 0,
      decodeErrorCount: 0
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.onChild?.(null);
      if (error) {
        error.stderr = compactLogLine(stderrTail);
        reject(error);
      } else {
        resolve(result);
      }
    };
    const consumeLine = (line) => {
      const text = String(line || '');
      if (/(?:corrupt|invalid (?:data|nal)|non[- ]monoton|timestamp.*discontinuity|error while decoding)/i.test(text)) {
        result.decodeErrorCount += 1;
      }
      // -debug_ts prints each packet at several pipeline stages. Only the
      // original demuxer line is the source-order packet timeline; mixing it
      // with muxer output falsely reports ordinary B-frame reordering as DTS
      // rollback.
      if (!/\bdemuxer\s+->\s+ist_index:/i.test(text)) return;
      const pts = parseDebugTimestamp(text, 'pkt_pts');
      const dts = parseDebugTimestamp(text, 'pkt_dts');
      if (!Number.isFinite(pts) && !Number.isFinite(dts)) return;
      const clipStart = Number(options.startTimeSec);
      if (result.seekPts === null && Number.isFinite(pts)) result.seekPts = pts;
      // Input seeking may land on the preceding keyframe.  Ignore those
      // packets and keep the first packet actually inside the requested clip;
      // otherwise a long-GOP file would report the keyframe PTS as the clip's
      // first PTS and fabricate a false A/V offset.
      if (Number.isFinite(clipStart) && clipStart > 0) {
        const comparable = Number.isFinite(pts) ? pts : dts;
        if (comparable + 0.0005 < clipStart) return;
      }
      result.packetCount += 1;
      if (Number.isFinite(pts)) {
        // B-frames can arrive after the first in-range P-frame in decode
        // order. The earliest presentation time is the actual clip boundary.
        if (result.firstPts === null || (clipStart > 0 && pts < result.firstPts)) result.firstPts = pts;
        if (result.lastPts !== null && pts + 0.0005 < result.lastPts) {
          result.ptsMonotonic = false;
          result.ptsBackwardCount += 1;
          result.ptsMaxBackwardSec = Math.max(result.ptsMaxBackwardSec, result.lastPts - pts);
        }
        result.lastPts = pts;
      }
      if (Number.isFinite(dts)) {
        if (result.firstDts === null) result.firstDts = dts;
        if (result.lastDts !== null && dts + 0.0005 < result.lastDts) {
          result.dtsMonotonic = false;
          result.dtsBackwardCount += 1;
          result.dtsMaxBackwardSec = Math.max(result.dtsMaxBackwardSec, result.lastDts - dts);
        }
        result.lastDts = dts;
      }
    };
    try {
      child = spawn(
        ffmpegPath,
        [
          '-hide_banner',
          '-nostdin',
          '-loglevel',
          'verbose',
          '-debug_ts',
          ...(options.packetSampleFromEnd
            ? ['-sseof', `-${Math.max(1, sampleDurationSec || 3)}`, '-i', filePath]
            : Number.isFinite(Number(options.startTimeSec)) && Number(options.startTimeSec) > 0
              // The raw demuxer lines above already contain source PTS.
              // -copyts makes the output -t stop at an absolute timestamp,
              // often before a late clip has reached its first in-range packet.
              ? ['-ss', formatFfmpegSeconds(options.startTimeSec), '-i', filePath]
              : ['-i', filePath]),
          ...(sampleDurationSec && !options.packetSampleFromEnd ? ['-t', String(sampleDurationSec)] : []),
          '-map',
          selector,
          '-c',
          'copy',
          '-f',
          'null',
          '-'
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
      );
    } catch (error) {
      finish(error);
      return;
    }
    options.onChild?.(child);
    child.stderr.on('data', (chunk) => {
      const text = `${residual}${chunk.toString('utf8')}`;
      stderrTail = `${stderrTail}${text}`.slice(-16 * 1024);
      const lines = text.split(/\r?\n/);
      residual = lines.pop() || '';
      for (const line of lines) consumeLine(line);
    });
    child.on('error', finish);
    child.on('close', (code, signal) => {
      if (residual) consumeLine(residual);
      if (code === 0) {
        finish();
      } else {
        finish(new Error(`媒体包时间轴扫描失败：${path.basename(filePath)}（退出码 ${code}，信号 ${signal || '-'}）`));
      }
    });
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(new Error(`媒体包时间轴扫描超时：${path.basename(filePath)}`));
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * Probe the first packets that belong to the requested clean-file clip.
 * Export code must use this result instead of persisted recording metadata:
 * sidecars describe the recording as a whole and cannot prove that the
 * current clip still has an A/V boundary offset after a seek.
 */
async function probeMediaClipTimelineInfo(ffmpegPath, filePath, startTimeSec, durationSec, mediaInfo = {}, options = {}) {
  const start = Math.max(0, Number(startTimeSec) || 0);
  const duration = Math.max(0.05, Number(durationSec) || 0.05);
  const sampleDurationSec = Math.min(duration, Math.max(0.5, Number(options.packetSampleDurationSec || 2)));
  const [video, audio] = await Promise.all([
    scanMediaPacketTimeline(ffmpegPath, filePath, '0:v:0', {
      ...options,
      startTimeSec: start,
      packetSampleDurationSec: sampleDurationSec
    }),
    mediaInfo.audioInfo
      ? scanMediaPacketTimeline(ffmpegPath, filePath, '0:a:0', {
          ...options,
          startTimeSec: start,
          packetSampleDurationSec: sampleDurationSec
        })
      : Promise.resolve(null)
  ]);
  const firstVideoPts = Number.isFinite(video?.firstPts) ? video.firstPts : null;
  const firstAudioPts = Number.isFinite(audio?.firstPts) ? audio.firstPts : null;
  const avStartDeltaSec = firstVideoPts !== null && firstAudioPts !== null
    ? firstAudioPts - firstVideoPts
    : null;
  const fps = Number(mediaInfo.videoInfo?.fps || 0);
  const avBoundaryToleranceSec = Math.max(0.04, fps > 0 ? Math.min(0.12, 2 / fps) : 0.08);
  return {
    clipStartSec: start,
    clipDurationSec: duration,
    seekVideoPts: video.seekPts,
    firstVideoPts,
    firstVideoDts: Number.isFinite(video?.firstDts) ? video.firstDts : null,
    firstAudioPts,
    firstAudioDts: Number.isFinite(audio?.firstDts) ? audio.firstDts : null,
    avStartDeltaSec,
    avBoundaryToleranceSec,
    actualClipProbe: true,
    hasConfirmedStartDelta: avStartDeltaSec !== null && Math.abs(avStartDeltaSec) > avBoundaryToleranceSec,
    videoTimeBase: mediaInfo.videoInfo?.timeBase || '',
    videoAvgFrameRate: mediaInfo.videoInfo?.avgFrameRate || '',
    videoRFrameRate: mediaInfo.videoInfo?.rFrameRate || '',
    videoFps: fps,
    videoPacketCount: Number(video?.packetCount || 0),
    audioPacketCount: Number(audio?.packetCount || 0)
  };
}

async function scanMediaCopyWarnings(ffmpegPath, filePath, options = {}) {
  return (options.fullScan || await scanFullMedia(ffmpegPath, filePath, options, runCapturedProcess)).warnings;
}

async function probeMediaTimelineHealth(ffmpegPath, filePath, mediaInfo = {}, options = {}) {
  const fullScan = await scanFullMedia(ffmpegPath, filePath, options, runCapturedProcess);
  const timingInfo = await probeMediaTimelineInfo(ffmpegPath, filePath, mediaInfo, { ...options, fullScan });
  const packetSampleDurationSec = Math.max(1, Number(options.packetSampleDurationSec || 3));
  const [videoStart, videoEnd, audioStart, audioEnd, copyWarnings] = await Promise.all([
    scanMediaPacketTimeline(ffmpegPath, filePath, '0:v:0', { ...options, packetSampleDurationSec }),
    scanMediaPacketTimeline(ffmpegPath, filePath, '0:v:0', {
      ...options,
      packetSampleDurationSec,
      packetSampleFromEnd: true
    }),
    mediaInfo.audioInfo
      ? scanMediaPacketTimeline(ffmpegPath, filePath, '0:a:0', { ...options, packetSampleDurationSec })
      : Promise.resolve(null),
    mediaInfo.audioInfo
      ? scanMediaPacketTimeline(ffmpegPath, filePath, '0:a:0', {
          ...options,
          packetSampleDurationSec,
          packetSampleFromEnd: true
        })
      : Promise.resolve(null),
    scanMediaCopyWarnings(ffmpegPath, filePath, { ...options, fullScan })
  ]);
  const video = {
    ...videoStart,
    lastPts: videoEnd.lastPts ?? videoStart.lastPts,
    lastDts: videoEnd.lastDts ?? videoStart.lastDts,
    ptsMonotonic: videoStart.ptsMonotonic && videoEnd.ptsMonotonic,
    dtsMonotonic: videoStart.dtsMonotonic && videoEnd.dtsMonotonic,
    ptsBackwardCount: Number(videoStart.ptsBackwardCount || 0) + Number(videoEnd.ptsBackwardCount || 0),
    dtsBackwardCount: Number(videoStart.dtsBackwardCount || 0) + Number(videoEnd.dtsBackwardCount || 0),
    ptsMaxBackwardSec: Math.max(Number(videoStart.ptsMaxBackwardSec || 0), Number(videoEnd.ptsMaxBackwardSec || 0)),
    dtsMaxBackwardSec: Math.max(Number(videoStart.dtsMaxBackwardSec || 0), Number(videoEnd.dtsMaxBackwardSec || 0)),
    decodeErrorCount: Number(videoStart.decodeErrorCount || 0) + Number(videoEnd.decodeErrorCount || 0)
  };
  const audio = audioStart
    ? {
        ...audioStart,
        lastPts: audioEnd?.lastPts ?? audioStart.lastPts,
        lastDts: audioEnd?.lastDts ?? audioStart.lastDts,
        ptsMonotonic: audioStart.ptsMonotonic && (audioEnd?.ptsMonotonic ?? true),
        dtsMonotonic: audioStart.dtsMonotonic && (audioEnd?.dtsMonotonic ?? true),
        ptsBackwardCount: Number(audioStart.ptsBackwardCount || 0) + Number(audioEnd?.ptsBackwardCount || 0),
        dtsBackwardCount: Number(audioStart.dtsBackwardCount || 0) + Number(audioEnd?.dtsBackwardCount || 0),
        ptsMaxBackwardSec: Math.max(Number(audioStart.ptsMaxBackwardSec || 0), Number(audioEnd?.ptsMaxBackwardSec || 0)),
        dtsMaxBackwardSec: Math.max(Number(audioStart.dtsMaxBackwardSec || 0), Number(audioEnd?.dtsMaxBackwardSec || 0)),
        decodeErrorCount: Number(audioStart.decodeErrorCount || 0) + Number(audioEnd?.decodeErrorCount || 0)
      }
    : null;
  const firstVideoPts = video.firstPts;
  const lastVideoPts = video.lastPts;
  const firstAudioPts = audio?.firstPts ?? null;
  const lastAudioPts = audio?.lastPts ?? null;
  const avStartDeltaSec =
    Number.isFinite(firstAudioPts) && Number.isFinite(firstVideoPts) ? Number(firstAudioPts) - Number(firstVideoPts) : null;
  const avEndDeltaSec =
    Number.isFinite(lastAudioPts) && Number.isFinite(lastVideoPts) ? Number(lastAudioPts) - Number(lastVideoPts) : null;
  // Packet PTS origins are not a sync verdict by themselves. Live fMP4/HLS
  // segments commonly start audio at zero while the first decodable video
  // keyframe has a later PTS; forcing a re-encode from that offset alone both
  // wastes hours on Jetson and can introduce an audible discontinuity. Keep
  // it as an advisory for filter-based burns, while duration drift and packet
  // monotonicity remain the copy-concat safety criteria.
  const avBoundaryToleranceSec = Math.max(0.12, Number(timingInfo.videoReorderAllowanceSec || 0) + 0.08);
  const warnings = [];
  const advisories = [];
  if (!video.packetCount) warnings.push('没有检测到视频包');
  if (mediaInfo.audioInfo && !audio?.packetCount) warnings.push('没有检测到音频包');
  if (video.ptsMaxBackwardSec > 0.75) warnings.push(`视频 PTS 大幅回退 ${video.ptsBackwardCount} 次`);
  if (video.dtsBackwardCount) warnings.push(`视频 DTS 回退 ${video.dtsBackwardCount} 次`);
  if (video.decodeErrorCount) warnings.push(`视频损坏/解析警告 ${video.decodeErrorCount} 次`);
  if (audio?.ptsMaxBackwardSec > 0.75) warnings.push(`音频 PTS 大幅回退 ${audio.ptsBackwardCount} 次`);
  if (audio?.dtsBackwardCount) warnings.push(`音频 DTS 回退 ${audio.dtsBackwardCount} 次`);
  if (audio?.decodeErrorCount) warnings.push(`音频损坏/解析警告 ${audio.decodeErrorCount} 次`);
  if (copyWarnings.nonMonotonicCount) warnings.push(`完整流扫描发现时间戳异常 ${copyWarnings.nonMonotonicCount} 次`);
  if (copyWarnings.corruptPacketCount) warnings.push(`完整流扫描发现损坏包警告 ${copyWarnings.corruptPacketCount} 次`);
  if (Math.abs(Number(timingInfo.avDeltaSec || 0)) > 0.08) warnings.push(`A/V 时长差 ${timingInfo.avDeltaSec.toFixed(3)}s`);
  if (avStartDeltaSec !== null && Math.abs(avStartDeltaSec) > avBoundaryToleranceSec) {
    advisories.push(`A/V 起始 PTS 偏移 ${avStartDeltaSec.toFixed(3)}s`);
  }
  if (avEndDeltaSec !== null && Math.abs(avEndDeltaSec) > avBoundaryToleranceSec) {
    advisories.push(`A/V 末尾 PTS 偏移 ${avEndDeltaSec.toFixed(3)}s`);
  }
  const broken =
    !video.packetCount ||
    (mediaInfo.audioInfo && !audio?.packetCount) ||
    video.dtsBackwardCount > 0 ||
    (audio && audio.dtsBackwardCount > 0) ||
    copyWarnings.nonMonotonicCount > 0;
  const timingSafeForCopy =
    Boolean(timingInfo.timingSafeForCopy) &&
    !broken &&
    !copyWarnings.corruptPacketCount;
  return {
    ...timingInfo,
    firstVideoPts,
    firstVideoDts: video.firstDts,
    lastVideoPts,
    lastVideoDts: video.lastDts,
    firstAudioPts,
    firstAudioDts: audio?.firstDts ?? null,
    lastAudioPts,
    lastAudioDts: audio?.lastDts ?? null,
    avStartDeltaSec,
    avEndDeltaSec,
    avBoundaryToleranceSec,
    videoPtsMonotonic: video.ptsMonotonic,
    videoDtsMonotonic: video.dtsMonotonic,
    audioPtsMonotonic: audio?.ptsMonotonic ?? true,
    audioDtsMonotonic: audio?.dtsMonotonic ?? true,
    corruptPacketCount:
      Number(video.decodeErrorCount || 0) + Number(audio?.decodeErrorCount || 0) + Number(copyWarnings.corruptPacketCount || 0),
    packetAuditMode: 'leading-and-trailing-sample-plus-full-copy-scan',
    timingSafeForCopy,
    timingAdvisories: advisories,
    timelineHealth: broken ? 'broken' : warnings.length ? 'warning' : 'healthy',
    warnings
  };
}

function isHevcCodec(codec) {
  const value = String(codec || '').toLowerCase();
  return value.includes('hevc') || value.includes('h265') || value.includes('x265');
}

function formatTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(
    date.getMinutes()
  )}${pad(date.getSeconds())}`;
}

function formatDurationSeconds(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}小时${m}分${s}秒`;
  }
  if (m > 0) {
    return `${m}分${s}秒`;
  }
  return `${s}秒`;
}

function streamScore(stream, settings, options = {}) {
  const codec = String(stream.codec || '').toLowerCase();
  const hevc = codec.includes('hevc') || codec.includes('h265');
  const avc = codec.includes('avc') || codec.includes('h264');
  const protocol = String(stream.protocol || '').toLowerCase();
  const format = String(stream.format || '').toLowerCase();
  const purpose = options.purpose === 'recording' ? 'recording' : 'preview';
  const qualityScore = Number(stream.qn || 0) * 1_000_000;
  const codecScore = settings.preferHevc ? (hevc ? 10_000 : avc ? 1_000 : 0) : avc ? 10_000 : hevc ? 1_000 : 0;
  const isFlv = format.includes('flv') || protocol.includes('http_stream') || protocol.includes('http-flv');
  const isHls = format.includes('fmp4') || format.includes('ts') || protocol.includes('hls');
  const protocolScore = purpose === 'recording'
    ? isFlv
      ? 2_000
      : isHls
        ? 250
        : 500
    : isHls
      ? 500
      : isFlv
        ? 250
        : 300;
  const formatScore = purpose === 'recording'
    ? format.includes('flv')
      ? 400
      : format.includes('fmp4')
        ? 50
        : 0
    : format.includes('fmp4')
      ? 200
      : format.includes('flv')
        ? 100
        : 0;
  const healthPenalty = Math.max(0, Number(options.healthPenalty || 0));
  return qualityScore + codecScore + protocolScore + formatScore - healthPenalty;
}

function displayCodecName(codec) {
  const value = String(codec || '').toLowerCase();
  if (value.includes('hevc') || value.includes('h265')) {
    return 'H.265';
  }
  if (value.includes('avc') || value.includes('h264')) {
    return 'H.264';
  }
  return String(codec || '未知').toUpperCase();
}

function compactLogLine(text) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 240);
}

function parseFfmpegVideoInfo(text) {
  const dimensions = /,\s*([1-9]\d{0,4})x([1-9]\d{0,4})(?:[\s,\[]|$)/;
  const line = String(text || '')
    .split(/\r?\n/)
    .find((item) => /Video:/i.test(item) && dimensions.test(item));
  if (!line) {
    return null;
  }
  const sizeMatch = line.match(dimensions);
  const codecMatch = line.match(/Video:\s*([^,\r\n]+)/i);
  const profileMatch = line.match(/Video:\s*[^,(]+\s*\(([^)]+)\)/i);
  const pixelFormatMatch = line.match(/Video:\s*[^,]+,\s*([a-z0-9_]+)(?:\(([^)]*)\))?/i);
  const fpsMatch = line.match(/,\s*([0-9]+(?:\.[0-9]+)?)\s*fps/i);
  const fps = fpsMatch ? Number(fpsMatch[1]) : 0;
  const tbrMatch = line.match(/,\s*([0-9]+(?:\.[0-9]+)?)\s*tbr\b/i);
  const pixelFormat = pixelFormatMatch?.[1] || '';
  const colorParts = String(pixelFormatMatch?.[2] || '').split('/').map((part) => part.trim());
  const bitDepthMatch = pixelFormat.match(/p0?(\d{2})(?:le|be)?$/i);
  const profile = profileMatch?.[1]?.trim() || '';
  const bitDepth = bitDepthMatch ? Number(bitDepthMatch[1]) : /(?:main\s*10|10-bit)/i.test(profile) ? 10 : 8;
  return {
    codec: codecMatch ? codecMatch[1].trim() : '',
    profile,
    pixelFormat,
    bitDepth,
    colorSpace: colorParts.length >= 3 ? colorParts[0].replace(/^tv,\s*/, '') : '',
    colorPrimaries: colorParts.length >= 3 ? colorParts[1] : '',
    colorTransfer: colorParts.length >= 3 ? colorParts[2] : '',
    hdr: /(?:smpte2084|arib-std-b67|bt2020)/i.test(String(pixelFormatMatch?.[2] || '')),
    width: Number(sizeMatch[1]),
    height: Number(sizeMatch[2]),
    fps: Number.isFinite(fps) && fps > 0 ? fps : undefined,
    rFrameRate: tbrMatch ? `${tbrMatch[1]}/1` : ''
  };
}

function parseFfmpegAudioInfo(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .find((item) => /Audio:/i.test(item));
  if (!line) {
    return null;
  }
  const codecMatch = line.match(/Audio:\s*([^,\r\n]+)/i);
  const sampleRateMatch = line.match(/,\s*(\d+)\s*Hz/i);
  const channelLayoutMatch = line.match(/,\s*(mono|stereo|(?:\d+\.\d+)(?:\([^)]*\))?)(?:,|\s|$)/i);
  return {
    codec: codecMatch ? codecMatch[1].trim() : '',
    sampleRate: sampleRateMatch ? Number(sampleRateMatch[1]) : undefined,
    channelLayout: channelLayoutMatch ? channelLayoutMatch[1].trim().toLowerCase() : undefined
  };
}

function buildActualQualityWarning(settings, stream, videoInfo) {
  const targetQn = Number(settings?.targetQn || 0);
  if (targetQn < 10000 || !videoInfo) {
    return '';
  }
  const expectedMinHeight = targetQn >= 25000 ? 2000 : 1200;
  if (Number(videoInfo.height || 0) >= expectedMinHeight) {
    return '';
  }
  const acceptQn = Array.isArray(stream?.acceptQn) ? stream.acceptQn.filter(Boolean).join('/') : '';
  return `请求 ${targetQn}，接口选中 ${stream?.qn || '未知'}，实际写入 ${videoInfo.width}x${videoInfo.height}。${
    acceptQn ? `接口可选 ${acceptQn}。` : ''
  }如果直播间确认有 2K/4K，请先扫码登录或刷新 Cookie。`;
}

function clamp(value, min, max) {
  const number = Number(value);
  if (Number.isNaN(number)) {
    return min;
  }
  return Math.max(min, Math.min(max, number));
}

function roomLabel(room) {
  return `${room.anchor || room.title || '直播间'}(${room.realRoomId || room.id})`;
}

function guardName(level) {
  if (Number(level) === 1) {
    return '总督';
  }
  if (Number(level) === 2) {
    return '提督';
  }
  return '舰长';
}

function getRuntimePort(settingsPort) {
  const argv = process.argv;
  const inline = argv.find((arg) => arg.startsWith('--port='));
  const portIndex = argv.indexOf('--port');
  const port = Number(inline ? inline.slice('--port='.length) :
    portIndex >= 0 ? argv[portIndex + 1] : settingsPort || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('服务端口必须是 1 至 65535 之间的整数。');
  }
  return port;
}

function normalizeServerHost(value) {
  const host = String(value || '').trim();
  if (host === '0.0.0.0' || host === '::' || host === '127.0.0.1' || host === 'localhost') {
    return host;
  }
  return '127.0.0.1';
}

function getRuntimeHost(settingsHost) {
  const argv = process.argv;
  const inline = argv.find((arg) => arg.startsWith('--host='));
  if (inline) {
    return normalizeServerHost(inline.split('=').slice(1).join('='));
  }
  const hostIndex = argv.indexOf('--host');
  if (hostIndex >= 0 && argv[hostIndex + 1]) {
    return normalizeServerHost(argv[hostIndex + 1]);
  }
  return normalizeServerHost(settingsHost || '127.0.0.1');
}

function getAppRoot() {
  const configuredRoot = String(process.env.BILI_RECORD_APP_ROOT || '').trim();
  if (configuredRoot) {
    return path.resolve(configuredRoot);
  }
  if (path.basename(__filename) === 'server.bundle.cjs') return __dirname;
  const execDir = path.dirname(process.execPath);
  if (process.pkg || fs.existsSync(path.join(execDir, 'dist'))) {
    return execDir;
  }
  return path.resolve(__dirname, '..', '..', '..');
}

function findFfmpegPath() {
  const localBinary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(APP_ROOT, 'bin', localBinary),
    path.join(APP_ROOT, localBinary),
    path.join(process.cwd(), 'bin', localBinary),
    ffmpegStatic,
    'ffmpeg'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === 'ffmpeg') {
      return candidate;
    }
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Keep trying.
    }
  }
  return 'ffmpeg';
}

function findBundledSceneGraphFfmpegPath() {
  if (process.platform !== 'linux' || process.arch !== 'arm64') return '';
  const candidate = path.join(APP_ROOT, 'bin', 'ffmpeg-full');
  try {
    return fs.statSync(candidate).isFile() ? candidate : '';
  } catch {
    return '';
  }
}

async function preferSceneGraphCapableFfmpeg(ffmpegPath, options = {}) {
  const current = String(ffmpegPath || '').trim() || 'ffmpeg';
  const bundled = options.bundledPath ?? findBundledSceneGraphFfmpegPath();
  if (!bundled || bundled === current) return { path: current, fallbackReason: '' };
  const probe = options.probe || runFfmpegProbe;
  const inspect = async executable => {
    const [drawtext, filters, protocols] = await Promise.all([
      probe(executable, [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=0.1',
        '-vf', 'drawtext=text=Scene:fontsize=8:x=1:y=1', '-frames:v', '1', '-f', 'null', '-'
      ], { timeoutMs: 8000, maxOutputBytes: 64 * 1024 }),
      probe(executable, ['-hide_banner', '-filters'], { timeoutMs: 8000, maxOutputBytes: 512 * 1024 }),
      probe(executable, ['-hide_banner', '-protocols'], { timeoutMs: 8000, maxOutputBytes: 64 * 1024 })
    ]);
    const hasAss = filters.ok && /^\s*[.TSC]{3}\s+ass\s+V->V\s+/m.test(filters.output || '');
    const https = protocols.ok && parseFfmpegInputProtocols(protocols.output).has('https');
    const missing = [drawtext.ok ? '' : 'drawtext', hasAss ? '' : 'libass', https ? '' : 'HTTPS'].filter(Boolean).join('、');
    return { missing, protocols, error: protocols.error || filters.error || drawtext.error };
  };
  const system = await inspect(current);
  if (!system.missing) return { path: current, protocolProbe: system.protocols, fallbackReason: '' };
  // An ARM64 binary can exist and still be unusable on an older JetPack
  // userland. Never replace the working capture command based on stat alone.
  const candidate = await inspect(bundled);
  if (candidate.missing) {
    return { path: current, protocolProbe: system.protocols,
      fallbackReason: `系统 FFmpeg 缺少 ${system.missing}，内置 ARM64 FFmpeg 自检失败，继续使用系统版本。${candidate.error || '缺少 ' + candidate.missing}` };
  }
  return { path: bundled, protocolProbe: candidate.protocols,
    fallbackReason: `系统 FFmpeg 缺少 ${system.missing}，已切换到通过自检的内置 ARM64 FFmpeg。` };
}

function getAppVersion() {
  const candidates = [
    path.join(APP_ROOT, 'version.json'),
    path.join(APP_ROOT, 'package.json'),
    path.join(process.cwd(), 'package.json'),
    path.resolve(__dirname, '..', '..', '..', 'package.json')
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) {
        continue;
      }
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (data.version) {
        return String(data.version);
      }
    } catch {
      // Keep looking.
    }
  }
  return '0.0.1';
}

async function requestUrlBuffer(rawUrl, options = {}, redirectCount = 0) {
  if (redirectCount > Number(options.maxRedirects ?? 8)) {
    throw new Error('请求重定向次数过多。');
  }
  const maxAttempts = redirectCount === 0 ? clamp(Number(options.retries ?? 4), 1, 8) : 1;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      options.signal?.throwIfAborted();
      return await requestUrlBufferOnce(rawUrl, options, redirectCount);
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;
      if (attempt >= maxAttempts || !isTransientNetworkError(error)) {
        break;
      }
      options.onRetry?.({ attempt, maxAttempts, error });
      await delay(Math.min(800 * attempt, 3000));
    }
  }
  if (lastError && maxAttempts > 1 && isTransientNetworkError(lastError)) {
    throw new Error(`网络请求失败（已重试 ${maxAttempts - 1} 次）：${lastError.message}`);
  }
  throw lastError;
}

async function requestUrlBufferOnce(rawUrl, options = {}, redirectCount = 0) {
  const target = new URL(rawUrl);
  const validation = options.validateUrl ? await options.validateUrl(target, redirectCount) : null;
  options.signal?.throwIfAborted();
  const initialOrigin = options._initialOrigin || target.origin;
  let headers = typeof options.headersForUrl === 'function'
    ? options.headersForUrl(target, redirectCount)
    : { ...(options.headers || {}) };
  if (redirectCount > 0 && target.origin !== initialOrigin && typeof options.headersForUrl !== 'function') {
    for (const name of Object.keys(headers)) {
      if (/^(?:authorization|proxy-authorization|cookie|host)$/i.test(name)) delete headers[name];
    }
  }
  const requestOptions = {
    ...options,
    headers,
    lookup: validation?.lookup || options.lookup,
    _initialOrigin: initialOrigin
  };
  const proxy = options.allowProxy === false ? null : await getProxyForUrl(target);
  return proxy
    ? requestUrlViaHttpProxy(target, proxy, requestOptions, redirectCount)
    : requestUrlDirect(target, requestOptions, redirectCount);
}

function requestUrlDirect(target, options, redirectCount) {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
        signal: options.signal,
        lookup: options.lookup
      },
      (response) => collectUrlResponse(response, target, options, redirectCount, resolve, reject)
    );
    request.setTimeout(Number(options.timeoutMs || 45000), () => request.destroy(new Error('请求超时。')));
    request.on('error', reject);
    request.end(options.body);
  });
}

function isTransientNetworkError(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  return (
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'ESLOWDOWNLOAD'].includes(code) ||
    message.includes('econnreset') ||
    message.includes('socket hang up') ||
    message.includes('timeout') ||
    message.includes('请求超时') ||
    message.includes('下载速度过慢') ||
    message.includes('tls') ||
    message.includes('代理请求超时') ||
    message.includes('代理 connect 超时')
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || '操作超时。')), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

function requestFfmpegStop(child, options = {}) {
  if (!child || child.exitCode !== null || child.signalCode) {
    return;
  }
  const graceful = options.graceful !== false;
  if (graceful && child.stdin && !child.stdin.destroyed) {
    if (child.stdin.writableEnded) return;
    try {
      // An FFmpeg that exits between the state check and write reports
      // EPIPE asynchronously. Its close event still completes finalization.
      child.stdin.once?.('error', () => {});
      child.stdin.end('q\n');
    } catch {
      forceKillProcess(child);
    }
  } else {
    forceKillProcess(child);
  }
  const timer = setTimeout(() => forceKillProcess(child), Number(options.timeoutMs || 5000));
  timer.unref?.();
  child.once?.('close', () => clearTimeout(timer));
}

function forceKillProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode) {
    return;
  }
  if (process.platform === 'win32' && child.pid) {
    const fallback = setTimeout(() => killChildDirectly(child), 1200);
    fallback.unref?.();
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore'
    });
    killer.on('error', () => {
      clearTimeout(fallback);
      killChildDirectly(child);
    });
    killer.on('close', (code) => {
      clearTimeout(fallback);
      if (code !== 0) {
        killChildDirectly(child);
      }
    });
    return;
  }
  killChildDirectly(child);
}

function killChildDirectly(child) {
  if (!child || child.exitCode !== null || child.signalCode) {
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

async function getFileSize(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function isRecordingFileLikelyPlayable({ fileSize, elapsedSec, videoInfo }) {
  return Number(fileSize) >= 32 * 1024 && (Boolean(videoInfo) || Number(elapsedSec || 0) <= 20);
}

// A short static screen can be smaller than a typical container header.
// Decode a frame for small files instead of accepting/rejecting on size alone.
async function hasUsableVideoPayload(ffmpegPath, filePath, fileSize) {
  const size = fileSize ?? await getFileSize(filePath);
  return size >= 32 * 1024 || (size > 0 && await probeMediaFirstVideoPacket(ffmpegPath, filePath, { decode: true }));
}

function hasReachedSegmentLimit(session, elapsedSec) {
  const targetSec = Number(session?.segmentDurationSec || 0);
  if (!Number.isFinite(targetSec) || targetSec <= 0) {
    return false;
  }
  const toleranceSec = Math.min(5, Math.max(1, targetSec * 0.02));
  return Number(elapsedSec || 0) >= targetSec - toleranceSec;
}

function cloneRecordingState(recording) {
  return {
    ...recording,
    danmakuCommandCounts: { ...(recording.danmakuCommandCounts || {}) },
    danmakuDropCounts: { ...(recording.danmakuDropCounts || {}) },
    videoInfo: recording.videoInfo ? { ...recording.videoInfo } : recording.videoInfo,
    streamMetadata: recording.streamMetadata ? { ...recording.streamMetadata } : recording.streamMetadata,
    timelineHealth: recording.timelineHealth ? { ...recording.timelineHealth } : recording.timelineHealth
  };
}

function isCurrentRecordingSession(room, session) {
  return Boolean(
    room?.currentRecording &&
      session &&
      room.currentRecording.startedAt === session.startedAt &&
      room.currentRecording.cleanPath === session.cleanPath
  );
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024 * 1024) {
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  if (value >= 1024 * 1024) {
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
  }
  if (value >= 1024) {
    return `${Math.round(value / 1024)} KB`;
  }
  return `${Math.round(value)} B`;
}

async function discoverRecordingFiles(outputDir, options = {}) {
  const candidates = [];
  const maxDepth = Number.isFinite(Number(options.maxDepth)) ? Number(options.maxDepth) : 4;
  const limit = Math.max(1, Number(options.limit || 160));
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency || 4)));

  let directories = [outputDir];
  for (let depth = 0; depth <= maxDepth && directories.length; depth += 1) {
    const currentDirectories = directories;
    const nextDirectories = [];
    let directoryCursor = 0;
    const scanDirectory = async () => {
      while (directoryCursor < currentDirectories.length) {
        const directory = currentDirectories[directoryCursor++];
        const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(error => {
          if (depth === 0 || error.code !== 'ENOENT') options.onUnreadable?.(directory, error);
          return [];
        });
        for (const entry of entries) {
          const filePath = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            if (depth < maxDepth && !entry.name.endsWith('.danmaku.avatars') && !entry.name.startsWith('.br2k-')) {
              nextDirectories.push(filePath);
            }
            continue;
          }
          if (
            entry.isFile() &&
            /\.(?:clean|merged)\.(?:mp4|mkv)$/i.test(entry.name) &&
            !/\.tmp\.|\.finalizing\.|\.clip_/i.test(entry.name) &&
            !options.exclude?.(filePath)
          ) {
            candidates.push(filePath);
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, currentDirectories.length) }, () => scanDirectory())
    );
    directories = nextDirectories;
  }

  const statCandidates = [];
  let statCursor = 0;
  const statWorker = async () => {
    while (statCursor < candidates.length) {
      const cleanPath = candidates[statCursor++];
      const stat = await fsp.stat(cleanPath).catch(error => {
        if (error.code !== 'ENOENT') options.onUnreadable?.(cleanPath, error);
        return null;
      });
      if (stat?.isFile()) statCandidates.push({ cleanPath, stat });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => statWorker()));
  const selected = statCandidates.sort((a, b) => Number(b.stat.mtimeMs) - Number(a.stat.mtimeMs)).slice(0, limit);
  const recordings = new Array(selected.length);
  let cursor = 0;
  async function worker() {
    while (cursor < selected.length) {
      const index = cursor++;
      const { cleanPath, stat } = selected[index];
      recordings[index] = await readRecordingCandidate(cleanPath, stat, outputDir, options);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  return recordings.filter(Boolean);
}

async function readRecordingMetadata(cleanPath, stat, options = {}) {
  const metadataPath = `${cleanPath}.metadata.json`;
  try {
    const metadata = JSON.parse(await fsp.readFile(metadataPath, 'utf8'));
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('录像元数据格式无效。');
    // Legacy sidecars do not always include a size/mtime pair. If supplied,
    // both must still identify this file before we can reuse its timeline.
    if ((metadata.cleanPath && path.basename(metadata.cleanPath) !== path.basename(cleanPath)) ||
        (metadata.fileSize != null && Number(metadata.fileSize) !== stat.size) ||
        (metadata.fileMtimeMs != null && !(Math.abs(Number(metadata.fileMtimeMs) - stat.mtimeMs) < 2))) {
      throw new Error('录像文件已经变化，无法复用旧的录像元数据。');
    }
    return metadata;
  } catch (error) {
    if (options.strictMetadata && error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function readRecordingCandidate(cleanPath, stat, outputDir, options = {}) {
  const danmakuPath = deriveSiblingPath(cleanPath, 'danmaku', 'jsonl');
  const metadataPath = `${cleanPath}.metadata.json`;
  const metadata = await readRecordingMetadata(cleanPath, stat, options);
  const metadataDirectory = path.dirname(cleanPath);
  const resolveMetadataRelativePath = (filePath) => {
    const value = String(filePath || '').trim();
    if (!value) return '';
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(metadataDirectory, value);
    return isPathInsideDirectory(resolved, metadataDirectory) ? resolved : '';
  };
  const resolveMergedSourcePath = (filePath) => {
    const value = String(filePath || '').trim();
    if (!value) return '';
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(metadataDirectory, value);
    const libraryRoot = path.resolve(outputDir);
    const sourceScope = isPathInsideDirectory(metadataDirectory, libraryRoot)
      ? path.dirname(metadataDirectory) : metadataDirectory;
    return isPathInsideDirectory(resolved, libraryRoot) && isPathInsideDirectory(resolved, sourceScope)
      ? resolved : '';
  };
  const mergedFrom = Array.isArray(metadata?.mergedFrom)
    ? [...new Set(metadata.mergedFrom.map(resolveMergedSourcePath).filter(Boolean))]
    : [];
  const metadataUsable =
    Number(metadata?.schemaVersion || 0) >= 1 &&
    Number(metadata.fileSize) === Number(stat.size) &&
    Math.abs(Number(metadata.fileMtimeMs) - Number(stat.mtimeMs)) < 2;
  const danmakuInfo = metadataUsable
    ? { eventCount: Number(metadata.eventCount || 0), durationSec: Number(metadata.danmakuDurationSec || 0) }
    : await danmakuAss.inspectDanmakuFile(danmakuPath);
  const eventCount = danmakuInfo.eventCount;
  const elapsedSec = estimateRecordingDurationFromStats(cleanPath, stat);
  const danmakuDurationSec = danmakuInfo.durationSec;
  const valid = (metadataUsable && Boolean(metadata.videoInfo) && Number(metadata.durationSec) > 0 && stat.size > 0) ||
    await hasUsableVideoPayload(options.ffmpegPath, cleanPath, stat.size);
  let mediaInfo = metadataUsable
    ? { durationSec: Number(metadata.durationSec || 0), videoInfo: metadata.videoInfo || null }
    : { durationSec: 0, videoInfo: null };
  if (valid && !metadataUsable) {
    mediaInfo = options.mediaInfo || await probeMediaFileInfo(options.ffmpegPath, cleanPath, { timeoutMs: options.probeTimeoutMs }).catch(
      () => mediaInfo
    );
  }
  return {
    id: `${cleanPath}:${Math.round(stat.mtimeMs)}`,
    ...inferRecordingIdentity({ ...metadata, cleanPath }),
    startedAt: Number(metadata?.startedAt || parseRecordingStartedAtFromName(cleanPath) || stat.mtimeMs),
    cleanPath,
    danmakuPath,
    avatarManifestPath:
      resolveMetadataRelativePath(metadata?.avatarManifestPath) || deriveAvatarManifestPath(cleanPath),
    sceneCachePath:
      resolveMetadataRelativePath(metadata?.sceneCachePath) || deriveSiblingPath(cleanPath, 'scene', 'jsonl'),
    scenePath:
      resolveMetadataRelativePath(metadata?.scenePath) || deriveSiblingPath(cleanPath, 'scene', 'json'),
    sceneStatus: String(metadata?.sceneStatus || ''),
    cssPath: deriveSiblingPath(cleanPath, 'danmaku', 'css'),
    assPath: deriveSiblingPath(cleanPath, 'danmaku', 'ass'),
    burnedPath: deriveBurnedPath(cleanPath, 'danmaku-gift'),
    capturePath: '',
    containerStage: valid ? 'ready' : 'failed',
    validReason: valid ? '' : `文件过小：${formatBytes(stat.size)}`,
    durationSec: resolveReliableDurationSec({
      mediaDurationSec: mediaInfo.durationSec,
      elapsedSec,
      danmakuDurationSec,
      segmentDurationSec: options.segmentDurationSec
    }),
    danmakuDurationSec,
    fileSize: stat.size,
    valid,
    eventCount,
    sceneEventCount: Number(metadata?.sceneEventCount || 0),
    capturedDanmakuCount: Number(metadata?.capturedDanmakuCount ?? eventCount),
    rawDanmakuCount: Number(metadata?.rawDanmakuCount ?? eventCount),
    ignoredDanmakuCount: Number(metadata?.ignoredDanmakuCount || 0),
    danmakuCommandCounts: normalizeCommandCounts(metadata?.danmakuCommandCounts),
    danmakuDropCounts: normalizeCommandCounts(metadata?.danmakuDropCounts),
    videoInfo: mediaInfo.videoInfo,
    resolutionMerge: metadata?.resolutionMerge || null,
    liveSessionId: String(metadata?.liveSessionId || ''),
    mergeGroup: String(metadata?.mergeGroup || ''),
    mergeSequence: Number(metadata?.mergeSequence || 0),
    mergeOutputPath: resolveMetadataRelativePath(metadata?.mergeOutputPath),
    segmentTargetDurationSec: Number(
      metadata?.segmentTargetDurationSec ||
        metadata?.streamMetadata?.configuredSegmentDurationSec ||
        metadata?.streamMetadata?.segmentTargetDurationSec ||
        0
    ),
    mergedFrom,
    cleanupId: String(metadata?.cleanupId || ''),
    segmentReason: String(metadata?.segmentReason || 'initial'),
    streamMetadata: metadata?.streamMetadata || null,
    timelineHealth:
      metadata?.timelineDetails ||
      (typeof metadata?.timelineHealth === 'string' ? { timelineHealth: metadata.timelineHealth, warnings: [] } : metadata?.timelineHealth) ||
      null,
    timelineHealthStatus: String(metadata?.timelineHealth || ''),
    timingInfo: metadata?.timingInfo || null,
    diagnosticsPath: resolveMetadataRelativePath(metadata?.diagnosticsPath),
    recovery: metadata?.recovery || null,
    metadataPath
  };
}

async function countDanmakuLines(filePath) {
  const result = await danmakuAss.inspectDanmakuFile(filePath).catch(() => ({ eventCount: 0 }));
  return result.eventCount;
}

function requestUrlViaHttpProxy(target, proxy, options, redirectCount) {
  if (target.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          hostname: proxy.hostname,
          port: proxy.port || 80,
          path: target.toString(),
          method: options.method || 'GET',
          headers: {
            ...(options.headers || {}),
            Host: target.host,
            ...proxyAuthorizationHeader(proxy)
          }
        },
        (response) => collectUrlResponse(response, target, options, redirectCount, resolve, reject)
      );
      request.setTimeout(Number(options.timeoutMs || 45000), () => request.destroy(new Error('代理请求超时。')));
      request.on('error', reject);
      request.end(options.body);
    });
  }

  return new Promise((resolve, reject) => {
    const connect = http.request({
      hostname: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      headers: {
        Host: `${target.hostname}:${target.port || 443}`,
        ...proxyAuthorizationHeader(proxy)
      }
    });
    connect.setTimeout(Number(options.timeoutMs || 45000), () => connect.destroy(new Error('代理 CONNECT 超时。')));
    connect.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败：HTTP ${response.statusCode}`));
        return;
      }
      const secureSocket = tls.connect({ socket, servername: target.hostname });
      secureSocket.on('error', reject);
      secureSocket.once('secureConnect', () => {
        const request = https.request(
          {
            hostname: target.hostname,
            port: target.port || 443,
            path: `${target.pathname}${target.search}`,
            method: options.method || 'GET',
            headers: options.headers || {},
            createConnection: () => secureSocket,
            agent: false
          },
          (res) => collectUrlResponse(res, target, options, redirectCount, resolve, reject)
        );
        request.setTimeout(Number(options.timeoutMs || 45000), () => request.destroy(new Error('代理 HTTPS 请求超时。')));
        request.on('error', reject);
        request.end(options.body);
      });
    });
    connect.on('error', reject);
    connect.end();
  });
}

function collectUrlResponse(response, target, options, redirectCount, resolve, reject) {
  const statusCode = Number(response.statusCode || 0);
  const location = response.headers.location;
  if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
    response.resume();
    if (redirectCount >= Number(options.maxRedirects ?? 8)) {
      reject(new Error('请求重定向次数过多。'));
      return;
    }
    try {
      resolve(requestUrlBuffer(new URL(location, target).toString(), options, redirectCount + 1));
    } catch (error) { reject(error); }
    return;
  }
  // Preview media must reach the player before the upstream finishes.
  // The caller owns the stream, its byte limit and cancellation from here.
  if (options.streamResponse) {
    if (statusCode !== 200 && statusCode !== 206 && statusCode !== 416) {
      response.destroy();
      reject(new Error(`预览服务器返回 HTTP ${statusCode}`));
      return;
    }
    resolve({ stream: response, url: target, statusCode });
    return;
  }
  const chunks = [];
  const totalBytes = Number(response.headers['content-length'] || 0);
  const maxBytes = Math.max(0, Number(options.maxBytes || 0));
  if (maxBytes && totalBytes > maxBytes) {
    response.destroy();
    reject(new Error(`远端响应超过大小限制 ${maxBytes} 字节。`));
    return;
  }
  let receivedBytes = 0;
  response.on('data', (chunk) => {
    if (maxBytes && receivedBytes + chunk.length > maxBytes) {
      response.destroy(new Error(`远端响应超过大小限制 ${maxBytes} 字节。`));
      return;
    }
    chunks.push(chunk);
    receivedBytes += chunk.length;
    options.onProgress?.({ receivedBytes, totalBytes, done: false });
  });
  response.on('end', () => {
    const body = Buffer.concat(chunks);
    if (statusCode < 200 || statusCode >= 300) {
      reject(new Error(`请求失败：HTTP ${statusCode} ${body.toString('utf8').slice(0, 180)}`.trim()));
      return;
    }
    options.onProgress?.({ receivedBytes: body.length, totalBytes, done: true });
    resolve(options.includeResponseMetadata ? { body, statusCode, headers: response.headers, url: target.toString() } : body);
  });
  response.on('error', reject);
}

async function getProxyForUrl(target) {
  if (shouldBypassProxy(target.hostname)) {
    return null;
  }
  const envProxy =
    target.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  const proxySource = envProxy || (await getWindowsProxyForUrl(target)) || '';
  return normalizeProxyUrl(proxySource);
}

function shouldBypassProxy(hostname) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!noProxy.trim()) {
    return false;
  }
  const host = String(hostname || '').toLowerCase();
  return noProxy
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .some((rule) => rule === '*' || host === rule || (rule.startsWith('.') ? host.endsWith(rule) : host.endsWith(`.${rule}`)));
}

async function getWindowsProxyForUrl(target) {
  if (process.platform !== 'win32') {
    return '';
  }
  const winInetProxy = await getWinInetProxyServer();
  if (winInetProxy) {
    return selectProxyServer(winInetProxy, target.protocol);
  }
  const winHttpProxy = await getWinHttpProxyServer();
  return winHttpProxy ? selectProxyServer(winHttpProxy, target.protocol) : '';
}

async function getWinInetProxyServer() {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const enabled = await runCapturedProcess('reg.exe', ['query', key, '/v', 'ProxyEnable'], {
    timeoutMs: 2500,
    maxOutputBytes: 32 * 1024
  });
  if (enabled.status !== 0 || !/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enabled.stdout || '')) {
    return '';
  }
  const server = await runCapturedProcess('reg.exe', ['query', key, '/v', 'ProxyServer'], {
    timeoutMs: 2500,
    maxOutputBytes: 32 * 1024
  });
  if (server.status !== 0) {
    return '';
  }
  return parseRegistryValue(server.stdout, 'ProxyServer');
}

async function getWinHttpProxyServer() {
  const result = await runCapturedProcess('netsh.exe', ['winhttp', 'show', 'proxy'], {
    timeoutMs: 3000,
    maxOutputBytes: 64 * 1024
  });
  if (result.status !== 0 || /Direct access|直接访问|无代理/i.test(result.stdout || '')) {
    return '';
  }
  const line = String(result.stdout || '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => /Proxy Server|代理服务器|代理服务器\(s\)/i.test(item));
  return line?.split(':').slice(1).join(':').trim() || '';
}

function parseRegistryValue(text, name) {
  const line = String(text || '')
    .split(/\r?\n/)
    .find((item) => new RegExp(`\\b${name}\\b`, 'i').test(item));
  return line?.match(/\sREG_\w+\s+(.+)$/i)?.[1]?.trim() || '';
}

function selectProxyServer(proxyConfig, protocol) {
  const text = String(proxyConfig || '').trim();
  if (!text) {
    return '';
  }
  if (!text.includes('=')) {
    return text;
  }
  const desired = protocol === 'https:' ? 'https' : 'http';
  const map = new Map();
  for (const entry of text.split(';')) {
    const [key, ...rest] = entry.split('=');
    if (key && rest.length) {
      map.set(key.trim().toLowerCase(), rest.join('=').trim());
    }
  }
  return map.get(desired) || map.get('http') || '';
}

function normalizeProxyUrl(value) {
  const text = String(value || '').trim();
  if (!text || /^socks/i.test(text)) {
    return null;
  }
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
    if (url.protocol !== 'http:') {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function proxyAuthorizationHeader(proxy) {
  if (!proxy.username) {
    return {};
  }
  const token = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`).toString('base64');
  return { 'Proxy-Authorization': `Basic ${token}` };
}

async function readTextSource(source, options = {}) {
  const value = String(source || '').trim();
  if (!value) {
    throw new Error('更新源为空。');
  }
  if (/^https?:\/\//i.test(value)) {
    const body = await requestUrlBuffer(value, {
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': `${APP_NAME}/${APP_VERSION}`,
        ...(options.headers || {})
      },
      retries: options.retries,
      timeoutMs: options.timeoutMs,
      onRetry: options.onRetry,
      maxRedirects: 4,
      maxBytes: 2 * 1024 * 1024,
      allowProxy: false,
      validateUrl: (target) => validateRemoteUrl(target, { protocols: ['https:'] })
    });
    return body.toString('utf8');
  }
  const filePath = value.startsWith('file://') ? new URL(value) : path.resolve(APP_ROOT, value);
  return fsp.readFile(filePath, 'utf8');
}

function isDefaultUpdateSource(source, defaultSource = '') {
  const normalized = String(source || '').trim().replace(/\/+$/, '');
  const fallback = String(defaultSource || '').trim().replace(/\/+$/, '');
  return (fallback && normalized === fallback) || normalized.endsWith('/releases/latest/download/update.json');
}

function normalizeUpdateManifest(payload, options = {}) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('更新源不是有效 JSON。');
  }
  const platform = normalizeUpdatePlatform(options.platform || process.platform);
  const arch = normalizeUpdateArch(options.arch || process.arch);
  const preferredPackageType = normalizeUpdatePackageType(
    options.packageType ||
      getAppPackageType({ platform, appRoot: options.appRoot, configuredType: options.configuredType }),
    platform
  );
  if (Array.isArray(payload.assets)) {
    // GitHub Release API 的 assets 没有 kind/platform/arch 字段，必须从文件名推断；
    // 同时过滤 update.json 等非安装包资产，避免把清单当成 deb 候选。
    const files = payload.assets
      .map((asset) => {
        const name = asset.name || packageFileNameFromUrl(asset.browser_download_url || asset.url || '');
        const packageKind = inferUpdatePackageKindFromName(name);
        return {
          name,
          url: asset.browser_download_url || asset.url || '',
          sha256: String(asset.digest || '').replace(/^sha256:/i, ''),
          kind: packageKind,
          platform: packageKind ? inferUpdatePlatform(name, packageKind) : '',
          arch: packageKind ? inferUpdateArchFromName(name) : ''
        };
      })
      .filter((file) => file.url && file.kind);
    const packageAsset = selectUpdatePackageFile(files, { platform, arch, preferredPackageType });
    return {
      version: normalizeVersion(payload.version || payload.tag_name || ''),
      tagName: payload.tag_name || '',
      packageType: packageAsset?.packageType || preferredPackageType,
      packageUrl: packageAsset?.url || '',
      sha256: packageAsset?.sha256 || payload.sha256 || '',
      releaseUrl: payload.html_url || '',
      notes: payload.body || '',
      packageName: packageAsset?.name || packageFileNameFromUrl(packageAsset?.url || ''),
      packageArch: packageAsset?.arch || '',
      signed: payload.signed || null,
      signatureAlgorithm: String(payload.signatureAlgorithm || ''),
      signature: String(payload.signature || '')
    };
  }
  const files = Array.isArray(payload.files) ? payload.files : [];
  const packageFile = selectUpdatePackageFile(files, { platform, arch, preferredPackageType });
  const legacyPackageUrl = payload.installerUrl || payload.packageUrl || payload.url || payload.downloadUrl || '';
  const legacyPackageType = normalizeUpdatePackageType(payload.packageType || legacyPackageUrl, platform);
  const legacyPlatform = inferUpdatePlatform(payload.platform || legacyPackageUrl, legacyPackageType);
  const canUseLegacyPackage = !packageFile && (!legacyPlatform || legacyPlatform === platform);
  const packageUrl = packageFile?.url || (canUseLegacyPackage && platform !== 'darwin' ? legacyPackageUrl : '');
  const packageType = packageFile?.packageType || legacyPackageType;
  return {
    version: normalizeVersion(payload.version || payload.tagName || ''),
    tagName: payload.tagName || payload.tag_name || '',
    packageType,
    packageUrl,
    sha256:
      packageFile?.sha256 ||
      payload.sha256 ||
      (packageType === 'installer' ? payload.installerSha256 : packageType === 'portable' ? payload.portableSha256 : '') ||
      '',
    installerArgs: payload.installerArgs,
    releaseUrl: payload.releaseUrl || payload.htmlUrl || '',
    notes: payload.notes || payload.body || '',
    packageName: packageFile?.name || packageFileNameFromUrl(packageUrl),
    packageArch: packageFile?.arch || '',
    signed: payload.signed || null,
    signatureAlgorithm: String(payload.signatureAlgorithm || ''),
    signature: String(payload.signature || '')
  };
}

function normalizeVersion(value) {
  return String(value || '').trim().replace(/^v/i, '');
}

function normalizeUpdatePlatform(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'windows' || text === 'win32') return 'win32';
  if (text === 'linux') return 'linux';
  if (text === 'darwin' || text === 'macos' || text === 'mac') return 'darwin';
  return text;
}

function normalizeUpdateArch(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'amd64' || text === 'x86_64') return 'x64';
  if (text === 'aarch64') return 'arm64';
  if (text === 'any' || text === 'noarch') return 'all';
  return text;
}

function normalizeUpdatePackageType(value, platform = process.platform) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'macos-app' || /_macos_(?:arm64|x64)\.zip(?:$|[?#])/i.test(text)) {
    return 'macos-app';
  }
  if (text === 'deb' || /\.deb(?:$|[?#])/i.test(text)) {
    return 'deb';
  }
  if (text === 'tarball' || text === 'linux-tar' || /\.(?:tar\.gz|tgz)(?:$|[?#])/i.test(text)) {
    return 'tarball';
  }
  if (text === 'msix' || /\.msix(?:$|[?#])/i.test(text)) {
    return 'msix';
  }
  if (text === 'installer' || isInstallerFileName(text)) {
    return 'installer';
  }
  if (text === 'portable') {
    return 'portable';
  }
  if (/\.zip(?:$|[?#])/i.test(text)) {
    return 'portable';
  }
  if (normalizeUpdatePlatform(platform) === 'linux') {
    return 'deb';
  }
  return 'portable';
}

function inferUpdatePlatform(value, packageType = '') {
  const explicit = normalizeUpdatePlatform(value);
  if (explicit === 'win32' || explicit === 'linux' || explicit === 'darwin') {
    return explicit;
  }
  const text = String(value || '').toLowerCase();
  if (packageType === 'macos-app') return 'darwin';
  if (packageType === 'deb' || packageType === 'tarball' || /\.(?:deb|tar\.gz|tgz)(?:$|[?#])/i.test(text)) return 'linux';
  if (packageType === 'installer' || packageType === 'portable' || packageType === 'msix' || /\.(?:exe|msi|msix|zip)(?:$|[?#])/i.test(text)) return 'win32';
  return '';
}

function inferUpdatePackageKindFromName(value) {
  const text = String(value || '').toLowerCase();
  if (text.endsWith('.deb')) return 'deb';
  if (/.(?:tar\.gz|tgz)$/.test(text)) return 'tarball';
  if (/.(?:msix|appinstaller)$/.test(text)) return 'msix';
  if (/.(?:exe|msi)$/.test(text) && /(?:setup|install|installer)/.test(text)) return 'installer';
  if (/_macos_(?:arm64|x64)\.zip$/.test(text)) return 'macos-app';
  if (/\.zip$/.test(text)) return 'portable';
  return '';
}

function inferUpdateArchFromName(value) {
  const text = String(value || '').toLowerCase();
  if (/(?:^|[_-])(?:amd64|x86_64)(?:[._-]|$)/.test(text)) return 'x64';
  if (/(?:^|[_-])(?:arm64|aarch64)(?:[._-]|$)/.test(text)) return 'arm64';
  if (/(?:^|[_-])x64(?:[._-]|$)/.test(text)) return 'x64';
  if (/(?:^|[_-])(?:i386|i686)(?:[._-]|$)/.test(text)) return 'ia32';
  if (/.(?:exe|msi|msix|zip)$/.test(text)) return 'x64';
  return '';
}

function selectUpdatePackageFile(files, { platform, arch, preferredPackageType }) {
  const candidates = files
    .map((file) => {
      const nameOrUrl = file.name || file.url || '';
      const packageType = normalizeUpdatePackageType(file.kind || file.type || nameOrUrl, platform);
      return {
        ...file,
        packageType,
        platform: inferUpdatePlatform(file.platform || nameOrUrl, packageType),
        arch: normalizeUpdateArch(file.arch || 'all') || 'all'
      };
    })
    .filter((file) => file.url)
    .filter((file) => !file.platform || file.platform === platform)
    .filter((file) => platform !== 'darwin' || (file.platform === 'darwin' && file.packageType === 'macos-app' && file.arch === arch))
    .filter((file) => file.arch === 'all' || !arch || file.arch === arch);
  const typeOrder = platform === 'linux' ? ['deb', 'tarball'] : platform === 'win32' ? ['msix', 'installer', 'portable'] : [];
  candidates.sort((left, right) => {
    const score = (file) => {
      if (file.packageType === preferredPackageType) return 0;
      const index = typeOrder.indexOf(file.packageType);
      return index >= 0 ? index + 1 : 50;
    };
    return score(left) - score(right);
  });
  return candidates[0] || null;
}

function getAppPackageType(options = {}) {
  const platform = normalizeUpdatePlatform(options.platform || process.platform);
  const appRoot = path.resolve(String(options.appRoot || APP_ROOT));
  const configured = String(
    options.configuredType === undefined ? process.env.BILI_RECORD_PACKAGE_TYPE || '' : options.configuredType
  ).trim();
  if (configured) {
    return normalizeUpdatePackageType(configured, platform);
  }
  for (const candidate of [
    path.join(appRoot, 'install-type.json'),
    path.join(appRoot, 'version.json'),
    path.join(appRoot, 'package.json')
  ]) {
    try {
      const payload = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (payload.packageType) {
        return normalizeUpdatePackageType(payload.packageType, platform);
      }
    } catch {
      // Keep looking.
    }
  }
  if (platform === 'win32') {
    try {
      if (fs.statSync(path.join(appRoot, 'Uninstall.exe')).isFile()) {
        return 'installer';
      }
    } catch {
      // Portable builds do not include the NSIS uninstaller.
    }
  }
  return normalizeUpdatePackageType('', platform);
}

function isInstallerFileName(value) {
  const text = String(value || '').toLowerCase();
  return /\.(?:exe|msi|appinstaller)(?:$|[?#])/i.test(text) && /(setup|install|installer)/i.test(text);
}

function isInstallerUpdatePackage(manifest, packagePath) {
  return normalizeUpdatePackageType(manifest?.packageType || manifest?.packageUrl || packagePath) === 'installer';
}

function normalizeInstallerArgs(manifest) {
  if (Array.isArray(manifest?.installerArgs)) {
    return manifest.installerArgs.map(String);
  }
  if (typeof manifest?.installerArgs === 'string') {
    return splitCommandLineArgs(manifest.installerArgs);
  }
  return [];
}

function buildInstallerArgs(manifest, paths) {
  const args = normalizeInstallerArgs(manifest);
  args.push(`/STATUS=${portableInstallerArgPath(paths.statusPath)}`);
  args.push(`/LOG=${portableInstallerArgPath(paths.logPath)}`);
  args.push(`/PACKAGE=${portableInstallerArgPath(paths.packagePath)}`);
  return args;
}

function portableInstallerArgPath(filePath) {
  return path.resolve(String(filePath || '')).replace(/\\/g, '/');
}

function splitCommandLineArgs(value) {
  const args = [];
  const text = String(value || '');
  let current = '';
  let quote = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if ((char === '"' || char === "'") && !quote) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = '';
      continue;
    }
    if (/\s/.test(char) && !quote) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) {
    args.push(current);
  }
  return args;
}

function updatePackageLabel(manifest) {
  const packageType = normalizeUpdatePackageType(manifest?.packageType || manifest?.packageUrl, process.platform);
  if (packageType === 'deb') return 'Debian 安装包';
  if (packageType === 'tarball') return 'Linux 更新包';
  if (packageType === 'msix') return 'MSIX 安装包';
  if (packageType === 'macos-app') return 'macOS 更新包';
  return isInstallerUpdatePackage(manifest, manifest?.packageUrl) ? '安装器' : '更新包';
}

function updatePackageFileName(manifest) {
  const version = sanitizeFilename(manifest?.version || 'latest');
  const packageType = normalizeUpdatePackageType(manifest?.packageType || manifest?.packageUrl, process.platform);
  const signedName = String(manifest?.packageName || '');
  if (signedName && path.basename(signedName) === signedName && !/[\\/]/.test(signedName)) {
    return signedName;
  }
  if (packageType === 'deb') {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
    return `bili-record-2k_${version}_${arch}.deb`;
  }
  if (packageType === 'tarball') {
    return `bili-record-2k_${version}_linux_${process.arch}.tar.gz`;
  }
  const urlName = packageFileNameFromUrl(manifest?.packageUrl || '');
  const extension = path.extname(urlName).toLowerCase();
  if (extension) {
    return `bili-record-2k-${version}${extension}`;
  }
  return isInstallerUpdatePackage(manifest, '') ? `bili-record-2k-${version}-setup.exe` : `bili-record-2k-${version}.zip`;
}

function packageFileNameFromUrl(value) {
  try {
    return path.basename(new URL(String(value || '')).pathname);
  } catch {
    return path.basename(String(value || ''));
  }
}

function compareVersions(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (!a.prerelease.length && b.prerelease.length) return 1;
  if (a.prerelease.length && !b.prerelease.length) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) - Number(rightPart);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

function parseSemver(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(normalizeVersion(value));
  if (!match) throw new Error(`无效的 SemVer：${value}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  };
}

function createUpdateDownloadSources(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  const sources = [{ url, label: '更新源' }];
  if (options.officialSource !== true || !url.startsWith(OFFICIAL_RELEASE_DOWNLOAD_PREFIX)) {
    return sources;
  }
  sources[0].label = 'GitHub 官方源';
  sources.push({
    url: `${UPDATE_DOWNLOAD_MIRROR_PREFIX}${url}`,
    label: 'GitHub 镜像'
  });
  return sources;
}

async function downloadFile(url, targetPath, onProgress, downloadOptions = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) {
    throw new Error('更新包下载地址无效。');
  }
  const { signal, sha256 } = downloadOptions;
  const requestOptions = {
    signal,
    headers: {
      Accept: 'application/x-msdownload, application/vnd.microsoft.portable-executable, application/vnd.debian.binary-package, application/gzip, application/zip, application/octet-stream, */*',
      'User-Agent': `${APP_NAME}/${APP_VERSION}`
    },
    onProgress,
    maxRedirects: 4,
    maxBytes: 8 * 1024 * 1024 * 1024,
    lowSpeedBytesPerSecond: UPDATE_DOWNLOAD_LOW_SPEED_BYTES_PER_SECOND,
    lowSpeedWindowMs: UPDATE_DOWNLOAD_LOW_SPEED_WINDOW_MS,
    validateUrl: (target) => validateRemoteUrl(target, { protocols: ['https:'] })
  };
  const sources = createUpdateDownloadSources(url, downloadOptions);
  let lastError;
  const maxAttemptsPerSource = sources.length > 1 ? 2 : 4;
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex];
    for (let attempt = 1; attempt <= maxAttemptsPerSource; attempt += 1) {
      signal?.throwIfAborted();
      const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
      try {
        await downloadUrlToFile(source.url, tmpPath, requestOptions);
        signal?.throwIfAborted();
        if (sha256 && await fileSha256(tmpPath) !== String(sha256).toLowerCase()) {
          throw new Error('更新包 SHA256 校验失败，已放弃更新。');
        }
        await atomicReplaceFile(tmpPath, targetPath, { isCancelled: () => signal?.aborted });
        return;
      } catch (error) {
        lastError = error;
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        signal?.throwIfAborted();
        const hasNextSource = sourceIndex + 1 < sources.length;
        const switchImmediately = error?.code === 'ESLOWDOWNLOAD' && hasNextSource;
        const shouldRetry = attempt < maxAttemptsPerSource && isTransientNetworkError(error) && !switchImmediately;
        if (shouldRetry) {
          onProgress?.({
            retrying: true,
            attempt,
            maxAttempts: maxAttemptsPerSource,
            sourceLabel: source.label,
            error,
            receivedBytes: 0,
            totalBytes: 0,
            done: false
          });
          await delay(Math.min(attempt * 800, 3000));
          continue;
        }
        if (hasNextSource) {
          onProgress?.({
            retrying: true,
            switchingSource: true,
            sourceLabel: sources[sourceIndex + 1].label,
            attempt,
            maxAttempts: maxAttemptsPerSource,
            error,
            receivedBytes: 0,
            totalBytes: 0,
            done: false
          });
        }
        break;
      }
    }
  }
  throw lastError || new Error('更新包下载失败。');
}

async function downloadUrlToFile(rawUrl, temporaryPath, options, redirectCount = 0) {
  if (redirectCount > Number(options.maxRedirects || 0)) throw new Error('更新包重定向次数过多。');
  const target = new URL(rawUrl);
  const validation = await options.validateUrl(target);
  options.signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: options.headers,
        signal: options.signal,
        lookup: validation.lookup
      },
      (response) => {
        const statusCode = Number(response.statusCode || 0);
        const location = response.headers.location;
        if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
          response.resume();
          try {
            resolve(downloadUrlToFile(new URL(location, target).toString(), temporaryPath, options, redirectCount + 1));
          } catch (error) { reject(error); }
          return;
        }
        if (statusCode !== 200) {
          response.resume();
          reject(new Error(`更新包下载失败：HTTP ${statusCode}`));
          return;
        }
        const maxBytes = Number(options.maxBytes || 0);
        const totalBytes = Number(response.headers['content-length'] || 0);
        if (maxBytes && totalBytes > maxBytes) {
          response.destroy();
          reject(new Error(`更新包超过大小限制 ${maxBytes} 字节。`));
          return;
        }
        const output = fs.createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 });
        let receivedBytes = 0;
        let settled = false;
        let speedWindowStartedAt = Date.now();
        let speedWindowStartBytes = 0;
        let speedTimer = null;
        const clearSpeedTimer = () => {
          if (speedTimer) {
            clearInterval(speedTimer);
            speedTimer = null;
          }
        };
        const fail = (error) => {
          if (settled) return;
          settled = true;
          clearSpeedTimer();
          response.destroy();
          output.destroy();
          reject(error);
        };
        const lowSpeedWindowMs = Math.max(0, Number(options.lowSpeedWindowMs || 0));
        const lowSpeedBytesPerSecond = Math.max(0, Number(options.lowSpeedBytesPerSecond || 0));
        if (lowSpeedWindowMs && lowSpeedBytesPerSecond) {
          speedTimer = setInterval(() => {
            const now = Date.now();
            const elapsedMs = now - speedWindowStartedAt;
            if (elapsedMs < lowSpeedWindowMs) return;
            const bytesPerSecond = ((receivedBytes - speedWindowStartBytes) * 1000) / Math.max(1, elapsedMs);
            if (bytesPerSecond < lowSpeedBytesPerSecond) {
              const error = new Error('更新包下载速度过慢，正在尝试其他下载源。');
              error.code = 'ESLOWDOWNLOAD';
              fail(error);
              return;
            }
            speedWindowStartedAt = now;
            speedWindowStartBytes = receivedBytes;
          }, Math.min(5000, lowSpeedWindowMs));
          speedTimer.unref?.();
        }
        response.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (maxBytes && receivedBytes > maxBytes) {
            fail(new Error(`更新包超过大小限制 ${maxBytes} 字节。`));
            return;
          }
          options.onProgress?.({ receivedBytes, totalBytes, done: false });
        });
        response.on('error', fail);
        output.on('error', fail);
        output.on('close', () => {
          if (settled) return;
          if (!output.writableFinished || !receivedBytes || (totalBytes && receivedBytes !== totalBytes)) {
            fail(new Error('更新包下载不完整。'));
            return;
          }
          settled = true;
          clearSpeedTimer();
          options.onProgress?.({ receivedBytes, totalBytes, done: true });
          resolve();
        });
        response.pipe(output);
      }
    );
    request.setTimeout(45_000, () => request.destroy(new Error('更新包下载超时。')));
    request.on('error', reject);
    request.end();
  });
}

async function fileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function isStartupEnabled() {
  if (process.platform === 'linux') {
    return process.env.BILI_RECORD_SYSTEMD === '1';
  }
  if (process.platform !== 'win32') {
    return false;
  }
  const result = await runCapturedProcess('reg.exe', ['query', RUN_KEY, '/v', APP_NAME], {
    timeoutMs: 2500,
    maxOutputBytes: 32 * 1024
  });
  return result.status === 0;
}

async function setStartupEnabled(enabled) {
  const command = createStartupCommand();
  const args = enabled
    ? ['add', RUN_KEY, '/v', APP_NAME, '/t', 'REG_SZ', '/d', command, '/f']
    : ['delete', RUN_KEY, '/v', APP_NAME, '/f'];
  const result = await runCapturedProcess('reg.exe', args, {
    timeoutMs: 4000,
    maxOutputBytes: 64 * 1024
  });
  if (result.status !== 0 && enabled) {
    throw new Error((result.stderr || result.stdout || '写入开机自启失败').trim());
  }
  if (result.status !== 0 && !enabled && !/unable|找不到|不存在/i.test(result.stderr || result.stdout || '')) {
    throw new Error((result.stderr || result.stdout || '删除开机自启失败').trim());
  }
}

function createStartupCommand() {
  const execDir = path.dirname(process.execPath);
  const launcherPath = path.join(execDir, 'BiliRecord2K.exe');
  if (fs.existsSync(path.join(execDir, 'dist')) && fs.existsSync(launcherPath)) {
    return `"${launcherPath}" --prod --no-open`;
  }
  if (process.pkg || fs.existsSync(path.join(execDir, 'dist'))) {
    return `"${process.execPath}" --prod --no-open`;
  }
  return `"${process.execPath}" "${path.join(APP_ROOT, 'src', 'server', 'index.cjs')}" --prod --no-open`;
}

function showWindowsToast(title, message) {
  if (process.platform !== 'win32') {
    return;
  }
  const script = `
$ErrorActionPreference = 'Stop'
function DecodeText([string]$value) {
  [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($value))
}
$title = [System.Security.SecurityElement]::Escape((DecodeText '${base64Utf8(title)}'))
$message = [System.Security.SecurityElement]::Escape((DecodeText '${base64Utf8(message)}'))
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xmlText = "<toast><visual><binding template='ToastGeneric'><text>$title</text><text>$message</text></binding></visual></toast>"
$xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$xml.LoadXml($xmlText)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_NAME}').Show($toast)
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
}

function base64Utf8(value) {
  return Buffer.from(String(value || ''), 'utf8').toString('base64');
}

function openUrl(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    }).unref();
    return;
  }
  openPath(url);
}

function openPath(targetPath) {
  if (process.platform === 'win32') {
    spawn('explorer.exe', [targetPath], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  if (process.platform === 'darwin') {
    spawn('open', [targetPath], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' }).unref();
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.ico': 'image/x-icon',
      '.webp': 'image/webp',
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.webm': 'video/webm'
    }[ext] || 'application/octet-stream'
  );
}

module.exports = {
  ...danmakuClient,
  // Keep the longstanding ASS helper surface authoritative for legacy callers.
  // Scene ASS exposes its compiler under distinct names, so it can be exported
  // first without replacing assTime/assEscape/roundedRectPath.
  ...sceneAss,
  ...danmakuAss,
  ...danmakuDedupe,
  ...layoutEngine,
  ...sceneGraph,
  ...sceneRenderer,
  ...ffmpegHelpers,
  BURN_CODEC_CANDIDATES,
  BURN_CODEC_VALUES,
  fetchWithTimeout,
  requestBiliJsonWithCookies,
  getSetCookieHeaders,
  splitSetCookieHeader,
  mergeCookieString,
  cookieHeadersFromLoginUrl,
  sanitizeFilename,
  sanitizeHeaderValue,
  createImageProxyHeaders,
  createPreviewProxyHeaders,
  isPreviewPlaylist,
  rewriteHlsManifest,
  rewriteHlsManifestLine,
  resolveHlsResourceUrl,
  previewMimeType,
  isBilibiliHost,
  getCookieValue,
  createBiliError,
  normalizeContainer,
  normalizeContainerStage,
  normalizeCommandCounts,
  mergeCommandCounts,
  AVATAR_COMPOSITE_BACKENDS,
  findVaapiRenderDevice,
  getAvatarCompositeDeviceSpec,
  testFfmpegAvatarCompositeBackend,
  testFfmpegDesktopCudaPipeline,
  detectFfmpegAvatarCompositeBackend,
  detectDesktopCudaCapability,
  detectJetsonRuntimeIdentity,
  detectFfmpegCapabilities,
  runCapturedProcess,
  runFfmpegProbe,
  parseFfmpegInputProtocols,
  probeMediaFirstVideoPacket,
  parseFfmpegEncoderNames,
  parseFfmpegHwaccels,
  parseFfmpegFilterNames,
  detectVideoAdapters,
  detectVideoAdapterVendor,
  hasVideoAdapterVendor,
  shouldTestHardwareEncoder,
  testJetsonGstreamerDecoder,
  detectJetsonGstreamerDecoders,
  testFfmpegEncoder,
  getJetsonSelfTestSamplePath,
  testJetsonGstreamerEncoder,
  testFfmpegCudaAvatarComposite,
  normalizeBurnCodec,
  normalizeRoomImageMode,
  normalizeBurnOverlayMode,
  normalizeBurnAvatarMode,
  normalizeExportMode,
  overlayModeLabel,
  basenameWithoutExt,
  normalizeTargetQn,
  createQnProbeList,
  getContainerFromPath,
  deriveSiblingPath,
  deriveAvatarManifestPath,
  deriveAvatarDirectory,
  deriveBurnedPath,
  deriveClipPath,
  replaceExtension,
  isPathInsideDirectory,
  createClipSuffix,
  normalizeClipModeName,
  safeTimeSlug,
  parseTimeInput,
  formatFfmpegSeconds,
  runFfmpegJob,
  createFfmpegJobProgress,
  resetFfmpegJobProgressRate,
  setFfmpegJobPhase,
  updateFfmpegJobPrepareProgress,
  updateFfmpegJobProgress,
  setFfmpegJobStageFps,
  finishFfmpegJobProgress,
  parseFfmpegProgressTime,
  parseFfmpegTime,
  parseFfmpegDuration,
  resolveReliableDurationSec,
  parseRecordingStartedAtFromName,
  inferRecordingIdentity,
  estimateRecordingDurationFromStats,
  readDanmakuDurationSec,
  probeMediaFileInfo,
  probeMediaClipTimelineInfo,
  probeMediaTimelineInfo,
  probeMediaTimelineHealth,
  isHevcCodec,
  formatTimestamp,
  formatDurationSeconds,
  streamScore,
  displayCodecName,
  compactLogLine,
  parseFfmpegVideoInfo,
  parseFfmpegAudioInfo,
  buildActualQualityWarning,
  clamp,
  roomLabel,
  guardName,
  getRuntimePort,
  getRuntimeHost,
  normalizeServerHost,
  getAppRoot,
  findFfmpegPath,
  findBundledSceneGraphFfmpegPath,
  preferSceneGraphCapableFfmpeg,
  getAppVersion,
  requestUrlBuffer,
  requestUrlBufferOnce,
  requestUrlDirect,
  isTransientNetworkError,
  delay,
  withTimeout,
  requestFfmpegStop,
  forceKillProcess,
  killChildDirectly,
  getFileSize,
  isRecordingFileLikelyPlayable,
  hasUsableVideoPayload,
  hasReachedSegmentLimit,
  cloneRecordingState,
  isCurrentRecordingSession,
  formatBytes,
  discoverRecordingFiles,
  readRecordingCandidate,
  readRecordingMetadata,
  countDanmakuLines,
  requestUrlViaHttpProxy,
  collectUrlResponse,
  getProxyForUrl,
  shouldBypassProxy,
  getWindowsProxyForUrl,
  getWinInetProxyServer,
  getWinHttpProxyServer,
  parseRegistryValue,
  selectProxyServer,
  normalizeProxyUrl,
  proxyAuthorizationHeader,
  readTextSource,
  isDefaultUpdateSource,
  normalizeUpdateManifest,
  normalizeVersion,
  normalizeUpdatePlatform,
  normalizeUpdateArch,
  normalizeUpdatePackageType,
  selectUpdatePackageFile,
  getAppPackageType,
  isInstallerFileName,
  isInstallerUpdatePackage,
  normalizeInstallerArgs,
  buildInstallerArgs,
  portableInstallerArgPath,
  splitCommandLineArgs,
  updatePackageLabel,
  updatePackageFileName,
  packageFileNameFromUrl,
  compareVersions,
  createUpdateDownloadSources,
  downloadFile,
  fileSha256,
  isStartupEnabled,
  setStartupEnabled,
  createStartupCommand,
  showWindowsToast,
  base64Utf8,
  openUrl,
  openPath,
  mimeType
};
