const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');

const { LiveRecordService } = require('../src/server/app/service.cjs');
const { StatePublisher } = require('../src/server/app/state-publisher.cjs');

class FakeSseResponse extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
  }

  write(value) {
    this.writes.push(String(value));
    return true;
  }

  end() {
    this.ended = true;
    this.emit('close');
  }
}

class BackpressuredFakeSseResponse extends FakeSseResponse {
  constructor() {
    super();
    this.backpressured = false;
  }

  write(value) {
    this.writes.push(String(value));
    return !this.backpressured;
  }
}

test('SSE sends a full state once, then emits only marked room and log deltas', () => {
  const service = new LiveRecordService();
  service.rooms.set('123', {
    id: '123',
    title: '增量测试直播间',
    liveStatus: 0,
    monitoring: false,
    autoRecord: false,
    recording: false
  });
  const response = new FakeSseResponse();

  service.addClient(response);
  assert.match(response.writes.join(''), /event: state/);

  response.writes.length = 0;
  service.rooms.get('123').liveStatus = 1;
  service.markRoomDirty('123');
  service.log('info', '仅发送新增日志');
  service.flushState();

  const delta = response.writes.join('');
  assert.match(delta, /event: room/);
  assert.match(delta, /event: log/);
  assert.doesNotMatch(delta, /event: state/);
  assert.doesNotMatch(delta, /"recordings"/);
});

test('FFmpeg 风格的房间增量不会为每个 SSE 客户端构造完整 AppState', () => {
  const service = new LiveRecordService();
  service.rooms.set('123', {
    id: '123',
    title: '进度测试直播间',
    liveStatus: 1,
    monitoring: true,
    autoRecord: false,
    recording: true
  });
  const response = new FakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  const originalGetState = service.getState.bind(service);
  let fullStateCalls = 0;
  service.getState = (...args) => {
    fullStateCalls += 1;
    return originalGetState(...args);
  };
  service.markRoomDirty('123');
  service.flushState();

  assert.equal(fullStateCalls, 0);
  assert.match(response.writes.join(''), /event: room/);
  assert.doesNotMatch(response.writes.join(''), /event: recording/);
  assert.doesNotMatch(response.writes.join(''), /event: mediaJob/);
  assert.doesNotMatch(response.writes.join(''), /event: settings/);
});

test('监听服务的稳定轮询只发送限频的 room 增量，不会退回完整 AppState', async () => {
  const service = new LiveRecordService();
  const room = {
    id: 'monitor-123',
    title: '监听增量测试直播间',
    realRoomId: '123',
    liveStatus: 0,
    monitoring: true,
    autoRecord: false,
    recording: false
  };
  service.rooms.set(room.id, room);
  service.saveStore = async () => {};
  service.log = () => {};
  const response = new FakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  const originalGetState = service.getState.bind(service);
  let fullStateCalls = 0;
  service.getState = (...args) => {
    fullStateCalls += 1;
    return originalGetState(...args);
  };

  await service.applyDetectedLiveStatus(room, 0, '轮询');
  service.flushState();
  const firstDelta = response.writes.join('');
  assert.equal(fullStateCalls, 0);
  assert.match(firstDelta, /event: room/);
  assert.doesNotMatch(firstDelta, /event: state/);
  assert.doesNotMatch(firstDelta, /event: recording/);
  assert.doesNotMatch(firstDelta, /event: mediaJob/);

  response.writes.length = 0;
  await service.applyDetectedLiveStatus(room, 0, '轮询');
  service.flushState();
  assert.equal(response.writes.length, 0, '稳定状态的 lastCheckedAt 不应在每次轮询时都发送');
});

test('删除房间通过删除增量通知既有 SSE 客户端', () => {
  const service = new LiveRecordService();
  service.rooms.set('123', {
    id: '123',
    title: '待删除直播间',
    liveStatus: 0,
    monitoring: false,
    autoRecord: false,
    recording: false
  });
  const response = new FakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  service.rooms.delete('123');
  service.markRoomDeleted('123');
  service.flushState();

  assert.match(response.writes.join(''), /event: room/);
  assert.match(response.writes.join(''), /"id":"123","deleted":true/);
});

test('媒体队列变化只发送 mediaJob 增量，不需要构造完整 AppState', () => {
  const service = new LiveRecordService();
  const response = new FakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  const originalGetState = service.getState.bind(service);
  let fullStateCalls = 0;
  service.getState = (...args) => {
    fullStateCalls += 1;
    return originalGetState(...args);
  };
  const release = service.mediaJobs.registerExternal({
    id: 'recording:123:test',
    type: 'recording',
    resources: ['recording', 'network', 'diskWrite']
  });
  service.flushState();

  assert.equal(fullStateCalls, 0);
  assert.match(response.writes.join(''), /event: mediaJob/);
  assert.doesNotMatch(response.writes.join(''), /event: recording/);
  release();
});

test('设置保存仅发送 settings 和 diskSpace 增量，不会重建无关 SSE 事件', async () => {
  const service = new LiveRecordService();
  service.ensureRecordingOutputRootReady = async () => true;
  service.saveStore = async () => {};
  service.getDiskSpace = async () => ({
    requestedPath: service.settings.outputDir,
    checkedPath: service.settings.outputDir,
    totalBytes: 100,
    freeBytes: 50,
    usedBytes: 50,
    usedPercent: 50,
    checkedAt: Date.now()
  });
  const response = new FakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  await service.saveSettings({ preferHevc: !service.settings.preferHevc });
  service.flushState();

  const delta = response.writes.join('');
  assert.match(delta, /event: settings/);
  assert.match(delta, /event: diskSpace/);
  assert.doesNotMatch(delta, /event: room/);
  assert.doesNotMatch(delta, /event: recording/);
  assert.doesNotMatch(delta, /event: mediaJob/);
  assert.doesNotMatch(delta, /event: system/);
});

test('慢速 SSE 客户端在背压解除后获取新的完整状态', () => {
  const service = new LiveRecordService();
  service.rooms.set('123', {
    id: '123',
    title: '背压测试直播间',
    liveStatus: 0,
    monitoring: false,
    autoRecord: false,
    recording: false
  });
  const response = new BackpressuredFakeSseResponse();
  service.addClient(response);
  response.writes.length = 0;

  response.backpressured = true;
  service.rooms.get('123').liveStatus = 1;
  service.markRoomDirty('123');
  service.flushState();
  assert.equal(service.clients.get(response)?.paused, true);

  response.backpressured = false;
  response.emit('drain');

  assert.equal(service.clients.get(response)?.paused, false);
  assert.match(response.writes.join(''), /event: state/);
  assert.match(response.writes.join(''), /"liveStatus":1/);
});

test('oversized real HTTP state drains once, keeps API responsive, and sends later deltas', async (t) => {
  let snapshots = 0;
  let writes = 0;
  let revision = 0;
  const publisher = new StatePublisher({
    getFullState: () => { snapshots++; return { revision, padding: 'x'.repeat(300000) }; },
    getDeltaPayload: () => ({ revision })
  });
  const server = http.createServer({ highWaterMark: 65536 }, (request, response) => {
    if (request.url === '/health') return response.end('ok');
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const write = response.write.bind(response);
    response.write = (...args) => {
      writes++;
      // Bound the broken implementation too: its drain loop otherwise
      // starves the test timeout just as it starves the production API.
      if (writes > 6) { response.destroy(); return false; }
      return write(...args);
    };
    publisher.addClient(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  let response;
  const request = http.get(url + '/events');
  t.after(() => { request.destroy(); response?.destroy(); server.closeAllConnections(); server.close(); });
  response = await new Promise((resolve, reject) => { request.once('response', resolve); request.once('error', reject); });
  response.on('error', () => {});
  let data = '';
  const events = [];
  response.on('data', chunk => {
    data += chunk;
    let end;
    while ((end = data.indexOf('\n\n')) >= 0) {
      events.push(data.slice(0, end)); data = data.slice(end + 2);
    }
  });
  const waitFor = async predicate => {
    for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(predicate(), 'SSE event / drain did not complete');
  };
  await waitFor(() => events.length >= 1);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(snapshots, 1, 'drain must not resend an already queued snapshot');
  assert.equal(writes, 1);
  const health = await new Promise((resolve, reject) => {
    const probe = http.get(url + '/health', res => { let body = ''; res.on('data', x => body += x); res.on('end', () => resolve(body)); });
    probe.setTimeout(1000, () => probe.destroy(new Error('health timeout'))); probe.on('error', reject);
  });
  assert.equal(health, 'ok');
  revision = 1; publisher.markDirty('system'); publisher.flush();
  await waitFor(() => events.some(value => value.includes('event: system')));
  assert.equal(snapshots, 1);
  assert.match(events.at(-1), /"revision":1/);
});

test('skipped changes resync once even when the resync snapshot also causes backpressure', () => {
  let revision = 0;
  const publisher = new StatePublisher({ getFullState: () => ({ revision }) });
  const response = new BackpressuredFakeSseResponse();
  response.backpressured = true;
  publisher.addClient(response);
  revision = 1; publisher.markDirty('system'); publisher.flush();
  response.emit('drain');
  assert.equal(response.writes.length, 2);
  assert.match(response.writes[1], /"revision":1/);
  response.emit('drain');
  assert.equal(response.writes.length, 2, 'resync drain must not create an endless snapshot loop');
  assert.equal(publisher.clients.get(response).paused, false);
});

test('修改远程凭据会通知并关闭既有远程 SSE 客户端', async () => {
  const service = new LiveRecordService();
  service.ensureRecordingOutputRootReady = async () => true;
  service.saveStore = async () => {};
  service.refreshOutputDiskSpace = async () => null;
  const remoteResponse = new FakeSseResponse();
  const localResponse = new FakeSseResponse();
  service.addClient(remoteResponse, { accessRequired: true, accessAuthenticated: true });
  service.addClient(localResponse, { accessRequired: false, localConsole: true });
  remoteResponse.writes.length = 0;
  localResponse.writes.length = 0;

  await service.saveSettings({ accessUsername: 'operator' });

  assert.match(remoteResponse.writes.join(''), /event: auth-invalidated/);
  assert.equal(remoteResponse.ended, true);
  assert.equal(service.clients.has(remoteResponse), false);
  assert.equal(localResponse.ended, undefined);
  assert.equal(service.clients.has(localResponse), true);
});

test('client subscribes to each incremental SSE event and merges it into the last state', () => {
  const clientSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'recorderClient.ts'), 'utf8');
  for (const eventName of ['state', 'room', 'recording', 'mediaJob', 'log', 'settings', 'diskSpace', 'system']) {
    assert.match(clientSource, new RegExp(`addEventListener\\('${eventName}'`));
  }
  assert.match(clientSource, /mergeRoomEvent/);
  assert.match(clientSource, /mergeMediaJobEvent/);
  assert.match(clientSource, /addEventListener\('auth-invalidated'/);
  assert.match(clientSource, /window\.location\.reload\(\)/);
});

test('logout and expiry close only the affected remote stream, including one waiting for drain', () => {
  const service = new LiveRecordService();
  const local = new FakeSseResponse();
  const first = new FakeSseResponse();
  const second = new BackpressuredFakeSseResponse();
  const remote = (response, token) => {
    service.accessAuth.sessions.set(token, { expiresAt: Date.now() + 60000 });
    service.addClient(response, { accessRequired: true, redactCookie: true, isAuthorized: () => service.authenticateAccess(token) });
  };
  service.addClient(local);
  remote(first, 'first');
  second.backpressured = true;
  remote(second, 'second');
  service.logoutAccess('first');
  assert.equal(first.ended, true);
  assert.equal(second.ended, undefined);
  service.accessAuth.sessions.get('second').expiresAt = Date.now() - 1;
  service.log('info', 'only authenticated clients should receive this');
  service.flushState();
  assert.equal(second.ended, true);
  assert.equal(second.listenerCount('drain'), 0);
  assert.doesNotMatch(second.writes.join(''), /only authenticated/);
  assert.match(local.writes.join(''), /only authenticated/);
  service.statePublisher.heartbeat();
  assert.equal(local.writes.at(-1), ': keep-alive\n\n');
  local.end();
  assert.equal(service.statePublisher.heartbeatTimer, null);
});

test('recording state transitions publish a room delta with an increasing revision and no library payload', () => {
  const service = new LiveRecordService();
  const response = new FakeSseResponse();
  const room = { id: 'r', currentRecording: { startedAt: 1, cleanPath: 'r.clean.mp4' } };
  const session = { ...room.currentRecording, state: 'waiting-first-frame', firstVideoAt: 1, mediaClock: {}, videoInfo: {} };
  service.rooms.set(room.id, room);
  service.recordingSessions.set(room.id, session);
  service.addClient(response);
  const revision = service.getState().stateRevision;
  response.writes.length = 0;
  service.maybeEnterRecordingState(room, session);
  service.flushState();
  assert.ok(service.getState().stateRevision > revision);
  const delta = response.writes.join('');
  assert.match(delta, /id: \d+\nevent: room/);
  assert.doesNotMatch(delta, /event: (?:recording|settings|mediaJob|system)/);
  response.end();
});
