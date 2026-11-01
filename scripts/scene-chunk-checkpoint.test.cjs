'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { openSceneChunkCheckpoint } = require('../src/server/danmaku/scene-chunk-checkpoint.cjs');

test('incremental identity matches existing JSON checkpoint bytes', async t => {
  const opts = await fixture(t), stat = await fs.stat(opts.cleanPath);
  opts.graph.objects = [{ type: 'Text', props: { text: '中文😀', omitted: undefined } }, null];
  const identity = { revision: 2, cleanPath: opts.cleanPath, sourceSize: stat.size, sourceMtimeMs: stat.mtimeMs,
    finalOutputPath: opts.finalOutputPath, settings: opts.settings, canvas: opts.graph.canvas,
    timeline: opts.graph.timeline, objects: opts.graph.objects, assets: [] };
  const expected = require('node:crypto').createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  assert.equal(path.basename((await openSceneChunkCheckpoint(opts)).directory), expected);
});

test('a graph larger than V8 single-string capacity can open a checkpoint', async t => {
  const opts = await fixture(t);
  const object = { type: 'Text', props: { text: 'x'.repeat(8192) } };
  const count = Math.ceil(require('node:buffer').constants.MAX_STRING_LENGTH / JSON.stringify(object).length) + 1;
  opts.graph.objects = Array(count).fill(object);
  const checkpoint = await openSceneChunkCheckpoint(opts);
  assert.equal(checkpoint.chunks.length, 0);
  assert.equal(JSON.parse(await fs.readFile(checkpoint.manifestPath, 'utf8')).key, path.basename(checkpoint.directory));
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-checkpoint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cleanPath = path.join(dir, 'source.mp4');
  await fs.writeFile(cleanPath, Buffer.alloc(2048));
  return { root: path.join(dir, 'cache'), cleanPath, finalOutputPath: path.join(dir, 'final.mp4'),
    graph: { canvas: { width: 640, height: 360 }, timeline: { start: 0, end: 30 }, assets: [], objects: [] },
    settings: { codec: 'hevc_nvv4l2', crf: 23 } };
}

test('equal-size corruption rejects that window while preserving independently verified later windows', async t => {
  const opts = await fixture(t), cache = await openSceneChunkCheckpoint(opts);
  for (let index = 0; index < 3; index++) {
    const file = path.join(cache.directory, `scene-chunk-000${index}.mkv`);
    await fs.writeFile(file, Buffer.alloc(2048, index));
    await cache.append(file, 10);
  }
  await fs.writeFile(cache.chunks[1].path, Buffer.alloc(2048, 9));
  const resumed = await openSceneChunkCheckpoint(opts);
  assert.equal(resumed.chunks.length, 1);
  assert.equal(resumed.chunks[0].duration, 10);
  assert.equal(resumed.pendingChunks.length, 1);
  assert.equal(resumed.pendingChunks[0].start, 20);
  assert.equal((await resumed.reusableAt(20)).path, cache.chunks[2].path);
  assert.equal(await resumed.reusableAt(10), null);
});

test('lost shared prefix preserves a local later window across multiple restarts without filename collisions', async t => {
  const opts = await fixture(t), cache = await openSceneChunkCheckpoint(opts);
  const shared = path.join(path.dirname(opts.finalOutputPath), '.br2k-export-media-test');
  await fs.mkdir(shared);
  for (let index = 0; index < 3; index++) {
    const file = path.join(index < 2 ? shared : cache.directory, `scene-chunk-000${index}.mkv`);
    await fs.writeFile(file, Buffer.alloc(2048, index)); await cache.append(file, 10);
  }
  await fs.rm(shared, { recursive: true });
  const summary = await cache.reconcile();
  assert.equal(summary.chunkCount, 1); assert.equal(summary.completedSeconds, 10);
  assert.equal(summary.contiguousSeconds, 0); assert.equal(summary.missingWindows, true);
  const resumed = await openSceneChunkCheckpoint(opts);
  assert.equal(resumed.chunks.length, 0); assert.equal(resumed.pendingChunks[0].start, 20);
  const first = path.join(resumed.directory, resumed.allocateFileName());
  assert.notEqual(first, resumed.pendingChunks[0].chunk.path);
  await fs.writeFile(first, Buffer.alloc(2048, 7)); await resumed.append(first, 20);
  const retained = await resumed.reusableAt(20);
  await resumed.append(retained.path, retained.duration, retained.sha256);
  const reopened = await openSceneChunkCheckpoint(opts);
  assert.equal(reopened.chunks.length, 2); assert.equal(reopened.pendingChunks.length, 0);
  assert.equal((await reopened.reconcile()).completedSeconds, 30);
});

test('later-window corruption is rechecked before reuse and cannot escape recovery paths', async t => {
  const opts = await fixture(t), cache = await openSceneChunkCheckpoint(opts);
  for (let index = 0; index < 2; index++) {
    const file = path.join(cache.directory, `scene-chunk-000${index}.mkv`);
    await fs.writeFile(file, Buffer.alloc(2048, index)); await cache.append(file, 10);
  }
  await fs.rm(cache.chunks[0].path);
  const resumed = await openSceneChunkCheckpoint(opts);
  await fs.writeFile(resumed.pendingChunks[0].chunk.path, Buffer.alloc(2048, 9));
  assert.equal(await resumed.reusableAt(10), null);
  assert.equal(resumed.pendingChunks.length, 0);
});

test('source, render settings and assets bind the checkpoint identity', async t => {
  const opts = await fixture(t);
  const asset = path.join(path.dirname(opts.cleanPath), 'emoji.png');
  await fs.writeFile(asset, 'initial asset');
  opts.graph.assets = [{ id: 'emoji', type: 'emoji', path: asset }];
  const first = await openSceneChunkCheckpoint(opts);
  const altered = await openSceneChunkCheckpoint({ ...opts, settings: { ...opts.settings, crf: 24 } });
  assert.notEqual(altered.directory, first.directory);
  await fs.writeFile(opts.cleanPath, Buffer.alloc(4096));
  const changedSource = await openSceneChunkCheckpoint(opts);
  assert.notEqual(changedSource.directory, first.directory);
  await fs.writeFile(asset, 'changed emoji asset');
  assert.notEqual((await openSceneChunkCheckpoint(opts)).directory, changedSource.directory);
});

test('recreated built-in emoji keep checkpoint identity while changed pixels invalidate it', async t => {
  const opts = await fixture(t);
  const png = path.join(path.dirname(opts.cleanPath), 'unicode.png');
  await fs.writeFile(png, 'built-in-pixels');
  opts.graph.assets = [{ id: 'emoji', type: 'emoji', key: 'unicode:1f600', path: png }];
  const first = await openSceneChunkCheckpoint(opts);
  await fs.utimes(png, new Date(0), new Date(0));
  assert.equal((await openSceneChunkCheckpoint(opts)).directory, first.directory);
  await fs.writeFile(png, 'altered-pixels!');
  assert.notEqual((await openSceneChunkCheckpoint(opts)).directory, first.directory);
});

test('cancellation cannot pass chunk hash verification and manifest paths cannot escape the work directories', async t => {
  const opts = await fixture(t), cache = await openSceneChunkCheckpoint(opts);
  const file = path.join(cache.directory, 'scene-chunk-0000.mkv');
  await fs.writeFile(file, Buffer.alloc(2048)); await cache.append(file, 10);
  await assert.rejects(openSceneChunkCheckpoint({ ...opts, isCancelled: () => true }), { code: 'BR2K_MEDIA_CANCELLED' });
  await assert.rejects(cache.append(opts.cleanPath, 10), /可恢复工作目录/);
  const saved = JSON.parse(await fs.readFile(cache.manifestPath, 'utf8'));
  saved.chunks[0].path = opts.cleanPath;
  await fs.writeFile(cache.manifestPath, JSON.stringify(saved));
  assert.equal((await openSceneChunkCheckpoint(opts)).chunks.length, 0);
  assert.equal((await fs.stat(opts.cleanPath)).size, 2048);
});
