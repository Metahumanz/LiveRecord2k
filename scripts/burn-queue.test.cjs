const test = require('node:test');
const assert = require('node:assert/strict');

const { LiveRecordService } = require('../src/server/app/service.cjs');

test('burn requests are serialized globally and duplicate active recordings are rejected', async () => {
  const service = new LiveRecordService();
  const roomA = { id: '1', title: 'A', currentRecording: null };
  const roomB = { id: '2', title: 'B', currentRecording: null };
  service.rooms.set(roomA.id, roomA);
  service.rooms.set(roomB.id, roomB);
  const recordingA = { cleanPath: 'C:\\recordings\\a.clean.mp4', danmakuPath: 'C:\\recordings\\a.danmaku.jsonl' };
  const recordingB = { cleanPath: 'C:\\recordings\\b.clean.mp4', danmakuPath: 'C:\\recordings\\b.danmaku.jsonl' };
  const started = [];
  let releaseFirst;
  const firstIdle = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  service.startBurnRecording = async (room, _recording, options) => {
    options.onProgressCreated?.();
    started.push({ roomId: room.id, codec: options.codec });
    return true;
  };
  service.waitForBurnIdle = (roomId) => (roomId === roomA.id ? firstIdle : Promise.resolve());

  service.settings.burnCodec = 'libx264';
  const first = await service.enqueueBurnRecording(roomA, recordingA);
  await new Promise((resolve) => setImmediate(resolve));
  service.settings.burnCodec = 'libx265';
  const duplicate = await service.enqueueBurnRecording(roomA, recordingA);
  await service.enqueueBurnRecording(roomB, recordingB);

  assert.equal(duplicate.id, first.id);
  assert.deepEqual(started, [{ roomId: roomA.id, codec: 'libx264' }]);
  assert.equal(service.burnQueue.length, 1);

  releaseFirst();
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(started, [
    { roomId: roomA.id, codec: 'libx264' },
    { roomId: roomB.id, codec: 'libx265' }
  ]);
  assert.equal(service.burnQueue.length, 0);
});

test('a cancelled burn does not start after a delayed capability check or cancel a later job', async () => {
  const service = new LiveRecordService();
  const room = { id: '42', title: 'queue' };
  service.rooms.set(room.id, room);
  const wait = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const started = [];
  service.waitForRuntimeCapabilities = async () => { entered.resolve(); await wait.promise; };
  service.startBurnRecording = async (_room, recording) => { started.push(recording.cleanPath); return false; };
  const enqueue = name => service.enqueueBurnRecording(room,
    { cleanPath: name + '.clean.mp4', danmakuPath: name + '.danmaku.jsonl' });
  const first = await enqueue('first');
  await entered.promise;
  const second = await enqueue('second');
  assert.equal(service.getPublicRoomState(room).burnProgress.status, 'queued');
  await assert.rejects(service.cancelBurnDanmaku(room.id, 'obsolete'), { code: 'BURN_TASK_CHANGED' });
  await service.cancelBurnDanmaku(room.id, first.id);
  assert.equal(service.getPublicRoomState(room).burnProgress.id, second.id);
  wait.resolve();
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(started, ['second.clean.mp4']);
  assert.equal(service.burnCancelRequests.size, 0);
  assert.equal(service.mediaJobs.hasActive(), false);
});

test('waiting burn cancellation releases a queued media lease without waiting for capture', async () => {
  const service = new LiveRecordService();
  const room = { id: '42' };
  service.rooms.set(room.id, room);
  const release = service.mediaJobs.registerExternal({ id: 'recording', type: 'recording' });
  const burn = await service.enqueueBurnRecording(room, { cleanPath: 'a.clean.mp4', danmakuPath: 'a.danmaku.jsonl' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.mediaJobs.snapshot().find(job => job.id === burn.id)?.status, 'queued');
  await service.cancelBurnDanmaku(room.id, burn.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.burnQueueRunning, false);
  assert.deepEqual(service.mediaJobs.snapshot().map(job => job.id), ['recording']);
  release();
});

test('a later recording in the same room queues behind the real active source with its own style snapshot', async () => {
  const service = new LiveRecordService();
  const room = { id: '42' };
  service.rooms.set(room.id, room);
  const recording = name => ({ cleanPath: name + '.clean.mp4', danmakuPath: name + '.danmaku.jsonl' });
  const older = recording('older');
  const newer = recording('newer');
  const running = Promise.withResolvers();
  const done = Promise.withResolvers();
  service.startBurnRecording = async (_room, _recording, options) => {
    room.burning = true;
    room.burnProgress = { status: 'running' };
    options.onProgressCreated(room.burnProgress);
    running.resolve();
    return true;
  };
  service.waitForBurnIdle = () => done.promise;
  room.currentRecording = older;
  const a = await service.enqueueBurnRecording(room, older);
  await running.promise;
  room.currentRecording = newer;
  service.settings.burnOverlayMode = 'danmaku';
  service.settings.burnDanmakuStylePreset = 'bubble';
  const b = await service.enqueueBurnRecording(room, newer);
  service.settings.burnDanmakuStylePreset = 'minimal';
  assert.notEqual(a.id, b.id);
  assert.equal(b.options.stylePreset, 'bubble');
  assert.match(b.progress.outputPath, /danmaku-only\.mp4$/);
  assert.equal((await service.enqueueBurnRecording(room, newer)).id, b.id);
  await service.cancelBurnDanmaku(room.id, b.id);
  assert.equal(service.activeBurnQueueItem.id, a.id);
  assert.equal(service.burnCancelRequests.size, 0);
  assert.equal(room.burnProgress.status, 'running');
  room.burning = false;
  done.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.mediaJobs.hasActive(), false);
});
