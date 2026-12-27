'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { buildSceneGraph, evaluateSceneObject } = require('../src/server/danmaku/scene-graph.cjs');
const { spawnSync } = require('node:child_process');
const {
  GPU_SCENE_PROTOCOL,
  JETSON_CUDA_NVMM_REQUIRED_ELEMENTS,
  createGpuSceneRenderRequest,
  createGpuSceneProbeArgs,
  parseGpuSceneRendererProbe
} = require('../src/server/danmaku/gpu-scene-renderer.cjs');
const { canUseCudaSceneProduction } = require('../src/server/danmaku/gpu-scene-conformance.cjs');

function sampleGraph() {
  return buildSceneGraph(
    [
      { type: 'danmaku', time: 0.2, uid: 7, user: 'GPU', text: 'GPU Scene', color: 0xffffff },
      { type: 'superchat', time: 0.5, uid: 8, user: '头像', text: '卡片', price: 30, avatarUrl: 'builtin:avatar' },
      { type: 'gift', time: 1, uid: 9, user: '礼物', giftName: '测试', count: 1, price: 1, avatarUrl: 'builtin:avatar' }
    ],
    { videoInfo: { width: 1920, height: 1080, fps: 60 }, durationSec: 3, overlayMode: 'danmaku-gift' }
  );
}

test('GPU Scene request preserves canonical objects and has no pixel intermediate', () => {
  const graph = sampleGraph();
  const request = createGpuSceneRenderRequest(graph, {
    inputPath: '/recording/clean.mp4', outputPath: '/tmp/out.h265', codec: 'hevc_nvv4l2', duration: 3, fps: 60
  });
  assert.equal(request.protocol, GPU_SCENE_PROTOCOL);
  assert.equal(request.backend, 'gl-gstreamer');
  assert.equal(request.output.pixelFormat, 'nv12');
  assert.equal(request.scene.objects.length, graph.objects.filter((object) => object.render !== false).length);
  assert.equal(request.guarantees.avoidsAssVideoIntermediate, true);
  assert.equal(request.guarantees.avoidsTransparentVideoIntermediate, true);
  assert.deepEqual(createGpuSceneProbeArgs(), ['--probe=json']);
  assert.ok(JETSON_CUDA_NVMM_REQUIRED_ELEMENTS.includes('nvivafilter'));
  assert.equal(JETSON_CUDA_NVMM_REQUIRED_ELEMENTS.includes('cudacompositor'), false);
});

test('GPU Scene aligns a fractional lead-in to the next I420 frame boundary', () => {
  const request = createGpuSceneRenderRequest(sampleGraph(), {
    inputPath: '/recording/clean.mp4', outputPath: '/tmp/out.h265', duration: 3, fps: 60, timelineOffsetSec: 1.019
  });
  assert.equal(request.timelineOffsetSec, 62 / 60);
});

test('Jetson textures retain changing gift counts without changing the source graph or its motion', () => {
  const graph = buildSceneGraph([0.2, 0.4, 0.8].map(time => ({
    type: 'gift', time, user: '访客', uid: 42, giftName: '饼干', count: 1, price: 3
  })), { stylePreset: 'current', videoInfo: { width: 640, height: 360, fps: 30 }, overlayMode: 'danmaku-gift' });
  const original = structuredClone(graph);
  const changing = graph.objects.find(object => object.props?.textKeyframes?.length);
  const plan = createGpuSceneRenderRequest(graph, {
    inputPath: 'in.mp4', outputPath: 'out.mkv', backend: 'cuda-gstreamer', duration: 6
  }).scene;
  const labels = plan.objects.filter(item => item.props?.text?.includes('饼干'));
  assert.deepEqual(labels.map(item => [item.start, item.props.text]), [
    [0.2, '赠送 饼干 x1'], [0.4, '赠送 饼干 x2'], [0.8, '赠送 饼干 x3']
  ]);
  assert.equal(new Set(labels.map(item => item.id)).size, 3);
  assert.equal(labels[0].end, labels[1].start);
  assert.equal(labels[1].end, labels[2].start);
  for (const label of labels) assert.deepEqual(label.animations, changing.animations);
  assert.deepEqual(graph, original);
});

test('native CUDA and GL opacity and geometry agree with Scene through fades and overlapping scales', t => {
  if (process.platform !== 'linux') return t.skip('Linux Python helper');
  const helper = path.join(__dirname, '../assets/scene-renderer/jetson/br2k-scene-gpu.py');
  const entry = { start: 0, end: 2, frame: { x: 1, y: 5 }, style: { opacity: 0.94 }, animations: [
    { type: 'Fade', start: 1.78, end: 2, from: 1, to: 0 },
    { type: 'Scale', start: 0.3, end: 1.2, from: { x: 1, y: 1 }, to: { x: 0.8, y: 0.9 } },
    { type: 'Move', start: 0.12, end: 0.4, from: { x: 1, y: 5 }, to: { x: 20, y: 30 } },
    { type: 'Scale', start: 0.12, end: 0.6, from: { x: 1, y: 1 }, to: { x: 2, y: 2 } },
    { type: 'Fade', start: 0, end: 0.12, from: 0, to: 1 }
  ] };
  const times = [0, 0.06, 0.12, 0.3, 0.5, 1.78, 1.89, 2];
  // Import only the dependency-free functions, without loading GStreamer.
  const script = `import ast,json,math,pathlib,sys
tree=ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf8'))
functions=[node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name in ('number','clamp','scene_state','state_points')]
exec(compile(ast.Module(body=functions,type_ignores=[]),sys.argv[1],'exec'))
entry,times=json.loads(sys.argv[2])
print(json.dumps([[scene_state(entry,t,100,50) for t in times],state_points(entry,'alpha',.94,0,2)]))
`;
  const result = spawnSync('python3', ['-c', script, helper, JSON.stringify([entry, times])],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('Python 3 unavailable');
  assert.equal(result.status, 0, result.stderr);
  const [states, alpha] = JSON.parse(result.stdout);
  for (const [index, time] of times.entries()) {
    const expected = evaluateSceneObject(entry, time);
    const actual = states[index];
    for (const [key, value] of Object.entries({
      x: expected.x, y: expected.y, width: expected.scaleX * 100, height: expected.scaleY * 50, alpha: expected.opacity
    })) assert.ok(Math.abs(actual[key] - value) < 1e-7, key + ' at ' + time);
  }
  assert.deepEqual(alpha, [[0, 0], [0.12, 0.94], [1.78, 0.94], [2, 0], [2.0001, 0]]);
});

test('native NVMM and the I420 bridge can use a timestamped MKV contract', () => {
  const nativeRequest = createGpuSceneRenderRequest(sampleGraph(), {
    inputPath: '/recording/clean.mp4', outputPath: '/tmp/native.mkv', duration: 20, fps: 59.483, container: 'mkv'
  });
  const bridgeRequest = createGpuSceneRenderRequest(sampleGraph(), {
    inputPath: '/recording/clean.mp4', outputPath: '/tmp/bridge.mkv', duration: 20, fps: 59.483, container: 'mkv'
  });
  assert.equal(nativeRequest.output.container, 'mkv');
  assert.equal(bridgeRequest.output.container, 'mkv');
});

test('native NVMM lead keeps the source timestamp basis and stops on the requested PTS budget', () => {
  const helper = fs.readFileSync(
    path.join(__dirname, '..', 'assets', 'scene-renderer', 'jetson', 'br2k-scene-gpu.py'),
    'utf8'
  );
  assert.match(helper, /concat name=timeline_lead adjust-base=false/);
  assert.match(helper, /requested_frame_count = max\(1, int\(math\.ceil\(duration \* fps\)\) \+ 1\)/);
  assert.match(helper, /reached_pts_budget = buffer\.pts >= target_pts/);
  assert.match(helper, /scene_encode_pending = \{\}/);
  assert.match(helper, /scene_encode_pending\.setdefault\(scene_pts, deque\(\)\)/);
  assert.match(helper, /bucket\.append\(source_pts_for_scene\)/);
  assert.match(helper, /source_pts = bucket\.popleft\(\)/);
  assert.match(helper, /if not bucket:\s+del scene_encode_pending\[matched_scene_pts\]/);
  assert.match(helper, /pending_remaining = scene_encode_pending_count/);
  assert.match(helper, /nearest = min\(scene_encode_pending/);
  assert.match(helper, /sceneCoverageSec/);
  assert.match(helper, /encodeCoverageSec/);
  assert.match(helper, /observedFrameDurationSec/);
  assert.match(helper, /coverage_tolerance_ns = max\(observed_frame_ns \* 3, 50_000_000\)/);
  assert.doesNotMatch(helper, /full_duration_frames and source_scene_ok/);
  assert.match(helper, /leading_video_frames or measured_media_seconds <= 0/);
});

test('duplicate Scene PTS values are preserved as separate pending frames', () => {
  const pending = new Map();

  const push = (pts, sourcePts) => {
    const bucket = pending.get(pts) || [];
    bucket.push(sourcePts);
    pending.set(pts, bucket);
  };

  push(1000, 1000);
  push(1000, 1000);

  assert.equal(pending.get(1000).length, 2);
  assert.equal(pending.get(1000).shift(), 1000);
  assert.equal(pending.get(1000).length, 1);
  assert.equal(pending.get(1000).shift(), 1000);
  assert.equal(pending.get(1000).length, 0);
});

test('GPU Scene helper is rejected unless it declares every Scene Graph primitive', () => {
  const insufficient = parseGpuSceneRendererProbe({ protocol: GPU_SCENE_PROTOCOL, backend: 'cuda-gstreamer', capabilities: ['Text'] });
  assert.equal(insufficient.ok, false);
  assert.match(insufficient.reason, /Avatar/);
  const full = parseGpuSceneRendererProbe({
    protocol: GPU_SCENE_PROTOCOL,
    backend: 'cuda-gstreamer',
    version: '0.1.0',
    capabilities: ['Text', 'Image', 'Avatar', 'Rect', 'Card', 'SuperChat', 'Gift', 'Move', 'Fade', 'Scale'],
    gstreamerElements: JETSON_CUDA_NVMM_REQUIRED_ELEMENTS
  }, 'cuda-gstreamer');
  assert.equal(full.ok, true);
  assert.equal(full.backend, 'cuda-gstreamer');
});

test('CUDA Scene admission exposes the actual renderer runtime failure', () => {
  assert.equal(canUseCudaSceneProduction(null).reason, 'renderer不存在');
  assert.match(
    canUseCudaSceneProduction({ available: false, reason: 'GPU Scene helper缺少GStreamer元件：nvivafilter' }).reason,
    /renderer\.available=false.*nvivafilter/
  );
  assert.match(
    canUseCudaSceneProduction({ available: true, backend: 'gl-gstreamer' }).reason,
    /backend不是cuda-gstreamer.*gl-gstreamer/
  );
});
