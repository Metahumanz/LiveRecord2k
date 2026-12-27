const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { mergeDanmakuFiles } = require('../src/server/recording/ffmpeg.cjs');
const { LiveRecordService } = require('../src/server/app/service.cjs');

test('B-frame decode tails never accumulate as subtitle drift and normalized concat windows take precedence', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-merged-pts-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'events.jsonl');
  const output = path.join(dir, 'merged.jsonl');
  await fsp.writeFile(input, JSON.stringify({ type: 'danmaku', videoTime: 0.2, text: 'offset' }) + '\n');
  const segments = Array.from({ length: 10 }, () => ({
    danmakuPath: input, timelineHealth: { videoDurationSec: 28 / 30, videoPresentationDurationSec: 1 }
  }));
  const last = async () => JSON.parse((await fsp.readFile(output, 'utf8')).trim().split('\n').at(-1));
  await mergeDanmakuFiles(segments, output);
  assert.equal((await last()).videoTime, 9.2);
  await mergeDanmakuFiles(segments, output, { durations: segments.map(() => 1.025) });
  assert.ok(Math.abs((await last()).videoTime - 9.425) < 0.000001);
});

test('streamed danmaku merge reports bytes and events while retaining offsets, malformed-line handling and cancellation', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-sidecar-progress-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'first.jsonl'), second = path.join(dir, 'second.jsonl'), output = path.join(dir, 'out.jsonl');
  await fsp.writeFile(first, Array.from({ length: 1000 }, (_, i) => JSON.stringify({ time: i / 100, text: '中文🙂' })).join('\n') + '\nmalformed\n');
  await fsp.writeFile(second, JSON.stringify({ videoTime: 1.25, text: 'second' }) + '\n');
  const segments = [{ danmakuPath: first, durationSec: 10 }, { danmakuPath: path.join(dir, 'missing'), durationSec: 2 },
    { danmakuPath: second, durationSec: 1 }];
  const samples = [];
  await mergeDanmakuFiles(segments, output, { onProgress: p => samples.push(p) });
  const events = (await fsp.readFile(output, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.length, 1001); assert.equal(events[0].text, '中文🙂');
  assert.equal(events.at(-1).videoTime, 13.25); assert.equal(events.at(-1).time, 13.25);
  assert(samples.some(p => p.eventCount === 256 && p.completed > 0));
  assert.equal(samples.at(-1).completed, (await fsp.stat(first)).size + (await fsp.stat(second)).size);
  assert.equal(samples.at(-1).completed, samples.at(-1).total);
  const controller = new AbortController();
  await assert.rejects(mergeDanmakuFiles(segments, output, { signal: controller.signal,
    onProgress: p => { if (p.eventCount >= 256) controller.abort(new Error('cancel during merge')); } }), /cancel during merge/);
  assert.equal((await fsp.readFile(output, 'utf8')).trim().split('\n').length, 256);
});

test('avatar merging copies a captured duplicate only once, reports records and preserves fallback selection', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-avatar-progress-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.png'); await fsp.writeFile(file, 'avatar');
  const app = new LiveRecordService();
  const entry = { uid: 7, avatarUrl: 'https://i0.hdslb.com/a.png', filePath: file, status: 'captured' };
  app.readAvatarManifestFile = async () => ({ present: true, captureComplete: true,
    entries: [{ ...entry, filePath: '' }, entry, { ...entry, filePath: path.join(dir, 'not-needed.png') }] });
  const target = path.join(dir, 'out.avatars.json');
  const progress = [];
  await app.mergeAvatarManifests([{}, {}], target, { onProgress: p => progress.push(p) });
  const manifest = JSON.parse(await fsp.readFile(target, 'utf8'));
  assert.equal(manifest.entryCount, 1); assert.equal(manifest.totalBytes, 6);
  assert.equal((await fsp.readdir(path.join(dir, 'out.avatars'))).length, 1);
  assert.equal(await fsp.readFile(path.join(dir, manifest.entries[0].file), 'utf8'), 'avatar');
  assert.deepEqual(progress.at(-1), { completed: 1, total: 1, unit: 'items' });
  const controller = new AbortController();
  await assert.rejects(app.mergeAvatarManifests([{}, {}], path.join(dir, 'cancel.avatars.json'), {
    signal: controller.signal, onProgress: p => { if (p.completed >= 1) controller.abort(new Error('cancel avatars')); }
  }), /cancel avatars/);
  await assert.rejects(fsp.stat(path.join(dir, 'cancel.avatars')), { code: 'ENOENT' });
});

test('measurable preparation stages publish progress and stop on this job cancellation', async () => {
  const app = new LiveRecordService(); app.markRoomDirty = () => {};
  const room = { id: 'room', mergeProgress: { id: 'job', mergeGroup: 'group', status: 'running', workStartedAt: 1 } };
  app.rooms.set(room.id, room);
  await assert.rejects(app.runMergePreparationStage(room, room.mergeProgress, '正在合并弹幕记录', async options => {
    options.onProgress({ completed: 5, total: 10, unit: 'bytes', eventCount: 2 });
    assert.equal(room.mergeProgress.phasePercent, 50);
    app.mergeCancelRequests.add(app.getMergeRetryKey(room.id, 'group'));
    options.onProgress({ completed: 6, total: 10, unit: 'bytes' });
  }), { code: 'MEDIA_JOB_CANCELLED' });
});

test('avatar retries reuse published files and cancellation cannot remove the prior set or unrelated files', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-avatar-retry-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const app = new LiveRecordService();
  const source = path.join(dir, 'input.avatars.json');
  const target = path.join(dir, 'merged.avatars.json');
  const avatars = path.join(dir, 'merged.avatars');
  const input = path.join(dir, 'input.avatars', 'avatar.png');
  await fsp.mkdir(path.dirname(input));
  await fsp.writeFile(input, 'old-pixels');
  await fsp.writeFile(source, JSON.stringify({ captureComplete: true, entries: [
    { uid: 42, file: 'input.avatars/avatar.png', status: 'captured' }
  ] }));
  const segments = [{ avatarManifestPath: source }];
  await app.mergeAvatarManifests(segments, target);
  const original = await app.readAvatarManifestFile(target);
  const originalPath = original.entries[0].filePath;
  await fsp.writeFile(path.join(avatars, 'user.txt'), 'keep');
  const before = (await fsp.readdir(avatars)).sort();
  await app.mergeAvatarManifests(segments, target);
  assert.deepEqual((await fsp.readdir(avatars)).sort(), before);
  const originalManifest = await fsp.readFile(target);
  await fsp.writeFile(input, 'new-pixels');
  const controller = new AbortController();
  await assert.rejects(app.mergeAvatarManifests(segments, target, {
    signal: controller.signal, onProgress: p => { if (p.completed) controller.abort(new Error('cancel retry')); }
  }), /cancel retry/);
  assert.deepEqual((await fsp.readdir(avatars)).sort(), before);
  assert.deepEqual(await fsp.readFile(target), originalManifest);
  await app.mergeAvatarManifests(segments, target);
  const current = await app.readAvatarManifestFile(target);
  assert.equal(await fsp.readFile(current.entries[0].filePath, 'utf8'), 'new-pixels');
  assert.equal(await fsp.readFile(originalPath, 'utf8'), 'old-pixels');
  assert.equal(await fsp.readFile(path.join(avatars, 'user.txt'), 'utf8'), 'keep');
});
