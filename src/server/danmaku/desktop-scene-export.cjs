'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { clipSceneGraph } = require('./scene-graph.cjs');
const { DESKTOP_CUDA_FILTER_THREADS, writeSceneFilterScript } = require('./scene-renderer.cjs');
const { planDesktopSceneSegments, createSceneWindowReader, selectSceneSample, selectDistributedSceneSamples, filterLayerCount,
  MAX_FILTER_LAYERS, MAX_DESKTOP_CUDA_FILTER_LAYERS, SINGLE_SAMPLE_MAX_SECONDS } = require('./desktop-scene-policy.cjs');
const { verifySceneOutputFrame } = require('./scene-output-verifier.cjs');
const { createBurnArgs, createBurnAudioMuxArgs, formatFrameSeek, writeConcatFile } = require('../recording/ffmpeg.cjs');
const { assertDiskSpace } = require('../recording/media-safety.cjs');
const { parseFfmpegProgressTime, probeMediaFileInfo, probeMediaTimelineHealth, probeMediaClipTimelineInfo } = require('../shared/helpers.cjs');

async function desktopSceneLeadingPadding(ffmpegPath, cleanPath, start, duration, fps, info) {
  const clock = await probeMediaClipTimelineInfo(ffmpegPath, cleanPath, start, duration, info, { packetSampleDurationSec: 2 });
  const lead = Math.max(0, Number(clock.firstVideoPts) - start);
  return lead > 2 / fps ? Math.min(duration, lead) : 0;
}

async function writeVerificationFilters({ directory, prefix, graph, options, legacyAssPath, referenceScript }) {
  const cleanAssPath = legacyAssPath ? path.join(directory, `${prefix}-clean.ass`) : '';
  if (cleanAssPath) {
    const ass = await fs.readFile(legacyAssPath, 'utf8');
    // Shape is the fourth ASS event field (after Layer, Start and End).
    const shapes = ass.split(/\r?\n/).filter(line =>
      !line.startsWith('Dialogue:') || /^Dialogue:\s*[^,]*,[^,]*,[^,]*,Shape,/.test(line));
    await fs.writeFile(cleanAssPath, shapes.join('\n'), 'utf8');
  }

  const clean = await writeSceneFilterScript(path.join(directory, `${prefix}-clean.filter`),
    { ...graph, objects: graph.objects.filter(object => !['Text', 'Image'].includes(object.type)) },
    { ...options, legacyAssPath: cleanAssPath });
  const reference = referenceScript || (await writeSceneFilterScript(path.join(directory, `${prefix}-reference.filter`),
    graph, { ...options, legacyAssPath })).filterScriptPath;
  return { referenceScript: reference, cleanScript: clean.filterScriptPath };
}

async function verifyDesktopSceneSamples({ graph, events, segments, startTime, duration, fps, cleanPath, media, outputPath,
  ffmpegPath, directory, legacy, writeLegacyAss, sceneOptions, runJob, onChild, onStage, checkCancelled }) {
  const results = [];
  for (const [index, sample] of selectDistributedSceneSamples(graph, duration).entries()) {
    checkCancelled?.();
    const frame = Math.min(Math.round(sample.outputTime * fps), Math.round(duration * fps) - 1);
    const outputTime = frame / fps;
    const segment = segments.find(window => outputTime >= window.start && outputTime < window.end);
    if (!segment) throw new Error('无法找到成片弹幕样本对应的渲染分段。');
    const sourceStart = startTime + segment.start;
    // Use the same input seek precision and frame grid as the encoded chunk.
    const time = (frame - Math.round(segment.start * fps)) / fps;
    const prefix = index === 0 ? 'final' : `final-text-${index}`;
    onStage?.(`正在检查成片弹幕（${outputTime.toFixed(1)}秒）`);
    const chunk = clipSceneGraph(graph, segment.start, segment.end, { shiftTime: true });
    const leadingVideoPaddingSec = await desktopSceneLeadingPadding(ffmpegPath, cleanPath, sourceStart, segment.duration, fps, media);
    const legacyAssPath = legacy ? await writeLegacyAss(path.join(directory, `${prefix}.ass`), events,
      { ...sceneOptions, startTime: sourceStart, endTime: sourceStart + segment.duration, shiftTime: true }) : '';
    const options = { duration: segment.duration, fps, target: 'software', normalizeFrameClock: true,
      verificationTime: time, leadingVideoPaddingSec };
    const filters = await writeVerificationFilters({ directory, prefix, graph: chunk, options, legacyAssPath });
    const pixels = await verifySceneOutputFrame({ runJob, sourcePath: cleanPath, outputPath, ...filters,
      sourceStart: formatFrameSeek(sourceStart, cleanPath, fps), time, outputTime,
      graph: chunk, directory, prefix, onChild, ffmpegPath, textMask: true });
    results.push({ outputTime, pixels });
  }
  return results;
}

async function runDesktopSceneExport(options) {
  const { graph, events, cleanPath, outputPath, startTime = 0, duration, fps, codec, crf, container, directory,
    decoder, includeAudio, copyAudio, writeLegacyAss, runFallback, onStderr, onChild, onFallback,
    onStage, onPhase, onProgress, onDiagnostics, onRenderer, isCancelled, ffmpegPath, sceneOptions } = options;
  // Raster emoji add finite image streams even to the legacy ASS path.
  // Keep long desktop exports within the same object/time resource budget.
  const softwareSegmented = options.policy.segmented || graph.objects.some(o => o.type === 'Image');
  const policy = { ...options.policy, segmented: softwareSegmented || options.policy.target === 'cuda' };
  const legacy = policy.legacy ?? policy.renderer === 'libass-legacy-compatibility';
  const layerBudget = () => ({
    maxLayers: policy.target === 'cuda' ? MAX_DESKTOP_CUDA_FILTER_LAYERS : MAX_FILTER_LAYERS,
    legacyAss: legacy && policy.target === 'software'
  });
  const checkCancelled = () => {
    if (!isCancelled?.()) return;
    const error = new Error('Scene 烧录已取消。');
    error.code = 'BR2K_MEDIA_CANCELLED';
    throw error;
  };
  const runJob = async (...args) => {
    checkCancelled();
    await options.runJob(...args);
    checkCancelled();
  };
  let sourceMedia;
  const createLayer = async (selectedGraph, name, sourceStart, span) => {
    checkCancelled();
    const legacyAssPath = legacy ? await writeLegacyAss(path.join(directory, `${name}.ass`), events,
      { ...sceneOptions, startTime: sourceStart, endTime: sourceStart + span, shiftTime: true }) : '';
    let leadingVideoPaddingSec = 0;
    if (policy.segmented) {
      sourceMedia ??= await probeMediaFileInfo(ffmpegPath, cleanPath);
      // Resetting the first decoded video PTS would read past this chunk's
      // source boundary and overlap the following chunk. Retain the measured
      // missing-video interval on the output clock, without shifting audio.
      leadingVideoPaddingSec = await desktopSceneLeadingPadding(ffmpegPath, cleanPath, sourceStart, span, fps, sourceMedia);
    }
    return { duration: span, fps, target: policy.target, legacyAssPath, leadingVideoPaddingSec,
      desktopCudaTexture: policy.target === 'cuda', normalizeFrameClock: policy.segmented,
      directText: policy.segmented && policy.target === 'software' };
  };
  let activeDecoder = decoder;
  let completedMediaSeconds = 0;
  let formalSegmentStart = 0;
  let formalStarted = false;
  const publishProgress = (seconds) => {
    completedMediaSeconds = Math.max(completedMediaSeconds, Math.min(duration, seconds));
    onProgress?.(completedMediaSeconds);
  };
  const fontWarnings = new Set();
  const softwareDecodeWindows = [];
  const encode = async (selectedGraph, sourceStart, span, name, target, audio, frames) => {
    const budget = layerBudget();
    if (policy.segmented && filterLayerCount(selectedGraph, budget) > budget.maxLayers) {
      const error = new Error(`Scene 样本滤镜对象超过资源上限 ${budget.maxLayers}；请选择较低密度的样本或减少弹幕密度。`);
      error.code = 'BR2K_SCENE_RESOURCE_LIMIT';
      throw error;
    }
    const layerOptions = await createLayer(selectedGraph, name, sourceStart, span);
    const sceneCuda = layerOptions.desktopCudaTexture;
    const writeLayer = async (selectedDecoder) => {
      const cudaInput = sceneCuda && (selectedDecoder?.value || selectedDecoder) === 'cuda' &&
        layerOptions.leadingVideoPaddingSec <= 0.0005;
      const generated = await writeSceneFilterScript(path.join(directory, `${name}.filter`), selectedGraph,
        { ...layerOptions, cudaInput });
      return { ...generated, ...layerOptions, cudaInput };
    };
    let layer = await writeLayer(activeDecoder);
    checkCancelled();
    if (name !== 'preflight') {
      formalSegmentStart = sourceStart - startTime;
      formalStarted = true;
    }
    const preferredDecoder = activeDecoder;
    let ffmpegTail = '';
    const runChunk = (selectedDecoder) => runFallback({
      decoder: selectedDecoder,
      createArgs: (chosen) => {
        checkCancelled();
        const args = createBurnArgs({ cleanPath, burnedPath: target, codec, crf,
          container: audio ? container : 'mkv', startTime: sourceStart, duration: span, fps, inputSeek: true,
          avatarOverlay: layer, decoder: chosen, sourceCodec: decoder?.codec, sceneCuda, sceneCudaDecode: layer.cudaInput,
          includeAudio: audio && includeAudio, copyAudio });
        args.splice(args.length - 1, 0, '-filter_complex_threads', String(sceneCuda ? DESKTOP_CUDA_FILTER_THREADS : 1));
        if (frames) args.splice(args.length - 1, 0, '-r', String(fps), '-frames:v', String(frames));
        return args;
      },
      onStderr: (text) => {
        ffmpegTail = (ffmpegTail + text).slice(-8192);
        for (const line of String(text).split(/[\r\n]/)) {
          if (!/Fontconfig error|failed to find any fallback with glyph|Glyph.*not found/i.test(line)) continue;
          const warning = line.replace(/\[[^\]]+@[^\]]+\]/g, '').trim().slice(0, 400);
          if (!fontWarnings.has(warning) && fontWarnings.size < 50) { fontWarnings.add(warning); onStderr?.(line); }
        }
        const seconds = parseFfmpegProgressTime(text);
        if (name !== 'preflight') {
          if (Number.isFinite(seconds)) publishProgress(sourceStart - startTime + seconds);
          // Progress clocks are aggregated here, outside the chunk's clock.
          if (!Number.isFinite(seconds) || /error|failed|invalid/i.test(text)) onStderr?.(text);
        } else if (/error|failed|invalid/i.test(text)) onStderr?.(text);
      }, onChild, onFallback, label: '桌面 Scene 烧录',
      beforeRetry: async () => {
        checkCancelled();
        await fs.rm(target, { force: true });
        if (layer.cudaInput) layer = await writeLayer('software');
      }
    });
    try {
      activeDecoder = await runChunk(preferredDecoder);
    } catch (error) {
      checkCancelled();
      const detail = `${ffmpegTail}\n${error.ffmpegStderr || error.message || ''}`;
      // FFmpeg can invalidate its CUDA frames context after a mid-stream
      // decoder reconfiguration. Retry only this independent render window.
      if (!policy.segmented || !layer.cudaInput ||
          !/Impossible to convert[^\r\n]+overlay_cuda[^\r\n]+auto_scale/i.test(detail)) throw error;
      await fs.rm(target, { force: true });
      layer = await writeLayer('software');
      onStderr?.(`CUDA 解码上下文重建后续接失败，当前分段改用 CPU 解码，保留 GPU 合成和硬件编码：${name}`);
      await runChunk('software');
      softwareDecodeWindows.push({ startTime: sourceStart, duration: span });
      activeDecoder = preferredDecoder;
    }
    if ([...fontWarnings].some((warning) => /Fontconfig error/i.test(warning))) {
      const error = new Error('FFmpeg Fontconfig 配置加载失败，已停止；字体诊断已保留。');
      error.code = 'BR2K_FONTCONFIG_FAILED';
      throw error;
    }
    return layer;
  };
  try {
    checkCancelled();
    const selected = selectSceneSample(graph, duration);
    const samplePath = path.join(directory, 'preflight.mkv');
    const preflight = async () => {
      const budget = layerBudget();
      const segments = policy.segmented ? planDesktopSceneSegments(graph, duration, fps, budget) : null;
      const sample = { ...selected, time: Math.round(selected.time * fps) / fps };
      sample.outputTime = sample.start + sample.time;
      // A ten-second sample can exceed the budget even when every planned
      // window fits. Probe the window containing the same visible text.
      // Dense CUDA legacy styles still fall back to the bounded ASS path.
      if (segments && (!legacy || policy.target === 'software') &&
          filterLayerCount(graph, { ...budget, windowStart: sample.start, windowEnd: sample.start + sample.duration }) > budget.maxLayers) {
        const frame = Math.min(Math.round(selected.outputTime * fps), Math.round(duration * fps) - 1);
        const window = segments.find(part => part.start <= frame / fps && part.end > frame / fps);
        if (window) Object.assign(sample, { start: window.start, duration: window.duration,
          time: (frame - Math.round(window.start * fps)) / fps, outputTime: frame / fps });
      }
      const sampleGraph = clipSceneGraph(graph, sample.start, sample.start + sample.duration, { shiftTime: true });
      onStage?.(`正在验证有弹幕样本（${sample.duration.toFixed(1)}秒）`);
      const sampleSourceStart = startTime + sample.start;
      const sampleLayer = await encode(sampleGraph, sampleSourceStart, sample.duration, 'preflight', samplePath, false);
      checkCancelled();
      // Use the CPU renderer as the independent reference. Keep cards and
      // avatars in the control so pixel differences isolate glyphs.
      const cpuOptions = { duration: sample.duration, fps, target: 'software', verificationTime: sample.time,
        leadingVideoPaddingSec: sampleLayer.leadingVideoPaddingSec, normalizeFrameClock: policy.segmented };
      const independentReference = (policy.segmented && !legacy) || policy.target === 'cuda';
      const filters = await writeVerificationFilters({ directory, prefix: 'preflight', graph: sampleGraph,
        options: cpuOptions, legacyAssPath: sampleLayer.legacyAssPath,
        referenceScript: independentReference ? undefined : sampleLayer.filterScriptPath });
      const verification = { sample, renderer: policy.renderer, encoder: codec, decoder: activeDecoder,
        fontWarnings: [...fontWarnings], leadingVideoPaddingSec: sampleLayer.leadingVideoPaddingSec };
      verification.pixels = await verifySceneOutputFrame({ runJob, sourcePath: cleanPath, outputPath: samplePath, ...filters,
        sourceStart: formatFrameSeek(sampleSourceStart, cleanPath, fps), time: sample.time, graph: sampleGraph, directory, onChild, ffmpegPath, textMask: true });
      checkCancelled();
      return { verification, filters, segments, sampleGraph, sampleSourceStart };
    };
    let accepted;
    try {
      accepted = await preflight();
    } catch (error) {
      checkCancelled();
      // The current Scene style still needs per-object filters on CPU.
      if (policy.target !== 'cuda' || error.code === 'BR2K_MEDIA_CANCELLED' || error.code === 'BR2K_FONTCONFIG_FAILED' ||
          (error.code === 'BR2K_SCENE_RESOURCE_LIMIT' && !legacy)) throw error;
      policy.target = 'software';
      policy.renderer = policy.softwareRenderer;
      policy.segmented = softwareSegmented;
      onRenderer?.(policy.renderer);
      const reason = String(error.message || error).slice(0, 1000);
      onStderr?.(`桌面 CUDA 合成样片预检失败，正式导出改用 CPU 合成：${reason}`);
      await fs.rm(samplePath, { force: true });
      accepted = await preflight();
      accepted.verification.cudaFallbackReason = reason;
    }
    const { verification, filters, segments, sampleGraph, sampleSourceStart } = accepted;
    const { sample } = verification;
    onDiagnostics?.(verification);
    checkCancelled();
    onPhase?.('render');
    const chunks = [];
    if (segments) {
      verification.segmentCount = segments.length;
      const totalFrames = segments.reduce((sum, segment) => sum + segment.frames, 0);
      verification.frameCount = totalFrames;
      const readWindow = createSceneWindowReader(graph);
      let renderedBytes = 0;
      const sampleBytes = (await fs.stat(samplePath)).size;
      for (let index = 0; index < segments.length; index++) {
        checkCancelled();
        const segment = segments[index];
        // The scratch volume can differ from the destination. Check it again
        // as other recordings grow, using the measured bitrate of this job.
        const bytesPerSecond = segment.start > 0 ? renderedBytes / segment.start : sampleBytes / sample.duration;
        await assertDiskSpace(directory, { estimatedBytes: Math.ceil(bytesPerSecond * segment.duration) });
        checkCancelled();
        onStage?.(`正在分段${policy.target === 'cuda' ? ' CUDA ' : ''}合成 Scene：${index + 1}/${segments.length}`);
        const objects = readWindow(segment.start, segment.end);
        const chunkGraph = clipSceneGraph({ ...graph, objects }, segment.start, segment.end, { shiftTime: true });
        const target = path.join(directory, `chunk-${index}.mkv`);
        const chunkLayer = await encode(chunkGraph, startTime + segment.start, segment.duration, `chunk-${index}`, target, false, segment.frames);
        checkCancelled();
        if (index === 0) verification.leadingVideoPaddingSec = chunkLayer.leadingVideoPaddingSec;
        // Audit actual stream timestamps before admitting a chunk to concat.
        const chunkInfo = await probeMediaFileInfo(ffmpegPath, target);
        checkCancelled();
        const health = await probeMediaTimelineHealth(ffmpegPath, target, chunkInfo, { packetSampleDurationSec: 1 });
        checkCancelled();
        if (!health.timingSafeForCopy || Math.abs(Number(health.videoPresentationDurationSec) - segment.duration) > Math.max(0.08, 2 / fps)) {
          throw new Error(`Scene 分段 ${index + 1} 的时长/时间戳未通过连续性验收。`);
        }
        chunks.push(target);
        renderedBytes += (await fs.stat(target)).size;
        publishProgress(segment.end);
      }
      const concatPath = path.join(directory, 'chunks.concat');
      await writeConcatFile(concatPath, chunks, { durations: segments.map((segment) => segment.duration) });
      // Concat already supplies the timestamps. Mux the original audio and
      // the verified chunks in one pass without a second video-only copy.
      const audioBytes = includeAudio ? Math.ceil(duration * (copyAudio ? 320000 : 160000) / 8) : 0;
      await assertDiskSpace(outputPath, { estimatedBytes: renderedBytes + audioBytes });
      checkCancelled();
      onPhase?.('mux');
      onStage?.('正在拼接分段并封装音视频');
      await runJob(createBurnAudioMuxArgs({ concatPath, cleanPath, outputPath, codec,
        sourceCodec: decoder?.codec, startTime, duration, container, includeAudio, copyAudio,
        endAtVideoEof: false }), onStderr, { onChild });
      onPhase?.('verify');
      const finalInfo = await probeMediaFileInfo(ffmpegPath, outputPath);
      const health = await probeMediaTimelineHealth(ffmpegPath, outputPath, finalInfo, { packetSampleDurationSec: 1 });
      verification.timeline = health;
      if (!health.timingSafeForCopy || Math.abs(Number(health.videoPresentationDurationSec) - totalFrames / fps) > Math.max(0.1, 2 / fps)) {
        throw new Error('Scene 合并成片的音视频连续性未通过验收。');
      }
    } else {
      onStage?.('正在 ASS 兼容合成并编码');
      await encode(graph, startTime, duration, 'formal', outputPath, true);
      onPhase?.('verify');
    }
    checkCancelled();
    if (segments) {
      verification.distributedPixels = await verifyDesktopSceneSamples({ graph, events, segments, startTime, duration, fps,
        cleanPath, media: sourceMedia, outputPath, ffmpegPath, directory, legacy, writeLegacyAss, sceneOptions, runJob, onChild, onStage, checkCancelled });
      verification.finalPixels = verification.distributedPixels[0].pixels;
    } else {
      onStage?.('正在抽帧验证成片弹幕');
      const referenceStart = formatFrameSeek(sampleSourceStart, cleanPath, fps);
      verification.finalPixels = await verifySceneOutputFrame({ runJob, sourcePath: cleanPath, outputPath, ...filters,
        sourceStart: referenceStart, time: sample.time, outputTime: sample.outputTime,
        graph: sampleGraph, directory, prefix: 'final', onChild, ffmpegPath, textMask: true });
      // A short, unsegmented ASS clip uses selectSceneSample for both checks.
      // Report the actual output pixels to the caller only when the reference
      // seek and frame clock are identical. Keep the full check for long clips.
      if (legacy && duration <= SINGLE_SAMPLE_MAX_SECONDS && !decoder?.normalizedFps &&
          Number(referenceStart) === sampleSourceStart) {
        verification.distributedPixels = [{ outputTime: sample.outputTime, pixels: verification.finalPixels }];
      }
    }
    checkCancelled();
    verification.decoder = activeDecoder;
    verification.softwareDecodeWindows = softwareDecodeWindows;
    verification.completedMediaSeconds = duration;
    verification.fontWarnings = [...fontWarnings];
    await fs.writeFile(path.join(directory, 'verification.json'), JSON.stringify(verification, null, 2), 'utf8');
    onDiagnostics?.(verification);
    return verification;
  } catch (error) {
    // Killing FFmpeg during a snapshot, concat or mux normally surfaces as a
    // process exit. Do not keep full-size diagnostic chunks on user cancel.
    if (isCancelled?.()) error.code = 'BR2K_MEDIA_CANCELLED';
    error.completedMediaSeconds = Math.min(duration, Math.max(completedMediaSeconds,
      formalStarted ? formalSegmentStart + (Number(error.processedMediaSeconds) || 0) : 0));
    if (error.code !== 'BR2K_MEDIA_CANCELLED') {
      error.diagnosticDirectory = directory;
      await fs.writeFile(path.join(directory, 'failure.json'), JSON.stringify({ code: error.code, message: error.message,
        processedMediaSeconds: error.processedMediaSeconds, completedMediaSeconds: error.completedMediaSeconds,
        failureKind: error.failureKind, policy }, null, 2), 'utf8').catch(() => {});
    }
    throw error;
  }
}

module.exports = { runDesktopSceneExport };
