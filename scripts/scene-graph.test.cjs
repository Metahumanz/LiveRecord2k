const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

test('side-stream cards share primitives across queue motion without changing the ASS timeline', () => {
  const { LayoutEngine } = require('../src/server/danmaku/layout-engine.cjs');
  const events = Array.from({ length: 60 }, (_, i) => ({ type: 'danmaku', time: i * 0.11,
    uid: i + 1, user: `user-${i}`, text: `queue-message-${String(i).padStart(3, '0')}` }));
  const options = { stylePreset: 'h5-card', overlayMode: 'danmaku-gift', danmakuArea: 'quarter',
    videoInfo: { width: 640, height: 360, fps: 60 } };
  const layout = new LayoutEngine(options).layout(events);
  const graph = buildSceneGraph(events, options);
  assert.ok(graph.objects.length < events.length * 8, `unexpected primitive duplication: ${graph.objects.length}`);
  let checked = 0;
  for (const entry of layout.entries.filter(e => e.kind === 'legacy-side')) {
    const body = graph.objects.filter(o => o.type === 'Text' && o.props.text === entry.event.text);
    assert.equal(body.length, 1);
    const object = body[0], first = entry.segments[0];
    const offsetX = object.frame.x - first.x1, offsetY = object.frame.y - first.y1;
    for (const segment of entry.segments) {
      if (segment.end - segment.start < 0.001) continue;
      const at = (segment.start + segment.end) / 2, state = evaluateSceneObject(object, at);
      assert.ok(Math.abs(state.x - ((segment.x1 + segment.x2) / 2 + offsetX)) < 0.03);
      assert.ok(Math.abs(state.y - ((segment.y1 + segment.y2) / 2 + offsetY)) < 0.03);
      const clipped = clipSceneGraph(graph, at - 0.01, at + 0.02, { shiftTime: true });
      const copied = clipped.objects.find(o => o.id === object.id);
      const clippedState = evaluateSceneObject(copied, 0.01);
      assert.ok(Math.abs(clippedState.y - state.y) < 0.03);
      checked++;
    }
  }
  assert.ok(checked > events.length * 2);
});

const {
  SCENE_OBJECT_TYPES,
  SCENE_ANIMATION_TYPES,
  assertSceneGraph,
  buildSceneGraph,
  clipSceneGraph,
  compactSceneCache,
  evaluateSceneObject,
  sceneCacheRecord
} = require('../src/server/danmaku/scene-graph.cjs');
const { compileSceneToAss, createSceneAssTracks } = require('../src/server/danmaku/scene-ass.cjs');

test('streamed ASS is byte-identical to the compiler and rounded times carry into the next minute or hour', async t => {
  const { writeSceneAssFile, assTime } = require('../src/server/danmaku/scene-ass.cjs');
  assert.equal(assTime(59.9991), '0:01:00.00');
  assert.equal(assTime(3599.9999), '1:00:00.00');
  assert.equal(assTime(3601.234), '1:00:01.23');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scene-ass-stream-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'text.ass');
  const graph = buildSceneGraph(Array.from({ length: 85 }, (_, i) => ({
    type: 'danmaku', uid: i + 1, time: i * 0.33, text: '弹幕😀 ' + i, user: '用户' + i
  })), { stylePreset: 'h5-card', videoInfo: { width: 1280, height: 720 } });
  const { ass, ...summary } = compileSceneToAss(graph);
  assert.ok(ass.length > 256 * 1024);
  assert.deepEqual(await writeSceneAssFile(target, graph), summary);
  assert.equal(await fs.readFile(target, 'utf8'), ass);
});
const { createSceneFilterScript, createSceneRenderPlan, evaluateRenderPlan, writeSceneFilterScript } = require('../src/server/danmaku/scene-renderer.cjs');
const { createBurnArgs, createSceneAssRemuxArgs } = require('../src/server/recording/ffmpeg.cjs');
const { LiveRecordService, getBurnTimelineAlignment } = require('../src/server/app/service.cjs');
const { probeMediaFileInfo, probeMediaClipTimelineInfo } = require('../src/server/shared/helpers.cjs');

let sceneGraphFfmpegPathPromise;

function getSceneGraphFfmpegPath() {
  if (sceneGraphFfmpegPathPromise) return sceneGraphFfmpegPathPromise;
  const candidates = [
    process.env.FFMPEG_BIN,
    process.platform === 'linux' ? '/usr/bin/ffmpeg' : '',
    ffmpegPath
  ].filter(Boolean);
  sceneGraphFfmpegPathPromise = (async () => {
    for (const candidate of [...new Set(candidates)]) {
      try {
        await run(candidate, [
          '-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=16x16',
          '-vf', 'drawtext=text=Scene:fontsize=8:x=1:y=1', '-frames:v', '1', '-f', 'null', '-'
        ]);
        return candidate;
      } catch {
        // 继续尝试具有实际 Scene Graph 绘制能力的下一个二进制。
      }
    }
    return '';
  })();
  return sceneGraphFfmpegPathPromise;
}

function comparableState(state) {
  return {
    visible: state.visible,
    x: Number(state.x.toFixed(4)),
    y: Number(state.y.toFixed(4)),
    scaleX: Number(state.scaleX.toFixed(4)),
    scaleY: Number(state.scaleY.toFixed(4)),
    opacity: Number(state.opacity.toFixed(4))
  };
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-12000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('FFmpeg exited ' + code + ': ' + stderr));
    });
  });
}

test('Scene Graph is the canonical layout for Web, ASS, CUDA and Jetson targets', async () => {
  const events = [
    { type: 'danmaku', time: 0.5, uid: 11, user: '滚动用户', text: '滚动弹幕😀', color: 0xffffff },
    { type: 'superchat', time: 1, uid: 12, user: '醒目留言', text: 'Scene Graph 统一排版', price: 30, avatarUrl: 'https://example.invalid/a.png' },
    { type: 'gift', time: 2, uid: 13, user: '礼物用户', giftName: '小心心', count: 2, price: 0.1, avatarUrl: 'https://example.invalid/b.png' }
  ];
  const graph = buildSceneGraph(events, {
    stylePreset: 'current',
    overlayMode: 'danmaku-gift',
    videoInfo: { width: 1280, height: 720, fps: 30 }
  });
  assert.equal(assertSceneGraph(graph), true);
  const types = new Set(graph.objects.map((object) => object.type));
  for (const type of SCENE_OBJECT_TYPES) assert.ok(types.has(type), 'missing object type ' + type);
  const animations = new Set(graph.objects.flatMap((object) => object.animations || []).map((animation) => animation.type));
  for (const type of SCENE_ANIMATION_TYPES) assert.ok(animations.has(type), 'missing animation type ' + type);

  const clipped = clipSceneGraph(graph, 0, 8, { shiftTime: false });
  const ass = compileSceneToAss(clipped);
  assert.match(ass.ass, /\[Script Info\]/);
  assert.match(ass.ass, /\[Events\]/);
  assert.match(ass.ass, /\\t\(0,\d+,\\1a&H/);
  assert.match(ass.ass, /\\t\(0,\d+,\\fscx/);
  assert.ok(ass.degradedEffects.includes('avatar-raster'));
  assert.ok(ass.degradedEffects.includes('shadow'));

  const tracks = createSceneAssTracks(events, {
    presets: ['current', 'h5-card', 'bubble', 'minimal'],
    videoInfo: { width: 1280, height: 720 }
  });
  assert.deepEqual(Object.keys(tracks).sort(), ['bubble', 'current', 'h5-card', 'minimal']);
  for (const track of Object.values(tracks)) assert.match(track.ass, /\[Events\]/);

  const targets = ['software', 'cuda', 'jetson'];
  const plans = targets.map((target) => createSceneRenderPlan(clipped, { target, duration: 8 }));
  for (const plan of plans) {
    assert.equal(plan.canvas.width, clipped.canvas.width);
    assert.equal(plan.canvas.height, clipped.canvas.height);
    assert.equal(plan.metadata.directComposition, true);
    for (const object of plan.objects.filter((object) => object.type === 'Text')) {
      const source = clipped.objects.find((candidate) => candidate.id === object.id);
      assert.equal(object.props.fontFamily, source.props.fontFamily);
      assert.equal(object.props.fontSize, source.props.fontSize);
    }
  }
  for (const time of [0.5, 1.1, 2.25, 5]) {
    const canonical = new Map(
      clipped.objects
        .filter((object) => object.render !== false)
        .map((object) => [object.id, comparableState(evaluateSceneObject(object, time))])
    );
    for (const plan of plans) {
      const rendered = new Map(evaluateRenderPlan(plan, time).map((entry) => [entry.id, comparableState(entry.state)]));
      for (const [id, state] of canonical) {
        if (!state.visible) {
          assert.equal(rendered.has(id), false, plan.target + ' should hide ' + id);
        } else {
          assert.deepEqual(rendered.get(id), state, plan.target + ' differs for ' + id + ' at ' + time);
        }
      }
    }
  }

  const filter = createSceneFilterScript(clipped, { duration: 8, fps: 30, target: 'cuda' });
  assert.match(filter.script, /\[vout\]/);
  assert.match(filter.script, /scale=w=/);
  assert.match(filter.script, /boxblur=lr=/);
  assert.doesNotMatch(filter.script, /subtitles|ass=/i);
  assert.equal(filter.plan.metadata.avoidsAssVideoIntermediate, true);
  assert.equal(filter.plan.metadata.avoidsTransparentVideoIntermediate, true);

  const leadingFilter = createSceneFilterScript(clipped, {
    duration: 8,
    outputDuration: 8,
    leadingVideoPaddingSec: 1.019,
    fps: 30,
    target: 'jetson'
  });
  assert.match(leadingFilter.script, /color=c=black:s=/);
  assert.match(leadingFilter.script, /concat=n=2:v=1:a=0,trim=duration=8/);
  assert.doesNotMatch(leadingFilter.script, /tpad=/);

  const remuxArgs = createSceneAssRemuxArgs({
    cleanPath: 'source.clean.mp4',
    assPath: 'scene.h5-card.ass',
    outputPath: 'scene.h5-card.mkv'
  });
  assert.ok(remuxArgs.includes('-c'));
  assert.equal(remuxArgs[remuxArgs.indexOf('-c') + 1], 'copy');
  assert.ok(remuxArgs.includes('0:v?'));
  assert.ok(remuxArgs.includes('0:a?'));

  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scene-test-'));
  try {
    const cachePath = path.join(temporaryDirectory, 'source.scene.jsonl');
    const scenePath = path.join(temporaryDirectory, 'source.scene.json');
    await fs.writeFile(
      cachePath,
      events.map((event) => JSON.stringify(sceneCacheRecord(event, { stylePreset: 'h5-card' }))).join('\n') + '\n',
      'utf8'
    );
    const compacted = await compactSceneCache(cachePath, scenePath, {
      stylePreset: 'h5-card',
      videoInfo: { width: 1280, height: 720 },
      durationSec: 8
    });
    assert.equal(compacted.eventCount, events.length);
    assert.ok(compacted.graph.timeline.end <= 8);
    assert.equal(JSON.parse(await fs.readFile(scenePath, 'utf8')).schema, 'bili-record2k.scene/v1');
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Scene Graph publishes resolved display bounds for preview/export parity', () => {
  for (const stylePreset of ['h5-card', 'bubble', 'minimal']) {
    const graph = buildSceneGraph(
      [{ type: 'danmaku', time: 1, uid: 7, user: '区域用户', text: '预览和烧录必须同一位置' }],
      {
        stylePreset,
        styleLayout: { danmakuAreaTop: 180, danmakuAreaBottom: 700 },
        videoInfo: { width: 1920, height: 1080, fps: 60 }
      }
    );
    assert.deepEqual(graph.metadata.layoutBounds, { top: 180, bottom: 700 }, stylePreset);
    const text = graph.objects.find((object) => object.type === 'Text');
    assert.ok(text, `${stylePreset}: expected a text node`);
    const clipped = graph.objects.filter((object) => object.style?.clip);
    assert.ok(clipped.length > 0, `${stylePreset}: expected a shared display clip`);
    assert.ok(clipped.every((object) => object.style.clip.y === 180 && object.style.clip.height === 520), `${stylePreset}: display clip mismatch`);
  }
  const rolling = buildSceneGraph(
    [{ type: 'danmaku', time: 1, text: '滚动区域' }],
    { stylePreset: 'current', danmakuArea: 'half', videoInfo: { width: 1920, height: 1080, fps: 60 } }
  );
  assert.deepEqual(rolling.metadata.layoutBounds, { top: 36, bottom: 540 });
});

test('Scene keeps user layout overrides through canvas scaling and legacy translation', () => {
  for (const stylePreset of ['current', 'h5-card', 'bubble', 'minimal']) {
    for (const panelLeft of [0, 90]) {
      const graph = buildSceneGraph([{ type: 'danmaku', time: 1, text: '保留用户坐标', user: '测试' }], {
        stylePreset, danmakuArea: 'quarter', videoInfo: { width: 2560, height: 1440 },
        styleLayout: { panelLeft, superChatWidth: 510, danmakuAreaTop: 120, danmakuAreaBottom: 640 }
      });
      assert.deepEqual(graph.metadata.layoutBounds, { top: 160, bottom: 853.33 });
      if (stylePreset !== 'current') {
        const clipped = graph.objects.filter((object) => object.style?.clip);
        assert.ok(clipped.length > 0);
        assert.ok(clipped.every((object) => Math.abs(object.style.clip.x - panelLeft * 4 / 3) < 0.01));
        assert.ok(clipped.every((object) => object.style.clip.width === 680));
      }
    }
  }
});

test('all Scene styles resolve display areas to one shared top/bottom contract', () => {
  for (const stylePreset of ['current', 'h5-card', 'bubble', 'minimal']) {
    const bounds = {};
    for (const danmakuArea of ['quarter', 'half', 'three-quarter']) {
      const graph = buildSceneGraph(
        [{ type: 'danmaku', time: 1, uid: 8, user: '区域测试', text: `${stylePreset}-${danmakuArea}` }],
        { stylePreset, danmakuArea, videoInfo: { width: 1920, height: 1080, fps: 60 } }
      );
      bounds[danmakuArea] = graph.metadata.layoutBounds;
      assert.ok(bounds[danmakuArea].bottom > bounds[danmakuArea].top, `${stylePreset}/${danmakuArea} must have positive bounds`);
      const clipped = graph.objects.filter((object) => object.style?.clip);
      if (stylePreset === 'current') {
        const rolling = graph.objects.find((object) => object.type === 'Text');
        assert.ok(rolling, `${stylePreset}/${danmakuArea}: expected a rolling text node`);
        assert.ok(rolling.frame.y >= bounds[danmakuArea].top, `${stylePreset}/${danmakuArea}: rolling top mismatch`);
      } else {
        assert.ok(clipped.length > 0, `${stylePreset}/${danmakuArea}: expected a display clip`);
        assert.ok(clipped.every((object) => object.style.clip.y === bounds[danmakuArea].top), `${stylePreset}/${danmakuArea}: clip top mismatch`);
      }
    }
    assert.ok(bounds.quarter.bottom < bounds.half.bottom, `${stylePreset}: quarter must be above half`);
    assert.ok(bounds.half.bottom < bounds['three-quarter'].bottom, `${stylePreset}: half must be above three-quarter`);

    const dragged = buildSceneGraph(
      [{ type: 'danmaku', time: 1, uid: 9, user: '拖动区域', text: 'explicit bounds win' }],
      {
        stylePreset,
        danmakuArea: 'quarter',
        styleLayout: { danmakuAreaTop: 310, danmakuAreaBottom: 760 },
        videoInfo: { width: 1920, height: 1080, fps: 60 }
      }
    );
    assert.deepEqual(dragged.metadata.layoutBounds, { top: 310, bottom: 760 }, `${stylePreset}: explicit bounds must override area`);
  }
});

test('clip alignment uses one source media origin and never pads from first packet delta alone', () => {
  const alignment = getBurnTimelineAlignment(
    { timelineHealth: { firstVideoPts: 1.019, firstAudioPts: 0 } },
    10,
    20,
    {
      actualClipProbe: true,
      firstVideoPts: 10.021,
      firstAudioPts: 10,
      avStartDeltaSec: -0.021,
      avBoundaryToleranceSec: 0.04
    }
  );
  assert.equal(alignment.videoPaddingSec, 0);
  assert.equal(alignment.audioPaddingSec, 0);
  assert.equal(alignment.sourceClockOriginSec, 10);
  assert.equal(alignment.videoClockStartSec, 0);
  assert.equal(alignment.audioClockStartSec, 0);
});

test('clip PTS probe ignores the preceding keyframe and measures the actual range', async () => {
  const ffmpeg = await getSceneGraphFfmpegPath();
  if (!ffmpeg) return;
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-clip-pts-test-'));
  const source = path.join(temporaryDirectory, 'source.mp4');
  try {
    await run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=3',
      '-c:v', 'mpeg4', '-c:a', 'aac', source
    ]);
    const mediaInfo = await probeMediaFileInfo(ffmpeg, source);
    const timeline = await probeMediaClipTimelineInfo(ffmpeg, source, 1, 1, mediaInfo, {
      timeoutMs: 30_000,
      packetSampleDurationSec: 1
    });
    assert.ok(timeline.firstVideoPts >= 0.99, `video PTS ${timeline.firstVideoPts} came from before the clip`);
    assert.ok(timeline.firstAudioPts >= 0.99, `audio PTS ${timeline.firstAudioPts} came from before the clip`);
    assert.ok(Math.abs(timeline.avStartDeltaSec) < 0.08, `unexpected clip A/V delta ${timeline.avStartDeltaSec}`);
    assert.equal(timeline.actualClipProbe, true);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('four Scene ASS tracks retain the original style and remux original audio/video into MKV with stream copy', async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scene-remux-'));
  try {
    const cleanPath = path.join(temporaryDirectory, 'source.clean.mp4');
    const danmakuPath = path.join(temporaryDirectory, 'source.danmaku.jsonl');
    const remuxPath = path.join(temporaryDirectory, 'source.scene.bubble.mkv');
    await run(ffmpegPath, [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      cleanPath
    ]);
    await fs.writeFile(
      danmakuPath,
      JSON.stringify({ type: 'gift', time: 0.4, uid: 7, user: '封装测试', giftName: '小心心', count: 1, price: 1 }) + '\n',
      'utf8'
    );
    const service = new LiveRecordService();
    service.ffmpegPath = ffmpegPath;
    service.ensurePlatformCjkFont = async () => {};
    service.log = () => {};
    const result = await service.generateSceneAssTracks(
      { cleanPath, danmakuPath, durationSec: 2, videoInfo: { width: 640, height: 360, fps: 30 } },
      { stylePreset: 'bubble', remux: true, remuxPath, videoInfo: { width: 640, height: 360, fps: 30 } }
    );
    assert.deepEqual(result.tracks.map((track) => track.preset).sort(), ['bubble', 'current', 'h5-card', 'minimal']);
    for (const track of result.tracks) assert.ok((await fs.stat(track.assPath)).size > 80);
    const media = await probeMediaFileInfo(ffmpegPath, result.remuxPath);
    assert.ok(media.videoInfo, 'remux retains the original video stream');
    assert.ok(media.audioInfo, 'remux retains the original audio stream');
    assert.match(media.videoInfo.codec, /h264/i);
    assert.match(media.audioInfo.codec, /aac/i);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('a legacy style request is migrated to one-pass Scene Graph MP4 export', async (t) => {
  const sceneGraphFfmpegPath = await getSceneGraphFfmpegPath();
  if (!sceneGraphFfmpegPath) return t.skip('当前测试环境没有可实际执行 drawtext 的 FFmpeg');
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scene-export-'));
  try {
    const cleanPath = path.join(temporaryDirectory, 'source.clean.mp4');
    const danmakuPath = path.join(temporaryDirectory, 'source.danmaku.jsonl');
    const outputPath = path.join(temporaryDirectory, 'source.scene.mp4');
    await run(sceneGraphFfmpegPath, [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      cleanPath
    ]);
    await fs.writeFile(
      danmakuPath,
      JSON.stringify({ type: 'superchat', time: 0.3, uid: 8, user: '直出测试', text: '直接烧录', price: 30 }) + '\n',
      'utf8'
    );
    const service = new LiveRecordService();
    service.settings.outputDir = temporaryDirectory;
    service.settings.sceneGraphDefaultStyle = 'bubble';
    service.ffmpegPath = sceneGraphFfmpegPath;
    service.log = () => {};
    service.emitState = () => {};
    service.waitForRuntimeCapabilities = async () => {};
    service.ensurePlatformCjkFont = async () => {};
    service.getHardwareDecoder = () => ({ value: 'software', label: 'CPU', kind: 'software', codec: 'h264' });
    service.generateSubtitleAssets = async () => {
      throw new Error('legacy ASS export must not run for an MP4 Scene Graph burn');
    };
    const result = await service.runExportClipNow({
      mode: 'burn',
      cleanPath,
      danmakuPath,
      startTime: 0,
      endTime: 2,
      stylePreset: 'current',
      codec: 'libx264',
      outputPath
    });
    assert.equal(result.ok, true);
    assert.equal(result.outputPath, outputPath);
    assert.ok((await fs.stat(outputPath)).size > 32 * 1024);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test('legacy h5-card and bubble chat body retain the ASS bold semantic', () => {
  for (const stylePreset of ['h5-card', 'bubble']) {
    const graph = buildSceneGraph(
      [{ type: 'danmaku', time: 0, uid: 1, user: '观众', text: '旧样式正文粗细基准' }],
      { stylePreset, videoInfo: { width: 640, height: 360, fps: 60 }, durationSec: 2 }
    );
    const body = graph.objects.find((object) => object.type === 'Text' && String(object.props && object.props.text || '').includes('旧样式正文'));
    assert.ok(body, `${stylePreset} 应包含旧 ASS 对应的正文节点`);
    assert.equal(body.props.fontWeight, 700, `${stylePreset} 的正文必须与 ASS \\b1 一致`);
  }
});

test('direct Scene Graph filter burns clean video in one FFmpeg pass without ASS video input', async (t) => {
  const sceneGraphFfmpegPath = await getSceneGraphFfmpegPath();
  if (!sceneGraphFfmpegPath) return t.skip('当前测试环境没有可实际执行 drawtext 的 FFmpeg');
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scene-burn-'));
  try {
    const cleanPath = path.join(temporaryDirectory, 'source.clean.mp4');
    const outputPath = path.join(temporaryDirectory, 'scene.mp4');
    const filterPath = path.join(temporaryDirectory, 'scene.filter');
    const avatarPath = path.join(temporaryDirectory, 'avatar.png');
    await run(sceneGraphFfmpegPath, [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      cleanPath
    ]);
    await run(sceneGraphFfmpegPath, [
      '-hide_banner',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=32x32',
      '-frames:v',
      '1',
      avatarPath
    ]);
    const graph = clipSceneGraph(
      buildSceneGraph(
        [
          { type: 'danmaku', time: 0.2, uid: 1, user: 'A', text: 'direct scene' },
          { type: 'gift', time: 1, uid: 2, user: 'B', giftName: '花', count: 1, price: 1 }
        ],
        {
          stylePreset: 'h5-card',
          videoInfo: { width: 640, height: 360 },
          avatarAssets: { 2: { filePath: avatarPath } }
        }
      ),
      0,
      3,
      { shiftTime: false }
    );
    const changingText = graph.objects.find((object) => object.type === 'Text' && Number(object.end) > 1.6 && String(object.props && object.props.text || '').includes('投喂'));
    assert.ok(changingText, 'legacy gift detail text is represented as a Scene Text node');
    changingText.props.textKeyframes = [
      { time: 1, text: String(changingText.props.text) },
      { time: 1.6, text: '投喂 花 x2' }
    ];
    const layer = await writeSceneFilterScript(filterPath, graph, { duration: 3, fps: 30 });
    assert.ok(layer.script.includes('投喂\\ 花\\ x2'), 'direct renderer splits Scene text keyframes without a video intermediate');
    assert.match(compileSceneToAss(graph).ass, /投喂 花 x2/, 'ASS keeps the same semantic text update when it can express it');
    const args = createBurnArgs({
      cleanPath,
      assPath: '',
      burnedPath: outputPath,
      codec: 'libx264',
      crf: 28,
      container: 'mp4',
      startTime: 0,
      duration: 3,
      fps: 30,
      avatarOverlay: { filterScriptPath: layer.filterScriptPath },
      inputSeek: true,
      decoder: 'software'
    });
    assert.ok(args.includes('-filter_complex_script'));
    assert.equal(args.includes('-vf'), false);
    await run(sceneGraphFfmpegPath, args);
    assert.ok((await fs.stat(outputPath)).size > 32 * 1024);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});
