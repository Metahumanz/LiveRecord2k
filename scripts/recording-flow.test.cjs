'use strict';

// Real loopback HTTP/WS, FFmpeg, JSONL, media publication and restart. Only
// the platform's discovery endpoints and advertised socket URLs are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const ffmpeg = require('ffmpeg-static');
const { AtomicJsonStore } = require('../src/server/app/atomic-store.cjs');
const { handleRequest } = require('../src/server/app/routes.cjs');
const { LiveRecordService } = require('../src/server/app/service.cjs');
const { DanmakuClient, probeMediaFileInfo, runCapturedProcess } = require('../src/server/shared/helpers.cjs');

function packet(operation, body) {
  const payload = Buffer.from(JSON.stringify(body));
  const header = Buffer.alloc(16);
  header.writeUInt32BE(payload.length + 16, 0);
  header.writeUInt16BE(16, 4);
  header.writeUInt16BE(1, 6);
  header.writeUInt32BE(operation, 8);
  header.writeUInt32BE(1, 12);
  return Buffer.concat([header, payload]);
}

test('live push through capture, danmaku, burn, subtitles, clip and restart uses local media only',
  { timeout: 90000 }, t => runLocalStream(t, false));
test('a reconnect records while old sidecars are stalled and merges both segments in broadcast order',
  { timeout: 90000 }, t => runLocalStream(t, true));

test('four-track worker preserves a manually chosen historical recording and rolls back a failed remux', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-history-tracks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.settings.outputDir = directory;
  service.ffmpegPath = ffmpeg;
  service.saveStore = async () => {};
  service.ensurePlatformCjkFont = async () => {};
  const cleanPath = path.join(directory, '历史.主人.merged.mp4');
  const danmakuPath = path.join(directory, '历史.主人.merged.danmaku.jsonl');
  await fs.copyFile(path.join(__dirname, '../assets/jetson-self-test/h264-sample.mp4'), cleanPath);
  const events = Array.from({ length: 280 }, (_, i) => JSON.stringify({ time: i / 10, type: 'danmaku', text: '测试 ' + i }));
  await fs.writeFile(danmakuPath, events.join('\n') + '\n');
  const previous = {
    cleanPath, danmakuPath, liveSessionId: 'session-42', mergeGroup: 'original', roomId: '42',
    roomTitle: '已结束的场次', anchor: '原主播', durationSec: 2.5, startedAt: 1770000012345,
    rawDanmakuCount: 333, eventCount: 280, mergedFrom: ['a', 'b'].map(n => path.join(directory, n + '.clean.mp4')),
    timelineHealth: { timelineHealth: 'healthy', firstVideoPts: 0.24, firstAudioPts: 0 }
  };
  await service.writeRecordingMetadata(previous);
  assert.equal(service.recordings.length, 0);
  const request = { cleanPath, stylePreset: 'minimal' };
  const pending = service.prepareSceneTracks(request);
  assert.equal(service.hasActiveJobs(), true);
  assert.equal(service.isRecordingSourceBusy(cleanPath), true);
  await assert.rejects(service.prepareSceneTracks(request), { code: 'SUBTITLE_BUSY' });
  const result = await pending;
  assert.equal(service.hasActiveJobs(), false);
  assert.equal(result.tracks.length, 4);
  assert.equal(result.eventCount, 280);
  const row = service.recordings[0];
  for (const key of ['roomId', 'anchor', 'roomTitle', 'liveSessionId', 'startedAt', 'mergeGroup', 'rawDanmakuCount', 'mergedFrom']) {
    assert.deepEqual(row[key], previous[key], key);
  }
  const metadataPath = cleanPath + '.metadata.json';
  const persisted = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
  assert.equal(persisted.timelineDetails.firstVideoPts, 0.24);
  const published = [result.remuxPath, result.scenePath, ...result.tracks.map(track => track.assPath)];
  const snapshots = await Promise.all(published.map(file => fs.readFile(file)));
  await fs.writeFile(danmakuPath, JSON.stringify({ type: 'danmaku', time: 0.1, text: '变更' }) + '\n');
  const blocked = path.join(directory, 'blocked.mkv');
  await fs.mkdir(blocked);
  await assert.rejects(service.prepareSceneTracks({ ...request, remuxPath: blocked }), /普通文件/);
  assert.equal(service.subtitleTasks.size, 0);
  assert.deepEqual(await Promise.all(published.map(file => fs.readFile(file))), snapshots);
  assert.ok(!(await fs.readdir(directory)).some(file => file.startsWith('.br2k-')));
  await fs.appendFile(cleanPath, 'changed');
  const stale = await service.hydrateRecordingTimingFromSidecar({ cleanPath });
  assert.equal(stale.timelineHealth, undefined);
});

async function runLocalStream(t, reconnect) {
  const tray = process.env.BILI_RECORD_TRAY;
  process.env.BILI_RECORD_TRAY = '1';
  t.after(() => {
    if (tray === undefined) delete process.env.BILI_RECORD_TRAY;
    else process.env.BILI_RECORD_TRAY = tray;
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-flow-'));
  const output = path.join(directory, 'media');
  const storePath = path.join(directory, 'config', 'settings.json');
  const service = new LiveRecordService();
  service.storePath = storePath;
  service.stateStore = new AtomicJsonStore(storePath);
  service.lastExportDiagnosticPath = path.join(directory, 'config', 'diagnostics.json');
  service.ffmpegPath = ffmpeg;
  Object.assign(service.settings, { outputDir: output, burnCodec: 'libx264', autoBurnDanmaku: !reconnect });
  await fs.mkdir(output);
  const sourcePath = path.join(directory, 'source.flv');
  const source = await runCapturedProcess(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i',
    'testsrc2=size=640x360:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4:sample_rate=48000',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'flv', sourcePath], { timeoutMs: 20000 });
  assert.equal(source.status, 0, source.stderr);
  const flv = await fs.readFile(sourcePath);
  let live = 0;
  let monitor;
  const feed = Promise.withResolvers();
  const secondFeed = Promise.withResolvers();
  const oldSidecars = Promise.withResolvers();
  let captureSockets = 0;
  if (reconnect) {
    const flush = service.flushAvatarCapture.bind(service);
    service.flushAvatarCapture = async session => {
      if (session.mergeSequence === 0) await oldSidecars.promise;
      return flush(session);
    };
  }
  let streamRequests = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === '/live.flv') {
      streamRequests++;
      await (streamRequests === 1 ? feed : secondFeed).promise;
      response.writeHead(200, { 'Content-Type': 'video/x-flv', 'Content-Length': flv.length });
      response.end(flv);
      return;
    }
    await handleRequest(service, null, server.address().port, request, response);
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    socket.on('message', bytes => {
      if (bytes.readUInt32BE(8) !== 7) return;
      socket.send(packet(8, { code: 0 }));
      if (request.url === '/monitor') monitor = socket;
      else socket.send(packet(5, { cmd: 'DANMU_MSG', info: [[], ++captureSockets === 1 ? '本地全链路回归' : '断流续录', [0, '观众']] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  t.after(async () => {
    feed.resolve();
    secondFeed.resolve();
    oldSidecars.resolve();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), service.beginShutdown('test')]);
    await fs.rm(directory, { recursive: true, force: true });
  });
  t.mock.method(DanmakuClient.prototype, 'pickHost', function () {
    return 'ws://' + host + (this.onOpen ? '/recording' : '/monitor');
  });
  service.fetchDanmuInfo = async () => ({ code: 0, data: { token: 'local', host_list: [] } });
  service.fetchBiliJson = async url => {
    const endpoint = new URL(url).pathname;
    if (endpoint.endsWith('/room_init')) return { code: 0, data: { room_id: 42, live_status: live } };
    if (endpoint.endsWith('/get_info')) return { code: 0, data: { title: '本地回归', live_status: live } };
    if (endpoint.endsWith('/getInfoByRoom')) return { code: 0, data: { anchor_info: { base_info: { uname: '主播' } } } };
    if (endpoint.endsWith('/getRoomPlayInfo')) return { code: 0, data: { playurl_info: { playurl: { stream: [
      { protocol_name: 'http_stream', format: [{ format_name: 'flv', codec: [
        { codec_name: 'avc', current_qn: 15000, base_url: '/live.flv', url_info: [{ host: 'http://' + host }] }
      ] }] }
    ] } } } };
    throw new Error('Unexpected discovery request ' + endpoint);
  };
  const api = async (route, body) => {
    const response = await fetch('http://' + host + '/api/' + route, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    } : {});
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const waitFor = async (predicate, stage) => {
    const deadline = Date.now() + 20000;
    while (!predicate()) {
      if (Date.now() > deadline || service.logs.some(entry => entry.level === 'error')) {
        assert.fail(stage + '\n' + service.logs.map(entry => entry.message).join('\n'));
      }
      await delay(25);
    }
  };
  const roomId = '42';
  await api('rooms/add', { roomId });
  await api('rooms/auto-record', { roomId, enabled: true });
  await waitFor(() => monitor && service.isLivePushConnected(roomId), '监听认证');
  live = 1;
  monitor.send(packet(5, { cmd: 'LIVE' }));
  await waitFor(() => service.recordingSessions.get(roomId)?.eventCount === 1 && streamRequests, '开播推送及弹幕');
  const session = service.recordingSessions.get(roomId);
  if (reconnect) {
    feed.resolve();
    await waitFor(() => streamRequests === 2 && service.recordingSessions.get(roomId)?.eventCount === 1, '并行断流重连');
    const next = service.recordingSessions.get(roomId);
    assert.ok(service.finalizingRecordings.has(session));
    assert.equal(next.liveSessionId, session.liveSessionId);
    assert.equal(next.mergeSequence, 1);
    assert.notEqual(session.cleanPath, next.cleanPath);
    await api('rooms/monitor', { roomId, enabled: false });
    secondFeed.resolve();
    await next.completionPromise;
    assert.equal(service.recordings.length, 1);
    assert.equal(service.recordings[0].cleanPath, next.cleanPath);
    assert.ok(!service.rooms.get(roomId).mergeProgress, '不能提前合并不完整的场次');
    oldSidecars.resolve();
    await session.completionPromise;
    const merged = service.recordings[0];
    assert.deepEqual(merged.mergedFrom, [session.cleanPath, next.cleanPath], JSON.stringify(service.logs));
    assert.ok(Math.abs(merged.durationSec - 8) < 0.3);
    const rows = (await fs.readFile(merged.danmakuPath, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.text), ['本地全链路回归', '断流续录']);
    assert.ok(Math.abs(rows[1].time - 4) < 0.3, JSON.stringify(rows));
    assert.equal(service.streamStartRetryTimers.size, 0);
    return;
  }
  await api('rooms/monitor', { roomId, enabled: false });
  feed.resolve();
  await session.completionPromise;
  assert.equal(streamRequests, 1);
  assert.equal(service.recordings.length, 1, JSON.stringify(service.logs));
  const recording = service.recordings[0];
  assert.equal(recording.valid, true);
  assert.equal(recording.eventCount, 1);
  assert.equal(JSON.parse(await fs.readFile(recording.danmakuPath, 'utf8')).text, '本地全链路回归');
  await assert.rejects(fs.stat(session.capturePath), { code: 'ENOENT' });
  await waitFor(() => service.logs.some(entry => entry.message.includes('弹幕版已生成')) && !service.burnQueueRunning, '自动烧录');
  const media = await probeMediaFileInfo(ffmpeg, recording.burnedPath);
  assert.ok(media.videoInfo && media.audioInfo);
  assert.ok(Math.abs(media.durationSec - recording.durationSec) < 0.2);
  const cleanPath = recording.cleanPath;
  const before = await fs.readFile(cleanPath);
  const tracks = await api('export/scene-tracks', { cleanPath, stylePreset: 'minimal' });
  assert.equal(tracks.tracks.length, 4);
  assert.ok((await fs.stat(tracks.remuxPath)).size > 32768);
  const clip = await api('export/clip', { cleanPath, mode: 'clean', startTime: 0.7, endTime: 2.5 });
  await waitFor(() => !service.exportQueueRunning, '纯净剪辑');
  assert.equal(service.exportProgress.status, 'completed', JSON.stringify(service.logs));
  assert.ok((await api('export/results')).some(result => result.outputPath === clip.outputPath));
  assert.deepEqual(await fs.readFile(cleanPath), before);
  await service.beginShutdown('restart');
  const restarted = new LiveRecordService();
  restarted.storePath = storePath;
  restarted.stateStore = new AtomicJsonStore(storePath);
  await restarted.loadStore();
  assert.equal(restarted.recordings.length, 1);
  const restored = restarted.recordings[0];
  await restarted.refreshRecordingLibrary({ silent: true });
  for (const row of [restored, restarted.recordings[0]]) {
    for (const field of ['cleanPath', 'roomId', 'roomTitle', 'anchor', 'startedAt', 'liveSessionId', 'mergeGroup', 'eventCount']) {
      assert.equal(row[field], recording[field], field);
    }
    assert.deepEqual(row.danmakuCommandCounts, recording.danmakuCommandCounts);
  }
}
