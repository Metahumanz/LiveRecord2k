const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ffmpeg = require('ffmpeg-static');
const {BufferedJsonlWriter} = require('../src/server/recording/jsonl-writer.cjs');
const {LiveRecordService} = require('../src/server/app/service.cjs');
const {runCapturedProcess,parseFfmpegInputProtocols,probeMediaFirstVideoPacket, isRecordingFileLikelyPlayable,
  discoverRecordingFiles} = require('../src/server/shared/helpers.cjs');

function app() {
  const service = new LiveRecordService();
  service.log=()=>{}; service.emitState=()=>{}; service.saveStore=async()=>{};
  service.notify=()=>{};
  service.ffmpegPath=ffmpeg;
  service.rooms.set('1',{id:'1',realRoomId:'1',liveStatus:1,monitoring:true,autoRecord:true});
  service.fetchRoomInfo=async()=>service.rooms.get('1');
  return service;
}

test('closing a JSONL writer after an open error or an earlier close still completes', async () => {
  const directory=await fsp.mkdtemp(path.join(os.tmpdir(),'br2k-writer-close-'));
  try {
    const writer=new BufferedJsonlWriter(path.join(directory,'missing','events.jsonl'));
    await new Promise(resolve=>writer.stream.once('close',resolve));
    assert(writer.failed);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('end callback hung')),500);
      writer.end(()=>{clearTimeout(timer);resolve();});
    });
  } finally {await fsp.rm(directory,{recursive:true,force:true});}
});

test('stop during delayed stream resolution prevents capture and suppresses auto-restart until offline', async () => {
  const service=app();let resolveStream;
  service.resolvePlayStream=()=>new Promise(resolve=>{resolveStream=resolve;});
  service.ensureRecordingOutputRootReady=()=>{throw new Error('cancelled start must not touch output');};
  const pending=service.startRecording('1');
  await service.stopRecording('1');
  resolveStream({url:'https://example.test/live.flv'});
  await pending;
  assert.equal(service.recordingSessions.size,0);
  assert.equal(service.recordingStartLocks.size,0);
  assert.equal(service.rooms.get('1').recordingState,'completed');
  let resolutions=0; service.resolvePlayStream=async()=>{resolutions++;throw new Error('not live fixture');};
  await service.startRecording('1',true);
  assert.equal(resolutions,0);
  await service.applyDetectedLiveStatus(service.rooms.get('1'),0,'test');
  assert.equal(service.rooms.get('1').recordingManuallyStopped,false);
});

test('next segment capture starts before waiting for old sidecar drain', async () => {
  const service=app(); const room=service.rooms.get('1'); let nextStarted=false;let drainStarted=false;
  let drain;
  const session={startedAt:Date.now()-5000,rotating:true,stopping:false,finished:false,cleanPath:'old.clean.mp4',
    eventStream:{end:callback=>{drainStarted=true;drain=callback;}},lastMediaOutTimeSec:5,firstMediaOutTimeSec:0};
  service.recordingSessions.set('1',session);
  service.startNextSegmentNow=async()=>{nextStarted=true;};
  service.flushAvatarCapture=async()=>{throw new Error('test drain boundary');};
  const finished=service.finishRecording('1',session,0,null);
  await new Promise(resolve=>setImmediate(resolve));
  assert(nextStarted);assert(drainStarted);
  const rejected=assert.rejects(finished,/test drain boundary/);drain();await rejected;
});

test('old export cancellation cannot affect a newer task, and idle cancel leaves no cancellation flag', async () => {
  const service=app();
  await service.cancelExportClip();assert.equal(service.exportCancelRequested,false);
  service.exportProgress={id:'new-export',status:'running'};
  await assert.rejects(service.cancelExportClip('old-export'),error=>error.code==='EXPORT_TASK_CHANGED');
  assert.equal(service.exportCancelRequested,false);
  await service.cancelExportClip('new-export');assert.equal(service.exportCancelRequested,true);
});

test('stopping between reconnect attempts releases the recording intent immediately', async () => {
  const service=app();const room=service.rooms.get('1');
  service.scheduleStreamRetry(room, { streamReconnect: true, streamReconnectAttempt: 1 }, { reconnect: true });
  assert.equal(room.recordingState, 'reconnecting');
  assert.equal(service.isRoomRecording(room),true);
  await service.stopRecording('1');
  assert.equal(service.streamStartRetryTimers.has('1'),false);
  assert.equal(service.isRoomRecording(room),false);
  assert.equal(room.recordingState,'completed');
  assert.equal(room.recordingManuallyStopped,true);
});

test('an offline transition closes only its own reconnect group and does not wake it on the next broadcast', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = app();
  const room = service.rooms.get('1');
  const previous = { liveSessionId: 'previous', mergeGroup: 'group', mergeSequence: 0, cleanPath: 'previous.clean.mp4' };
  service.rememberRecording(room, previous);
  const finalized = [];
  service.finalizeReconnectGroup = async (_room, group, row) => { finalized.push([group, row.cleanPath]); };
  const starts = [];
  service.startRecording = async (_id, _auto, options) => { starts.push(options.liveSessionId); };
  const schedule = liveSessionId => service.scheduleStreamRetry(room, {
    ...previous, liveSessionId, streamReconnect: true, streamReconnectAttempt: 1
  }, { reconnect: true });
  schedule('previous');
  await service.applyDetectedLiveStatus(room, 0, 'test');
  assert.equal(service.isRoomRecording(room), false);
  assert.deepEqual(finalized, [['group', 'previous.clean.mp4']]);
  room.liveStatus = 1;
  schedule('next');
  t.mock.timers.tick(2000);
  assert.deepEqual(starts, ['next']);
  service.roomMonitor.stopAll();
});

test('disable or shutdown during automatic selection prevents spawn and cancels pending stream retries', async () => {
  for (const action of ['disable', 'stop-monitor', 'offline', 'shutdown']) {
    const service = app();
    const room = service.rooms.get('1');
    const stream = Promise.withResolvers();
    let touched = false;
    service.resolvePlayStream = () => stream.promise;
    service.ensureRecordingOutputRootReady = async () => { touched = true; throw new Error('unexpected startup'); };
    const start = service.startRecording(room.id, true);
    if (action === 'disable') await service.setAutoRecord(room.id, false);
    if (action === 'stop-monitor') await service.setMonitoring(room.id, false);
    if (action === 'offline') await service.applyDetectedLiveStatus(room, 0, 'fixture');
    if (action === 'shutdown') service.draining = true;
    stream.resolve({ url: 'https://example.test/live.flv' });
    await start;
    assert.equal(touched, false, action);
    assert.equal(service.isRoomRecording(room), false, action);
    service.roomMonitor.stopAll();
  }
  const service = app();
  const room = service.rooms.get('1');
  service.scheduleStreamRetry(room);
  assert.equal(service.isRoomRecording(room), true);
  await service.setAutoRecord(room.id, false);
  assert.equal(service.streamStartRetryTimers.size, 0);
  assert.equal(service.isRoomRecording(room), false);
  assert.equal(room.recordingState, 'completed');
});

test('failed finalization always releases the capture slot and makes the room usable again', async () => {
  const service = app();
  const session = {
    roomId: '1', stopping: true, startedAt: Date.now(), eventStream: { end: cb => cb() },
    releaseMediaJob: service.mediaJobs.registerExternal({ id: 'capture:1', type: 'recording' })
  };
  service.recordingSessions.set('1', session);
  service.flushAvatarCapture = async () => { throw new Error('storage disconnected'); };
  await assert.rejects(service.finishRecording('1', session, 1, null), /storage disconnected/);
  assert.equal(service.recordingSessions.size, 0);
  assert.equal(service.finalizingRecordings.size, 0);
  assert.equal(service.hasActiveJobs(), false);
  assert.equal(service.rooms.get('1').recordingState, 'failed');
});

test('finishing an old recording retains its original title after the live room changes', () => {
  const service=app();
  service.rememberRecording({id:'1',title:'new live title',anchor:'new anchor'},
    {cleanPath:path.join(os.tmpdir(),'1_test_20260927_120000.clean.mp4'),roomTitle:'original title',anchor:'original anchor',startedAt:1});
  assert.equal(service.recordings[0].roomTitle,'original title');
  assert.equal(service.recordings[0].anchor,'original anchor');
});

test('initial capture refreshes stale title alongside stream selection, while metadata failure does not block capture', async () => {
  for (const failMetadata of [false,true]) {
    const service=app();const room=service.rooms.get('1');room.title='old title';
    service.fetchRoomInfo=async()=>{if(failMetadata)throw new Error('metadata unavailable');return {title:'new title',anchor:'current anchor'};};
    service.resolvePlayStream=async()=>({url:'https://example.test/stream'});
    service.ensureRecordingOutputRootReady=async()=>{throw new Error('test capture boundary');};
    await assert.rejects(service.startRecording('1'),/test capture boundary/);
    assert.equal(room.title,failMetadata?'old title':'new title');
  }
});

test('HTTPS stream is rejected before creating a recording when selected FFmpeg lacks TLS', async () => {
  const service=app();const room=service.rooms.get('1');
  service.ffmpegInputProtocols=new Set(['file','http','pipe']);
  service.resolvePlayStream=async()=>({url:'https://example.test/live.flv'});
  service.ensureRecordingOutputRootReady=async()=>{throw new Error('must not create a zero-byte recording');};
  await assert.rejects(service.startRecording('1'),error=>error.code==='FFMPEG_HTTPS_UNAVAILABLE');
  assert.match(room.lastError,/不支持 HTTPS/);
  assert.equal(service.recordingSessions.size,0);
  assert.equal(service.recordingStartLocks.size,0);
});

test('FFmpeg protocol probe reads input HTTPS separately from output protocols', () => {
  const protocols=parseFfmpegInputProtocols('Supported file protocols:\nInput:\n  file\n  http\n  https\nOutput:\n  file\n  http\n');
  assert.equal(protocols.has('https'),true);
  assert.equal(parseFfmpegInputProtocols('Input:\n  file\nOutput:\n  https\n').has('https'),false);
});

test('stream-copy recording confirms a real video packet without relying on FFmpeg frame progress', async () => {
  const source=path.join(__dirname,'..','assets','jetson-self-test','h264-sample.mp4');
  assert.equal(await probeMediaFirstVideoPacket(ffmpeg,source,{timeoutMs:8000}),true);
});

test('failed MP4 publish restores existing output and retains the source capture', async () => {
  const directory=await fsp.mkdtemp(path.join(os.tmpdir(),'br2k-finalizer-'));
  const source=path.join(directory,'sample.recording.mkv');const output=path.join(directory,'sample.clean.mp4');
  const previous=Buffer.from('existing recording must survive failed publish');
  const service=app();const room=service.rooms.get('1');
  const session={capturePath:source,cleanPath:output,outputContainer:'mp4',videoInfo:{codec:'h264'}};
  const rename=fsp.rename;
  try {
    await runCapturedProcess(ffmpeg,['-hide_banner','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=25','-t','2','-c:v','libx264','-f','matroska',source]);
    await fsp.writeFile(output,previous);const before=await fsp.readFile(source);
    fsp.rename=async(from,to)=>{
      if(String(from).endsWith('.finalizing.mp4')&&to===output)throw Object.assign(new Error('publish denied'),{code:'EACCES'});
      return rename(from,to);
    };
    assert.equal(await service.finalizeRecordingContainer(room,session),false);
    assert.deepEqual(await fsp.readFile(output),previous);
    assert.deepEqual(await fsp.readFile(source),before);
  } finally {fsp.rename=rename;await fsp.rm(directory,{recursive:true,force:true});}
});

test('short static recordings and clips survive capture finalization, recovery and discovery but damaged files do not', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-static-video-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const service = app();
  service.settings.outputDir = root;
  const room = service.rooms.get('1');
  const capturePath = path.join(root, 'short.recording.mkv');
  const cleanPath = path.join(root, 'short.clean.mp4');
  const generated = await runCapturedProcess(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
    'color=black:s=320x180:r=25:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', capturePath]);
  assert.equal(generated.status, 0, generated.stderr);
  const size = (await fsp.stat(capturePath)).size;
  assert.ok(size > 0 && size < 32768);
  assert.equal(isRecordingFileLikelyPlayable({ fileSize: size, elapsedSec: 2, videoInfo: {} }), false);
  await fsp.copyFile(capturePath, path.join(root, 'recovered.recording.mkv'));
  await fsp.writeFile(path.join(root, 'broken.recording.mkv'), Buffer.alloc(size));
  assert.equal(await service.finalizeRecordingContainer(room, { capturePath, cleanPath,
    outputContainer: 'mp4', videoInfo: { codec: 'h264' } }), true);
  const recovered = await service.recoverInterruptedRecordings();
  assert.equal(recovered.length, 1);
  assert.equal(path.basename(recovered[0].cleanPath), 'recovered.clean.mp4');
  const rows = await discoverRecordingFiles(root, { ffmpegPath: ffmpeg });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.valid && row.durationSec > 0));
  await fsp.writeFile(path.join(root, 'broken.clip_0-1.clean.mp4'), Buffer.alloc(size));
  const outcome = await service.runExportClipNow({ cleanPath, startTime: 0, endTime: 1, mode: 'clean' });
  assert.ok((await fsp.stat(outcome.outputPath)).size < 32768);
  const exported = await service.listExportedClips();
  assert.deepEqual(exported.map(row => row.outputPath), [outcome.outputPath]);
});

test('a backpressured JSONL writer flushes queued records in order exactly once', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-jsonl-drain-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  const dropped = [];
  const writer = new BufferedJsonlWriter(file, { maxBufferBytes: 1024 * 1024, onDrop: bytes => dropped.push(bytes) });
  assert.equal(writer.write('a'.repeat(1024 * 1024 + 1)), false);
  const lines = Array.from({ length: 12500 }, (_, i) => JSON.stringify({ i, text: '弹幕' }) + '\n');
  for (const line of lines) assert.equal(writer.write(line), true);
  assert.equal(writer.blocked, true);
  await Promise.all([new Promise(resolve => writer.end(resolve)), new Promise(resolve => writer.end(resolve))]);
  assert.deepEqual(dropped, [1024 * 1024 + 1]);
  assert.equal(await fsp.readFile(file, 'utf8'), lines.join(''));
  assert.equal(writer.queuedBytes, 0);
  assert.equal(writer.queue.length, 0);
});
