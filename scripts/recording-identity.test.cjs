const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { discoverRecordingFiles, inferRecordingIdentity, parseRecordingStartedAtFromName } = require('../src/server/shared/helpers.cjs');
const { LiveRecordService } = require('../src/server/app/service.cjs');
const { recordingBaseName, reserveCaptureName } = require('../src/server/recording/capture-paths.cjs');

test('long Unicode capture names can publish avatar and recording metadata without overflowing a filesystem component', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-utf8-meta-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.settings.outputDir = directory;
  const name = recordingBaseName({ directory, roomId: '123456', anchor: '长昵称😀'.repeat(30), timestamp: '20261227_012345' });
  const cleanPath = path.join(directory, name + '.clean.mp4');
  await fs.writeFile(cleanPath, 'media');
  const session = { cleanPath };
  const manifest = await service.scheduleAvatarManifestWrite(session, 'completed');
  const metadata = await service.writeRecordingMetadata(session);
  assert.equal(JSON.parse(await fs.readFile(manifest, 'utf8')).status, 'completed');
  assert.equal(JSON.parse(await fs.readFile(metadata, 'utf8')).cleanPath, path.basename(cleanPath));
  assert.equal((await fs.readdir(directory)).length, 3);
});

test('automatic styles on shares without hard links never overwrite a concurrent user edit', async t => {
  const { ensureDanmakuCss } = require('../src/server/danmaku/ass.cjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-css-share-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.method(fs, 'link', async (_source, target) => {
    if (target.endsWith('edited.css')) await fs.writeFile(target, 'user style');
    throw Object.assign(new Error('not supported'), { code: 'EOPNOTSUPP' });
  });
  const css = path.join(dir, 'new.css'), edited = path.join(dir, 'edited.css');
  await ensureDanmakuCss(css);
  assert.ok((await fs.stat(css)).size > 10);
  await ensureDanmakuCss(edited);
  assert.equal(await fs.readFile(edited, 'utf8'), 'user style');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['edited.css', 'new.css']);
});

test('long paths preserve the timestamp and concurrent starts never reuse a capture or sidecars', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-capture-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const options = { directory, roomId: '123456', anchor: '很长的昵称😀'.repeat(25), timestamp: '20260927_120000' };
  const winName = recordingBaseName({ ...options, directory: 'D:/' + 'L'.repeat(175) }, 1, 'win32');
  assert.match(winName, /^123456_.+_20260927_120000\.2$/);
  const name = recordingBaseName(options);
  assert.ok(Buffer.byteLength(recordingBaseName(options, 0, 'linux')) <= 200);
  assert.ok(name.length + path.resolve(directory).length <= 218 || process.platform !== 'win32');
  assert.ok(name.isWellFormed());
  const original = path.join(directory, name + '.recording.mkv');
  await fs.writeFile(original, 'original capture');
  const [a, b] = await Promise.all([reserveCaptureName(options), reserveCaptureName(options)]);
  assert.notEqual(a.baseName, b.baseName);
  assert.equal(await fs.readFile(original, 'utf8'), 'original capture');
  for (const item of [a, b]) {
    assert.match(item.baseName, /_20260927_120000\.[23]$/);
    assert.equal(inferRecordingIdentity({ cleanPath: item.baseName + '.clean.mp4' }).roomId, '123456');
    assert.equal((await fs.stat(item.danmakuPath)).size, 0);
  }
});

test('legacy recordings recover numeric ownership from native Windows and Linux filenames', () => {
  for (const cleanPath of [
    '/mnt/zzzz/哔哩录播2K/883263-真栗/20260926_210417-真栗提到了你/883263_真栗_20260926_222753.clean.mp4',
    'X:\\zzzz\\哔哩录播2K\\883263-真栗\\20260926_210417-真栗提到了你\\883263_真栗_20260926_222753.clean.mp4'
  ]) {
    assert.deepEqual(inferRecordingIdentity({ cleanPath, roomId: '' }), { roomId: '883263', anchor: '真栗', roomTitle: '真栗提到了你' });
    assert.ok(parseRecordingStartedAtFromName(cleanPath) > 0);
  }
});

test('identity recovery respects explicit metadata and refuses conflicting or unrecognized paths', () => {
  assert.equal(inferRecordingIdentity({ cleanPath: '/883263_真栗_20260926_222753.clean.mp4', roomId: 123 }).roomId, '123');
  for (const cleanPath of [
    '/7953876-真栗/20260926_210417-直播/883263_真栗_20260926_222753.clean.mp4',
    '/883263-真栗/session/unrelated.clean.mp4',
    '/真栗/session/anchor_only.clean.mp4'
  ]) assert.equal(inferRecordingIdentity({ cleanPath }).roomId, '');
});

test('stored recordings normalize canonical room aliases and recover legacy chronological order', () => {
  const app = new LiveRecordService();
  app.rooms.set('short-room', { id: 'short-room', realRoomId: 883263 });
  const cleanPath = '/883263_真栗_20260926_222753.clean.mp4';
  const recovered = app.normalizeRecording({ cleanPath, roomId: '', startedAt: Date.now() });
  assert.equal(recovered.roomId, 'short-room');
  assert.equal(recovered.startedAt, parseRecordingStartedAtFromName(cleanPath));
  assert.equal(app.normalizeRecording({ cleanPath, roomId: 883263, startedAt: 1 }).roomId, 'short-room');
  assert.equal(app.normalizeRecording({ cleanPath, roomId: 883263, startedAt: 1 }).startedAt, 1);
});

test('library discovery restores missing room fields without rewriting videos or sidecars', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-identity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cleanPath = path.join(directory, '883263_真栗_20260926_222753.clean.mp4');
  const bytes = Buffer.alloc(64 * 1024, 7);
  await fs.writeFile(cleanPath, bytes);
  const stat = await fs.stat(cleanPath);
  const metadataPath = `${cleanPath}.metadata.json`;
  const metadata = JSON.stringify({ schemaVersion: 1, fileSize: stat.size, fileMtimeMs: stat.mtimeMs,
    durationSec: 37, eventCount: 39, roomId: '', videoInfo: { width: 2560, height: 1440, codec: 'hevc' } });
  await fs.writeFile(metadataPath, metadata);
  const [recording] = await discoverRecordingFiles(directory);
  assert.equal(recording.roomId, '883263');
  assert.equal(recording.anchor, '真栗');
  assert.equal(recording.startedAt, parseRecordingStartedAtFromName(cleanPath));
  assert.deepEqual(await fs.readFile(cleanPath), bytes);
  assert.equal(await fs.readFile(metadataPath, 'utf8'), metadata);
});

test('refresh prefers the recorded title over a stale cached merge title without changing live room title', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-title-refresh-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cleanPath = path.join(directory, '883263_真栗_20260912_214923.merged.mp4');
  await fs.writeFile(cleanPath, Buffer.alloc(64 * 1024, 7));
  const stat = await fs.stat(cleanPath);
  await fs.writeFile(cleanPath + '.metadata.json', JSON.stringify({ schemaVersion: 2, fileSize: stat.size,
    fileMtimeMs: stat.mtimeMs, roomId: '883263', roomTitle: '进来不许咕咕嘎嘎', durationSec: 37, eventCount: 0 }));
  const app = new LiveRecordService(); app.settings.outputDir = directory;
  app.rooms.set('883263', { id: '883263', title: '真栗提到了你' });
  app.recordings = [{ cleanPath, roomId: '883263', roomTitle: '真栗提到了你', valid: true }];
  app.saveStore = async () => {}; app.emitState = () => {}; app.log = () => {};
  await app.performRecordingLibraryRefresh({ silent: true });
  assert.equal(app.recordings[0].roomTitle, '进来不许咕咕嘎嘎');
  assert.equal(app.rooms.get('883263').title, '真栗提到了你');
});

test('a slow scan cannot replace new recordings, expose active MKV files, or commit a stale output directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-scan-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new LiveRecordService();
  service.settings.outputDir = root;
  service.saveStore = async () => {};
  const start = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const readDirectory = fs.readdir.bind(fs);
  t.mock.method(fs, 'readdir', async (...args) => {
    const entries = await readDirectory(...args);
    if (args[0] === root) { start.resolve(); await resume.promise; }
    return entries;
  });
  const active = path.join(root, 'active.clean.mkv');
  await fs.writeFile(active, 'capturing');
  service.recordingSessions.set('1', { cleanPath: active, capturePath: active });
  const scan = service.refreshRecordingLibrary({ silent: true });
  await start.promise;
  const fresh = path.join(root, 'fresh.clean.mp4');
  await fs.writeFile(fresh, 'finished');
  service.rememberRecording({ id: '1' }, { startedAt: 1, cleanPath: fresh, valid: true });
  resume.resolve();
  await scan;
  assert.deepEqual(service.recordings.map(row => row.cleanPath), [fresh]);
  const next = path.join(root, 'another-directory');
  await fs.mkdir(next);
  const probe = Promise.withResolvers();
  service.probePathAvailability = async file => file === root ? probe.promise : { kind: 'directory' };
  const oldScan = service.refreshRecordingLibrary({ silent: true });
  service.settings.outputDir = next;
  await service.refreshRecordingLibrary({ silent: true });
  probe.resolve({ kind: 'directory' });
  await oldScan;
  assert.equal(service.recordings.length, 0);
});
