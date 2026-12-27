const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { assertDiskSpace, selectSceneMediaWorkspace, selectMergeMediaWorkspace, atomicReplaceFile, planLocalSceneChunk } = require('../src/server/recording/media-safety.cjs');
const GiB = 1024 ** 3;

test('a dotted directory is checked on its own volume and a new extensionless file on its parent', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-path-kind-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mount = path.join(root, 'recordings.2026');
  await fs.mkdir(mount);
  t.mock.method(fs, 'statfs', async dir => ({
    bavail: dir === mount ? GiB : 50 * GiB, bsize: 1, blocks: 100 * GiB
  }));
  for (const target of [mount, path.join(mount, 'capture')]) {
    await assert.rejects(assertDiskSpace(target), { code: 'BR2K_DISK_SPACE_INSUFFICIENT', targetPath: mount });
  }
});

test('concurrent publications to one sidecar are serialized and failures do not poison later writes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-publish-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'avatars.json');
  await fs.writeFile(output, 'original');
  const files = Array.from({ length: 12 }, (_, i) => path.join(root, `temp-${i}`));
  await Promise.all(files.map((file, i) => fs.writeFile(file, `complete-${i}`)));
  const failed = atomicReplaceFile(path.join(root, 'missing'), output);
  const writes = files.map(file => atomicReplaceFile(file, output));
  await assert.rejects(failed, { code: 'ENOENT' });
  await Promise.all(writes);
  assert.equal(await fs.readFile(output, 'utf8'), 'complete-11');
  assert.deepEqual(await fs.readdir(root), ['avatars.json']);
});

test('native chunks shrink to local capacity without consuming the disk reserve', async t => {
  const { cache } = await volumes(t, 3 * GiB);
  const seconds = await planLocalSceneChunk(cache, 1800, 25_000_000);
  assert(seconds >= 10 && seconds < 1800);
  assert(seconds * 25_000_000 / 8 * 1.25 + 256 * 1024 ** 2 + 2 * GiB <= 3 * GiB);
});

test('no native window starts when the local disk cannot fit ten seconds plus reserve', async t => {
  const { cache } = await volumes(t, 2 * GiB);
  await assert.rejects(planLocalSceneChunk(cache, 1800, 25_000_000), { code: 'BR2K_DISK_SPACE_INSUFFICIENT' });
});

async function volumes(t, localFree = 30 * GiB, remoteFree = 1000 * GiB, sameVolume = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'br2k-storage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache'), destination = path.join(root, 'destination');
  await fs.mkdir(cache); await fs.mkdir(destination);
  const output = path.join(destination, 'output.mp4');
  const originalStat = fs.stat.bind(fs);
  t.mock.method(fs, 'statfs', async dir => {
    const free = String(dir).startsWith(destination) ? remoteFree : localFree;
    return { bavail: free / 4096, bsize: 4096, blocks: 2000 * GiB / 4096 };
  });
  t.mock.method(fs, 'stat', async name => {
    const value = await originalStat(name);
    value.dev = sameVolume ? 1 : String(name).startsWith(destination) ? 2 : 1;
    return value;
  });
  return { root, cache, destination, output };
}

test('long export stages media on another output filesystem when local storage cannot hold both copies', async t => {
  const { cache, destination, output } = await volumes(t);
  const workspace = await selectSceneMediaWorkspace(output, cache, { mediaPeakBytes: 40 * GiB,
    outputBytes: 20 * GiB, scratchBytes: GiB, allowDestinationMedia: true });
  assert.equal(workspace.separateMediaDirectory, true);
  assert.equal(path.dirname(workspace.mediaDirectory), destination);
  assert.match(workspace.localSpaceError, /30.00 GiB.*41.00 GiB.*2.00 GiB.*43.00 GiB/);
  const temporary = path.join(workspace.mediaDirectory, 'completed.mp4');
  await fs.writeFile(temporary, 'verified export'); await fs.writeFile(output, 'old video');
  await atomicReplaceFile(temporary, output);
  assert.equal(await fs.readFile(output, 'utf8'), 'verified export');
  await assert.rejects(fs.stat(temporary), { code: 'ENOENT' });
});

test('short export retains local intermediates when sufficient space is available', async t => {
  const { cache, output } = await volumes(t);
  const workspace = await selectSceneMediaWorkspace(output, cache, { mediaPeakBytes: GiB,
    outputBytes: GiB / 2, scratchBytes: GiB, allowDestinationMedia: true });
  assert.deepEqual(workspace, { mediaDirectory: cache, separateMediaDirectory: false });
});

test('cross-spec merge uses output disk when its 35.77 GiB peak exceeds the local 32.83 GiB', async t => {
  const { cache, destination, output } = await volumes(t, 32.83 * GiB, 1600 * GiB);
  const workspace = await selectMergeMediaWorkspace(output, { estimatedBytes: 35.77 * GiB, localDirectory: cache });
  assert.equal(path.dirname(workspace.mediaDirectory), destination);
  assert.match(path.basename(workspace.mediaDirectory), /^\.br2k-merge-media-/);
  assert.match(workspace.localSpaceError, /32.83 GiB.*35.77 GiB.*37.77 GiB/);
  const temporary = path.join(workspace.mediaDirectory, 'completed.mp4');
  await fs.writeFile(temporary, 'validated merge');
  await atomicReplaceFile(temporary, output);
  assert.equal(await fs.readFile(output, 'utf8'), 'validated merge');
});

test('merge retains a local publish workspace when both disks have enough space', async t => {
  const { cache, output } = await volumes(t, 60 * GiB);
  const workspace = await selectMergeMediaWorkspace(output, { estimatedBytes: 35.77 * GiB, localDirectory: cache });
  assert.equal(path.dirname(workspace.mediaDirectory), cache);
  assert.equal(workspace.localSpaceError, '');
});

test('merge cannot bypass protection by staging on the same or an insufficient output filesystem', async t => {
  const { cache, output } = await volumes(t, 32.83 * GiB, 36 * GiB);
  await assert.rejects(selectMergeMediaWorkspace(output, { estimatedBytes: 35.77 * GiB, localDirectory: cache }),
    { code: 'BR2K_DISK_SPACE_INSUFFICIENT' });
});

test('moving within the same volume cannot bypass the disk protection', async t => {
  const { cache, output } = await volumes(t, 30 * GiB, 1000 * GiB, true);
  await assert.rejects(selectSceneMediaWorkspace(output, cache, { mediaPeakBytes: 40 * GiB,
    outputBytes: 20 * GiB, scratchBytes: GiB, allowDestinationMedia: true }), error =>
    error.code === 'BR2K_DISK_SPACE_INSUFFICIENT' && error.targetPath === cache);
});

test('destination staging still protects local scratch and destination peak usage', async t => {
  const { cache, output } = await volumes(t, 2 * GiB, 1000 * GiB);
  await assert.rejects(selectSceneMediaWorkspace(output, cache, { mediaPeakBytes: 40 * GiB,
    outputBytes: 20 * GiB, scratchBytes: GiB, allowDestinationMedia: true }), { code: 'BR2K_DISK_SPACE_INSUFFICIENT' });
});

test('insufficient output space reports the actual path, estimate and reserve', async t => {
  const { destination, output } = await volumes(t, 30 * GiB, 25 * GiB);
  await assert.rejects(assertDiskSpace(output, { estimatedBytes: 30 * GiB }), error => {
    assert.equal(error.targetPath, destination); assert.equal(error.requiredBytes, 32 * GiB);
    assert.match(error.message, /25.00 GiB.*30.00 GiB.*2.00 GiB.*32.00 GiB/);
    return error.code === 'BR2K_DISK_SPACE_INSUFFICIENT';
  });
});

test('unsupported render paths and unrelated I/O errors cannot silently switch workspaces', async t => {
  const { cache, output } = await volumes(t);
  await assert.rejects(selectSceneMediaWorkspace(output, cache, { mediaPeakBytes: 40 * GiB,
    outputBytes: 20 * GiB, scratchBytes: GiB, allowDestinationMedia: false }), { code: 'BR2K_DISK_SPACE_INSUFFICIENT' });
  t.mock.method(fs, 'statfs', async () => { throw Object.assign(new Error('read denied'), { code: 'EACCES' }); });
  await assert.rejects(selectSceneMediaWorkspace(output, cache, { allowDestinationMedia: true }), { code: 'EACCES' });
});
