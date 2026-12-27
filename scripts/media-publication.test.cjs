'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const { atomicReplaceFile, publishMediaFiles, mediaSourceSnapshot } = require('../src/server/recording/media-safety.cjs');

async function fixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-publication-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'completed.mp4'), output = path.join(dir, 'output.mp4');
  await fsp.writeFile(source, 'verified new movie');
  await fsp.writeFile(output, 'previous movie');
  const stat = fsp.stat.bind(fsp);
  t.mock.method(fsp, 'stat', async name => {
    const value = await stat(name);
    if (name === source) value.dev += 1; // Exercise the real stream copy across devices.
    return value;
  });
  return { dir, source, output };
}
test('cross-device publication commits only the complete copy and removes local source', async t => {
  const { dir, source, output } = await fixture(t);
  await atomicReplaceFile(source, output);
  assert.equal(await fsp.readFile(output, 'utf8'), 'verified new movie');
  assert.deepEqual(await fsp.readdir(dir), ['output.mp4']);
});
test('share write failure preserves the old output and the verified local movie', async t => {
  const { dir, source, output } = await fixture(t);
  t.mock.method(fs, 'createWriteStream', () => new Writable({ write(_chunk, _encoding, callback) {
    callback(Object.assign(new Error('share write denied'), { code: 'EACCES' }));
  } }));
  await assert.rejects(atomicReplaceFile(source, output), error => error.code === 'EACCES');
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
  assert.deepEqual((await fsp.readdir(dir)).sort(), ['completed.mp4', 'output.mp4']);
});
test('cancellation after the copy leaves the old output untouched', async t => {
  const { dir, source, output } = await fixture(t);
  let checks = 0;
  await assert.rejects(atomicReplaceFile(source, output, { isCancelled: () => ++checks > 1 }), error => error.code === 'BR2K_MEDIA_CANCELLED');
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
  assert.equal((await fsp.readdir(dir)).length, 2);
});
test('failed commit restores the old output after it was moved to backup', async t => {
  const { source, output } = await fixture(t);
  const rename = fsp.rename.bind(fsp);
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (String(from).includes('.publishing-')) throw Object.assign(new Error('share rename denied'), { code: 'EACCES' });
    return rename(from, to);
  });
  await assert.rejects(atomicReplaceFile(source, output), error => error.code === 'EACCES');
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
});

test('a failed final video rename restores every published sidecar and the verified staged files', async t => {
  const { dir, source, output } = await fixture(t);
  const entries = ['events.jsonl', 'style.css', 'avatars.json'].map(name => ({
    temporaryPath: path.join(dir, name + '.new'), outputPath: path.join(dir, name)
  }));
  for (const { temporaryPath, outputPath } of entries) {
    await fsp.writeFile(temporaryPath, 'new ' + path.basename(outputPath));
    if (!outputPath.endsWith('.css')) await fsp.writeFile(outputPath, 'old ' + path.basename(outputPath));
  }
  const before = (await fsp.readdir(dir)).sort();
  const rename = fsp.rename.bind(fsp);
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === output && from.includes('.publishing-')) {
      assert.equal(await fsp.readFile(entries[1].outputPath, 'utf8'), 'new style.css');
      throw Object.assign(new Error('share rename denied'), { code: 'EACCES' });
    }
    return rename(from, to);
  });
  await assert.rejects(publishMediaFiles([...entries, { temporaryPath: source, outputPath: output }]), { code: 'EACCES' });
  assert.deepEqual((await fsp.readdir(dir)).sort(), before);
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
  for (const { temporaryPath, outputPath } of entries) {
    assert.equal(await fsp.readFile(temporaryPath, 'utf8'), 'new ' + path.basename(outputPath));
    if (!outputPath.endsWith('.css')) assert.equal(await fsp.readFile(outputPath, 'utf8'), 'old ' + path.basename(outputPath));
  }
});

test('publication rejects duplicate or overlapping destination paths before any move', async t => {
  const { dir, source, output } = await fixture(t);
  const other = path.join(dir, 'other');
  const first = { temporaryPath: source, outputPath: output };
  for (const second of [{ temporaryPath: other, outputPath: output }, { temporaryPath: output, outputPath: other }]) {
    await assert.rejects(publishMediaFiles([first, second]), /互不重复/);
  }
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
});

test('a changed input blocks publication after cross-device staging and before any old output moves', async t => {
  const { dir, source, output } = await fixture(t);
  const original = path.join(dir, 'original.clean.mp4');
  await fsp.writeFile(original, 'source at job submission');
  const snapshot = mediaSourceSnapshot(original, await fsp.stat(original));
  await fsp.appendFile(original, ' changed');
  await assert.rejects(atomicReplaceFile(source, output, { sources: [snapshot] }), { code: 'BR2K_MEDIA_SOURCE_CHANGED' });
  assert.equal(await fsp.readFile(output, 'utf8'), 'previous movie');
  assert.equal(await fsp.readFile(source, 'utf8'), 'verified new movie');
  assert.equal((await fsp.readdir(dir)).length, 3);
});

test('cancellation between staging the previous output and committing a local replacement restores the previous output', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-publish-cancel-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'staged.mp4'), output = path.join(dir, 'output.mp4');
  await fsp.writeFile(source, 'new');
  await fsp.writeFile(output, 'old');
  let cancelled = false;
  const rename = fsp.rename.bind(fsp);
  t.mock.method(fsp, 'rename', async (from, to) => {
    await rename(from, to);
    if (from === output) cancelled = true;
  });
  await assert.rejects(atomicReplaceFile(source, output, { isCancelled: () => cancelled }), { code: 'BR2K_MEDIA_CANCELLED' });
  assert.equal(await fsp.readFile(output, 'utf8'), 'old');
  assert.equal(await fsp.readFile(source, 'utf8'), 'new');
  assert.deepEqual((await fsp.readdir(dir)).sort(), ['output.mp4', 'staged.mp4']);
});
