'use strict';

const { canUseDesktopCudaSceneProduction } = require('./gpu-scene-conformance.cjs');
const { assertSceneGraph, evaluateSceneObject } = require('./scene-graph.cjs');

const LEGACY_PRESETS = new Set(['h5-card', 'bubble', 'minimal']);
const MAX_SEGMENT_SECONDS = 20;
const MAX_FILTER_LAYERS = 128;
// The desktop texture compositor uploads one surface per frame regardless
// of the number of CPU layers. Allow denser windows on this bounded path.
const MAX_DESKTOP_CUDA_FILTER_LAYERS = 160;
const AUTO_LONG_BURN_SECONDS = 300;
const SINGLE_SAMPLE_MAX_SECONDS = 300;

function selectDesktopScenePath(codec, preset, capability) {
  const admission = canUseDesktopCudaSceneProduction(capability, capability?.visualConformance,
    { environmentFingerprint: capability?.environmentFingerprint });
  const legacy = LEGACY_PRESETS.has(preset);
  const softwareRenderer = legacy ? 'libass-legacy-compatibility' : 'desktop-scene-segmented';
  const useCuda = /^(?:h264|hevc)_nvenc$/.test(codec) && admission.ok;
  return {
    target: useCuda ? 'cuda' : 'software',
    renderer: useCuda ? (legacy ? 'cuda-ass-texture-compatibility' : 'cuda-scene-texture') : softwareRenderer,
    softwareRenderer,
    legacy,
    segmented: !legacy,
    encoder: codec,
    cudaAdmission: admission
  };
}

function filterLayerCount(graph, { legacyAss = false, windowStart = -Infinity, windowEnd = Infinity } = {}) {
  return graph.objects.reduce((total, object) => {
    const start = Math.max(object.start, windowStart);
    const end = Math.min(object.end, windowEnd);
    if (object.render === false || end <= start) return total;
    // The ASS filter renders the legacy layout. Only raster emoji use an
    // additional FFmpeg overlay in the software compatibility path.
    if (legacyAss) return total + Number(object.type === 'Image');
    if (object.type === 'Text') {
      // Keyframes at or before the cut have already become the base text.
      const changes = object.props?.textKeyframes || [];
      return total + 1 + changes.reduce((count, frame) => count + Number(frame.time > start && frame.time < end), 0);
    }
    return total + (Number(object.style?.shadow?.opacity) > 0 ? 2 : 1);
  }, 0);
}

// Scene order is painter order, not time order. Advance a separate index
// while retaining long-lived cards and the original order inside each window.
function createSceneWindowReader(graph) {
  assertSceneGraph(graph);
  const { objects } = graph;
  const byStart = objects.map((_, index) => index).sort((a, b) => objects[a].start - objects[b].start);
  let cursor = 0;
  let active = [];
  let lastStart = -Infinity;
  return (start, end) => {
    if (start < lastStart) {
      cursor = 0;
      active = [];
    }
    lastStart = start;
    active = active.filter(index => objects[index].end >= start);
    while (cursor < byStart.length && objects[byStart[cursor]].start <= end) {
      const index = byStart[cursor++];
      if (objects[index].end >= start) active.push(index);
    }
    return active.filter(index => objects[index].start <= end).sort((a, b) => a - b).map(index => objects[index]);
  };
}

function planDesktopSceneSegments(graph, duration, fps = 30, options = {}) {
  const frameRate = Math.max(1, Number(fps) || 30);
  const frameCount = Math.round(duration * frameRate);
  const maxFrames = Math.max(1, Math.floor((options.maxSeconds || MAX_SEGMENT_SECONDS) * frameRate));
  const limit = options.maxLayers || MAX_FILTER_LAYERS;
  const segments = [];
  const readWindow = createSceneWindowReader(graph);
  let firstFrame = 0;
  while (firstFrame < frameCount) {
    let lastFrame = Math.min(frameCount, firstFrame + maxFrames);
    const windowStart = firstFrame / frameRate;
    const objects = readWindow(windowStart, lastFrame / frameRate);
    while (true) {
      if (filterLayerCount({ objects }, { ...options, windowStart, windowEnd: lastFrame / frameRate }) <= limit) break;
      if (lastFrame - firstFrame <= 1) {
        const error = new Error(`Scene 单帧滤镜对象超过资源上限 ${limit}，已停止；请降低弹幕密度。`);
        error.code = 'BR2K_SCENE_RESOURCE_LIMIT';
        throw error;
      }
      lastFrame = firstFrame + Math.max(1, Math.floor((lastFrame - firstFrame) / 2));
    }
    segments.push({ start: firstFrame / frameRate, end: lastFrame / frameRate, duration: (lastFrame - firstFrame) / frameRate, frames: lastFrame - firstFrame });
    firstFrame = lastFrame;
  }
  return segments;
}

function sampleSceneObject(graph, object, duration) {
    if (object.render === false || !['Text', 'Image'].includes(object.type) ||
      !(object.type === 'Image' ? object.props?.assetId : String(object.props?.text || '').trim())) return null;
    if (duration > 1 && object.end - object.start < 0.5) return null;
    const time = Math.min(duration - 0.05, object.start + Math.min(2, (object.end - object.start) / 2));
    const state = evaluateSceneObject(object, time);
    if (!state.visible || state.opacity < 0.5 || state.x >= graph.canvas.width || state.y >= graph.canvas.height ||
      state.x + object.frame.width <= 0 || state.y + object.frame.height <= 0) return null;
    const sampleDuration = Math.min(10, duration);
    const start = Math.max(0, Math.min(time - 2, duration - sampleDuration));
    return { start, duration: sampleDuration, time: time - start, outputTime: time, objectId: object.id };
}

function selectSceneSample(graph, duration) {
  for (const object of graph.objects) {
    const sample = sampleSceneObject(graph, object, duration);
    if (sample) return sample;
  }
  const error = new Error('剪辑范围内没有有效可见弹幕文字，已停止烧录；请检查弹幕时间轴、JSONL 与 Scene 缓存。');
  error.code = 'BR2K_SCENE_NO_VISIBLE_TEXT';
  throw error;
}

const SCENE_REFERENCE_RETRY_RADIUS_SEC = 30;

function selectSceneReferenceRetrySamples(graph, duration, failedSample, keyframes = []) {
  const candidates = new Map();
  const failedKeyframe = keyframes.findLast(keyframe => keyframe <= failedSample.start + 0.002) ??
    (keyframes[0] <= failedSample.start + 0.1 ? keyframes[0] : undefined);
  for (const object of graph.objects) {
    const sample = sampleSceneObject(graph, object, duration);
    if (!sample || Math.abs(sample.outputTime - failedSample.outputTime) > SCENE_REFERENCE_RETRY_RADIUS_SEC) continue;
    const keyframe = keyframes.findLast(time => time <= sample.outputTime - 1 &&
      time >= sample.outputTime - SCENE_REFERENCE_RETRY_RADIUS_SEC);
    if (keyframe !== undefined && keyframe === failedKeyframe) continue;
    const start = keyframe === undefined ? Math.max(0, sample.outputTime - 2) : Math.max(0, keyframe);
    if (Math.abs(start - failedSample.start) < (keyframe === undefined ? 4.5 : 0.001)) continue;
    const retry = { ...sample, start, duration: Math.min(Math.max(10, sample.outputTime - start + 1), duration - start),
      time: sample.outputTime - start };
    const distance = Math.abs(retry.outputTime - failedSample.outputTime);
    // Try distinct GOPs first when the source supplies keyframe timestamps.
    const key = keyframe ?? Math.floor(start / 4.5);
    if (!candidates.has(key) || distance < candidates.get(key).distance) candidates.set(key, { retry, distance });
  }
  return [...candidates.values()].sort((a, b) => a.distance - b.distance).slice(0, 3).map(value => value.retry);
}

function classifyDecodeFailure(error) {
  const detail = `${error?.ffmpegStderr || ''}\n${error?.message || ''}`;
  if (/CUDA_ERROR_OUT_OF_MEMORY|out of memory|cannot allocate memory|bad_alloc|resource temporarily unavailable/i.test(detail)) {
    return /CUDA_ERROR_OUT_OF_MEMORY|CUDA.*out of memory/i.test(detail) ? 'gpu-memory' : 'filter-resources';
  }
  if (/(?:no device available for decoder|device setup failed|failed setup for format|cannot load nvcuda|cuvid[^\n]*(?:unsupported|not supported|failed|error)|(?:nvdec|hwaccel|hardware decoding)[^\n]*(?:unsupported|not supported|failed|error)|unsupported.*(?:surface|pixel format))/i.test(detail)) return 'decode-compatibility';
  return 'other';
}

function selectDistributedSceneSamples(graph, duration) {
  if (duration <= SINGLE_SAMPLE_MAX_SECONDS) return [selectSceneSample(graph, duration)];
  const targets = [0, duration * .25, duration * .5, duration * .75, duration];
  const best = targets.map(() => null);
  for (const object of graph.objects) {
    const sample = sampleSceneObject(graph, object, duration);
    if (!sample) continue;
    for (let index = 0; index < targets.length; index++) {
      const distance = Math.abs(sample.outputTime - targets[index]);
      if (!best[index] || distance < best[index].distance) best[index] = { sample, distance };
    }
  }
  if (!best[0]) return [selectSceneSample(graph, duration)];
  const selected = new Map();
  for (const value of best) selected.set(value.sample.outputTime, value.sample);
  return [...selected.values()].sort((a, b) => a.outputTime - b.outputTime);
}

module.exports = { LEGACY_PRESETS, MAX_FILTER_LAYERS, MAX_DESKTOP_CUDA_FILTER_LAYERS, MAX_SEGMENT_SECONDS, AUTO_LONG_BURN_SECONDS,
  SINGLE_SAMPLE_MAX_SECONDS, selectDesktopScenePath, filterLayerCount, createSceneWindowReader, planDesktopSceneSegments,
  selectSceneSample, selectDistributedSceneSamples,
  selectSceneReferenceRetrySamples, SCENE_REFERENCE_RETRY_RADIUS_SEC, classifyDecodeFailure };
