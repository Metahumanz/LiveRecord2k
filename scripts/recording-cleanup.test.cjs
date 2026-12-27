const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LiveRecordService } = require('../src/server/app/service.cjs');
const { discoverRecordingFiles } = require('../src/server/shared/helpers.cjs');

function createService(outputDir) {
  const service = new LiveRecordService();
  service.settings.outputDir = outputDir;
  service.log = () => {};
  service.emitState = () => {};
  service.saveStore = async () => {};
  return service;
}

async function fileExists(filePath) {
  return Boolean(await fsp.stat(filePath).catch(() => null));
}

async function writeRecordingFile(filePath) {
  await fsp.writeFile(filePath, 'recording-data');
}

async function writeLegacyMetadata(filePath, fields) {
  const stat = await fsp.stat(filePath);
  await fsp.writeFile(
    `${filePath}.metadata.json`,
    `${JSON.stringify({
      schemaVersion: 2,
      fileSize: stat.size,
      fileMtimeMs: stat.mtimeMs,
      durationSec: 0,
      eventCount: 0,
      ...fields
    })}\n`
  );
}

async function confirmMergedResidualCleanup(service) {
  const scan = await service.cleanupMergedSegmentResiduals();
  assert.ok(scan.scanId);
  assert.ok(Number(scan.fileCount) >= 0);
  return service.cleanupMergedSegmentResiduals({ confirm: true, scanId: scan.scanId });
}

test('avatar preparation exposes categorized fallback diagnostics without blocking export', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-avatar-diagnostics-'));
  try {
    const service = createService(outputDir);
    const reports = [];
    const layer = await service.prepareAvatarOverlayLayer(
      {
        panel: { left: 0, width: 80, height: 180 },
        entries: [{ uid: 0, avatarUrl: '', size: 32, segments: [{ start: 0, end: 1, x1: 0, x2: 0, y1: 0, y2: 0 }] }]
      },
      {
        assPath: path.join(outputDir, 'subtitle.ass'),
        recording: { cleanPath: path.join(outputDir, 'source.clean.mp4') },
        onDiagnostics: (diagnostics) => reports.push(diagnostics)
      }
    );
    assert.equal(layer, null);
    const diagnostics = reports.at(-1);
    assert.equal(diagnostics.requested, 1);
    assert.equal(diagnostics.prepared, 0);
    assert.equal(diagnostics.fallback, 1);
    assert.equal(diagnostics.noAvatarSource, 1);
    assert.equal(diagnostics.downloadFailed, 0);
    assert.equal(diagnostics.firstError.stage, 'source');
    assert.match(diagnostics.firstError.stderr, /没有可用头像地址/);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('avatar preparation distinguishes download and image-decode failures', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-avatar-diagnostic-kinds-'));
  const avatarPlan = {
    panel: { left: 0, width: 80, height: 180 },
    entries: [{ uid: 42, avatarUrl: 'https://i0.hdslb.com/bfs/face/member/noface.jpg', size: 32, segments: [{ start: 0, end: 1, x1: 0, x2: 0, y1: 0, y2: 0 }] }]
  };
  const options = { assPath: path.join(outputDir, 'subtitle.ass'), recording: { cleanPath: path.join(outputDir, 'source.clean.mp4') } };
  try {
    const downloadService = createService(outputDir);
    downloadService.fetchAvatarImageAsset = async () => {
      throw new Error('HTTP 503 avatar upstream');
    };
    let downloadDiagnostics = null;
    await downloadService.prepareAvatarOverlayLayer(avatarPlan, { ...options, onDiagnostics: (value) => { downloadDiagnostics = value; } });
    assert.equal(downloadDiagnostics.downloadFailed, 1);
    assert.equal(downloadDiagnostics.decodeFailed, 0);
    assert.equal(downloadDiagnostics.firstError.stage, 'download');
    assert.match(downloadDiagnostics.firstError.stderr, /HTTP 503/);

    const decodeService = createService(outputDir);
    decodeService.ffmpegPath = process.execPath;
    decodeService.fetchAvatarImageAsset = async () => ({ body: Buffer.from('not an image'), contentType: 'image/png' });
    let decodeDiagnostics = null;
    await decodeService.prepareAvatarOverlayLayer(avatarPlan, { ...options, onDiagnostics: (value) => { decodeDiagnostics = value; } });
    assert.equal(decodeDiagnostics.downloadFailed, 0);
    assert.equal(decodeDiagnostics.decodeFailed, 1);
    assert.equal(decodeDiagnostics.firstError.stage, 'decode');
    assert.ok(decodeDiagnostics.firstError.stderr.length > 0);

    const cropService = createService(outputDir);
    cropService.fetchAvatarImageAsset = async () => ({ body: Buffer.from('synthetic image'), contentType: 'image/png' });
    let cropCalls = 0;
    let cropDiagnostics = null;
    await cropService.prepareAvatarOverlayLayer(avatarPlan, {
      ...options,
      runAvatarProcess: async () => {
        cropCalls += 1;
        return cropCalls === 1
          ? { status: 0, timedOut: false, stderr: '' }
          : { status: 1, timedOut: false, stderr: 'synthetic crop stderr' };
      },
      onDiagnostics: (value) => { cropDiagnostics = value; }
    });
    assert.equal(cropDiagnostics.downloadFailed, 0);
    assert.equal(cropDiagnostics.decodeFailed, 0);
    assert.equal(cropDiagnostics.cropFailed, 1);
    assert.equal(cropDiagnostics.firstError.stage, 'crop');
    assert.match(cropDiagnostics.firstError.stderr, /synthetic crop stderr/);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('merged recording metadata preserves cleanup lineage across a library refresh', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-metadata-'));
  const sourceOne = path.join(outputDir, 'session-part-1.clean.mp4');
  const sourceTwo = path.join(outputDir, 'session-part-2.clean.mp4');
  const mergedPath = path.join(outputDir, 'session.merged.mp4');
  try {
    await Promise.all([writeRecordingFile(sourceOne), writeRecordingFile(sourceTwo), writeRecordingFile(mergedPath)]);
    const writer = createService(outputDir);
    const merged = writer.normalizeRecording({
      cleanPath: mergedPath,
      mergeGroup: 'session-group',
      mergeOutputPath: mergedPath,
      segmentReason: 'merged',
      mergedFrom: [sourceOne, sourceTwo],
      cleanupId: 'cleanup-metadata'
    });
    await writer.writeRecordingMetadata(merged);

    const metadata = JSON.parse(await fsp.readFile(`${mergedPath}.metadata.json`, 'utf8'));
    assert.deepEqual(metadata.mergedFrom.sort(), [path.basename(sourceOne), path.basename(sourceTwo)].sort());
    assert.equal(metadata.mergeOutputPath, path.basename(mergedPath));
    assert.equal(metadata.cleanupId, 'cleanup-metadata');

    const discovered = await discoverRecordingFiles(outputDir, { concurrency: 1 });
    const restored = discovered.find((recording) => recording.cleanPath === mergedPath);
    assert.ok(restored);
    assert.deepEqual(restored.mergedFrom.sort(), [sourceOne, sourceTwo].sort());
    assert.equal(restored.mergeOutputPath, mergedPath);
    assert.equal(restored.cleanupId, 'cleanup-metadata');

    const cleaner = createService(outputDir);
    cleaner.recordings = discovered.map((recording) => cleaner.normalizeRecording(recording)).filter(Boolean);
    const scan = await cleaner.cleanupMergedSegmentResiduals();
    assert.ok(scan.scanId);
    assert.ok(scan.fileCount >= 2);
    assert.equal(await fileExists(sourceOne), true);
    await cleaner.cleanupMergedSegmentResiduals({ confirm: true, scanId: scan.scanId });

    assert.equal(await fileExists(sourceOne), false);
    assert.equal(await fileExists(sourceTwo), false);
    assert.equal(await fileExists(mergedPath), true);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('merged metadata retains sources from sibling sessions within the same room', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cross-session-metadata-'));
  const firstDir = path.join(outputDir, 'room-a', 'session-a');
  const secondDir = path.join(outputDir, 'room-a', 'session-b');
  const unrelatedDir = path.join(outputDir, 'room-b', 'session-c');
  const sourceOne = path.join(firstDir, 'one.merged.mp4');
  const sourceTwo = path.join(secondDir, 'two.merged.mp4');
  const unrelated = path.join(unrelatedDir, 'other.merged.mp4');
  const mergedPath = path.join(firstDir, 'combined.merged.mp4');
  try {
    await Promise.all([fsp.mkdir(firstDir, { recursive: true }), fsp.mkdir(secondDir, { recursive: true }),
      fsp.mkdir(unrelatedDir, { recursive: true })]);
    await Promise.all([sourceOne, sourceTwo, unrelated, mergedPath].map(writeRecordingFile));
    const service = createService(outputDir);
    await service.writeRecordingMetadata(service.normalizeRecording({ cleanPath: mergedPath,
      segmentReason: 'merged', mergedFrom: [sourceOne, sourceTwo, unrelated] }));
    const metadata = JSON.parse(await fsp.readFile(`${mergedPath}.metadata.json`, 'utf8'));
    assert.deepEqual(metadata.mergedFrom.sort(), [path.basename(sourceOne), '../session-b/' + path.basename(sourceTwo)].sort());
    const discovered = await discoverRecordingFiles(outputDir, { concurrency: 1 });
    const restored = discovered.find(recording => recording.cleanPath === mergedPath);
    assert.deepEqual(restored.mergedFrom.sort(), [sourceOne, sourceTwo].sort());
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('manual cleanup processes persisted pending cleanup tasks without recording-library lineage', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-pending-'));
  const sourcePath = path.join(outputDir, 'session-part.clean.mp4');
  const mergedPath = path.join(outputDir, 'session.merged.mp4');
  try {
    await Promise.all([writeRecordingFile(sourcePath), writeRecordingFile(mergedPath)]);
    const service = createService(outputDir);
    const cleanupId = 'pending-cleanup';
    const mergedRecording = service.normalizeRecording({
      cleanPath: mergedPath,
      mergeGroup: 'pending-group',
      mergeOutputPath: mergedPath,
      segmentReason: 'merged',
      cleanupId
    });
    service.pendingSegmentCleanups.set(cleanupId, {
      cleanupId,
      roomId: 'room-1',
      status: 'pending',
      segments: [service.normalizeRecording({ cleanPath: sourcePath })],
      mergedRecording
    });

    await confirmMergedResidualCleanup(service);

    assert.equal(await fileExists(sourcePath), false);
    assert.equal(await fileExists(mergedPath), true);
    assert.equal(service.pendingSegmentCleanups.has(cleanupId), false);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('automatic cleanup retry drains pending tasks while retaining original source inputs', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-retry-'));
  const room = { id: 'room-retry', title: 'Retry', anchor: 'test', burning: false };
  try {
    const service = createService(outputDir);
    for (const suffix of ['one', 'two']) {
      const sourcePath = path.join(outputDir, `${suffix}-part.clean.mp4`);
      const mergedPath = path.join(outputDir, `${suffix}.merged.mp4`);
      const cleanupId = `retry-${suffix}`;
      await Promise.all([writeRecordingFile(sourcePath), writeRecordingFile(mergedPath)]);
      service.pendingSegmentCleanups.set(cleanupId, {
        cleanupId,
        roomId: room.id,
        status: 'pending',
        segments: [service.normalizeRecording({ cleanPath: sourcePath })],
        mergedRecording: service.normalizeRecording({
          cleanPath: mergedPath,
          mergeGroup: `retry-group-${suffix}`,
          mergeOutputPath: mergedPath,
          segmentReason: 'merged',
          cleanupId
        })
      });
    }

    await service.cleanupPendingSegmentCleanupsForRoom(room);

    assert.equal(await fileExists(path.join(outputDir, 'one-part.clean.mp4')), true);
    assert.equal(await fileExists(path.join(outputDir, 'two-part.clean.mp4')), true);
    assert.equal(service.pendingSegmentCleanups.size, 0);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('manual cleanup can safely reconstruct a legacy merge group that predates persisted mergedFrom', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-legacy-'));
  const sourceOne = path.join(outputDir, 'legacy-part-1.clean.mp4');
  const sourceTwo = path.join(outputDir, 'legacy-part-2.clean.mp4');
  const mergedPath = path.join(outputDir, 'legacy.merged.mp4');
  try {
    await Promise.all([writeRecordingFile(sourceOne), writeRecordingFile(sourceTwo), writeRecordingFile(mergedPath)]);
    await Promise.all([
      writeLegacyMetadata(sourceOne, { mergeGroup: 'legacy-group', mergeSequence: 0, segmentReason: 'initial' }),
      writeLegacyMetadata(sourceTwo, { mergeGroup: 'legacy-group', mergeSequence: 1, segmentReason: 'stream-eof' }),
      writeLegacyMetadata(mergedPath, { mergeGroup: 'legacy-group', mergeSequence: 0, segmentReason: 'merged' })
    ]);

    const discovered = await discoverRecordingFiles(outputDir, { concurrency: 1 });
    const cleaner = createService(outputDir);
    cleaner.recordings = discovered.map((recording) => cleaner.normalizeRecording(recording)).filter(Boolean);
    await confirmMergedResidualCleanup(cleaner);

    assert.equal(await fileExists(sourceOne), false);
    assert.equal(await fileExists(sourceTwo), false);
    assert.equal(await fileExists(mergedPath), true);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('manual cleanup removes orphaned source sidecars only when their metadata points to an existing merged output', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-orphan-sidecars-'));
  const sourcePath = path.join(outputDir, 'orphan.clean.mp4');
  const sourceCapturePath = path.join(outputDir, 'orphan.recording.mkv');
  const sourceDanmakuPath = path.join(outputDir, 'orphan.danmaku.jsonl');
  const sourceCssPath = path.join(outputDir, 'orphan.danmaku.css');
  const sourceAssPath = path.join(outputDir, 'orphan.danmaku.ass');
  const sourceFinalizingPath = path.join(outputDir, 'orphan.clean.finalizing.mp4');
  const legacyFinalizingPath = path.join(outputDir, 'orphan.finalizing.mp4');
  const mergedPath = path.join(outputDir, 'orphan.merged.mp4');
  const mergedDanmakuPath = path.join(outputDir, 'orphan.merged.danmaku.jsonl');
  const unrelatedPath = path.join(outputDir, 'unrelated.clean.mp4');
  const unrelatedDanmakuPath = path.join(outputDir, 'unrelated.danmaku.jsonl');
  try {
    await Promise.all([
      writeRecordingFile(sourcePath),
      writeRecordingFile(sourceCapturePath),
      writeRecordingFile(sourceDanmakuPath),
      writeRecordingFile(sourceCssPath),
      writeRecordingFile(sourceAssPath),
      writeRecordingFile(sourceFinalizingPath),
      writeRecordingFile(legacyFinalizingPath),
      writeRecordingFile(mergedPath),
      writeRecordingFile(mergedDanmakuPath),
      writeRecordingFile(unrelatedPath),
      writeRecordingFile(unrelatedDanmakuPath)
    ]);
    await Promise.all([
      writeLegacyMetadata(mergedPath, {
        mergeGroup: 'orphan-group',
        mergeOutputPath: path.basename(mergedPath),
        segmentReason: 'merged'
      }),
      writeLegacyMetadata(sourcePath, {
        status: 'completed',
        mergeGroup: 'orphan-group',
        mergeOutputPath: path.basename(mergedPath),
        segmentReason: 'stream-eof'
      }),
      writeLegacyMetadata(unrelatedPath, {
        status: 'completed',
        mergeGroup: 'orphan-group',
        mergeOutputPath: 'not-a-real-merged-output.merged.mp4',
        segmentReason: 'stream-eof'
      })
    ]);
    await Promise.all([fsp.rm(sourcePath), fsp.rm(unrelatedPath)]);

    const discovered = await discoverRecordingFiles(outputDir, { concurrency: 1 });
    assert.deepEqual(discovered.map((recording) => recording.cleanPath), [mergedPath]);
    const cleaner = createService(outputDir);
    cleaner.recordings = discovered.map((recording) => cleaner.normalizeRecording(recording)).filter(Boolean);
    await confirmMergedResidualCleanup(cleaner);

    for (const filePath of [
      `${sourcePath}.metadata.json`,
      sourceCapturePath,
      sourceDanmakuPath,
      sourceCssPath,
      sourceAssPath,
      sourceFinalizingPath,
      legacyFinalizingPath
    ]) {
      assert.equal(await fileExists(filePath), false, `expected stale source artifact to be deleted: ${path.basename(filePath)}`);
    }
    assert.equal(await fileExists(mergedPath), true);
    assert.equal(await fileExists(`${mergedPath}.metadata.json`), true);
    assert.equal(await fileExists(mergedDanmakuPath), true);
    assert.equal(await fileExists(`${unrelatedPath}.metadata.json`), true);
    assert.equal(await fileExists(unrelatedDanmakuPath), true);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('crash recovery removes only a zero-byte capture owned by an interrupted recording metadata file', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-cleanup-empty-capture-'));
  const cleanPath = path.join(outputDir, 'empty.clean.mp4');
  const capturePath = path.join(outputDir, 'empty.recording.mkv');
  const danmakuPath = path.join(outputDir, 'empty.danmaku.jsonl');
  const cssPath = path.join(outputDir, 'empty.danmaku.css');
  const assPath = path.join(outputDir, 'empty.danmaku.ass');
  const diagnosticsPath = path.join(outputDir, 'diagnostics.json');
  const unownedCapturePath = path.join(outputDir, 'unowned.recording.mkv');
  try {
    await Promise.all([
      fsp.writeFile(capturePath, ''),
      fsp.writeFile(danmakuPath, '{"videoTime":0}\n'),
      fsp.writeFile(cssPath, '/* danmaku */'),
      fsp.writeFile(assPath, '[Script Info]'),
      fsp.writeFile(diagnosticsPath, '{}\n'),
      fsp.writeFile(unownedCapturePath, '')
    ]);
    await fsp.writeFile(
      `${cleanPath}.metadata.json`,
      `${JSON.stringify({
        schemaVersion: 2,
        status: 'recording',
        cleanPath: path.basename(cleanPath),
        capturePath: path.basename(capturePath),
        danmakuPath: path.basename(danmakuPath)
      })}\n`
    );

    const service = createService(outputDir);
    const recovered = await service.recoverInterruptedRecordings();

    assert.deepEqual(recovered, []);
    for (const filePath of [capturePath, `${cleanPath}.metadata.json`, danmakuPath, cssPath, assPath]) {
      assert.equal(await fileExists(filePath), false, `expected owned empty artifact to be deleted: ${path.basename(filePath)}`);
    }
    assert.equal(await fileExists(diagnosticsPath), true, 'session diagnostics are not a disposable capture sidecar');
    assert.equal(await fileExists(unownedCapturePath), true, 'an unowned empty capture remains available for manual inspection');
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('source deletion setting is permanently disabled to retain original recording inputs', () => {
  const service = new LiveRecordService();
  const disabled = service.normalizeSettings({
    ...service.settings,
    autoBurnDanmaku: false,
    deleteSourceAfterBurn: true
  });
  const enabled = service.normalizeSettings({
    ...service.settings,
    autoBurnDanmaku: true,
    deleteSourceAfterBurn: true
  });

  assert.equal(disabled.deleteSourceAfterBurn, false);
  assert.equal(enabled.deleteSourceAfterBurn, false);
});

test('recovery ignores live and finalizing captures and never removes unrelated metadata targets', async (t) => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-recovery-ownership-'));
  t.after(() => fsp.rm(outputDir, { recursive: true, force: true }));
  const service = createService(outputDir);
  const other = path.join(outputDir, 'other.clean.mp4');
  await fsp.writeFile(other, 'unrelated video');
  const folder = path.join(outputDir, 'other-folder');
  await fsp.mkdir(folder);
  await fsp.writeFile(path.join(folder, 'file'), 'keep');
  for (const name of ['active', 'finishing', 'stopped']) {
    const capturePath = path.join(outputDir, name + '.recording.mkv');
    await fsp.writeFile(capturePath, '');
    await fsp.writeFile(path.join(outputDir, name + '.clean.mp4.metadata.json'), JSON.stringify({
      status: 'recording', capturePath: path.basename(capturePath), danmakuPath: path.basename(other),
      avatarManifestPath: path.basename(folder)
    }));
    if (name === 'active') service.recordingSessions.set('1', { capturePath });
    if (name === 'finishing') service.finalizingRecordings.add({ capturePath });
  }
  await service.recoverInterruptedRecordings();
  assert.equal(await fileExists(path.join(outputDir, 'active.recording.mkv')), true);
  assert.equal(await fileExists(path.join(outputDir, 'finishing.recording.mkv')), true);
  assert.equal(await fileExists(path.join(outputDir, 'stopped.recording.mkv')), false);
  assert.equal(await fsp.readFile(other, 'utf8'), 'unrelated video');
  assert.equal(await fsp.readFile(path.join(folder, 'file'), 'utf8'), 'keep');
});

test('real-avatar mode preserves legacy high quality by default and normalizes all three choices', () => {
  const service = new LiveRecordService();
  assert.equal(service.settings.burnAvatarMode, 'high');
  assert.equal(service.normalizeSettings({ ...service.settings, burnAvatarMode: 'off' }).burnAvatarMode, 'off');
  assert.equal(service.normalizeSettings({ ...service.settings, burnAvatarMode: 'limited' }).burnAvatarMode, 'limited');
  assert.equal(service.normalizeSettings({ ...service.settings, burnAvatarMode: 'high' }).burnAvatarMode, 'high');
  assert.equal(service.normalizeSettings({ ...service.settings, burnAvatarMode: 'unknown' }).burnAvatarMode, 'high');
});

test('zero-byte recovery removes only named snapshots and retains shared sibling media sidecars', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-empty-sidecars-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const service = createService(root);
  const cleanPath = path.join(root, 'clip.clean.mp4');
  const capturePath = path.join(root, 'clip.recording.mkv');
  const directory = path.join(root, 'clip.danmaku.avatars');
  const avatar = path.join(directory, 'uid-42-0123456789abcdef01234567.png');
  const unrelated = path.join(directory, 'user-file.txt');
  const events = path.join(root, 'clip.danmaku.jsonl');
  await fsp.mkdir(directory);
  await fsp.writeFile(avatar, 'recorded');
  await fsp.writeFile(unrelated, 'keep');
  await fsp.writeFile(directory + '.json', JSON.stringify({ entries: [
    { uid: 42, file: path.relative(root, avatar) }, { uid: 1, file: path.relative(root, unrelated) }
  ] }));
  await fsp.writeFile(capturePath, '');
  await service.cleanupEmptyCaptureArtifacts({ cleanPath, capturePath });
  assert.equal(await fileExists(avatar), false);
  assert.equal(await fsp.readFile(unrelated, 'utf8'), 'keep');
  await fsp.writeFile(capturePath, '');
  await fsp.writeFile(path.join(root, 'clip.clean.mkv'), 'other video');
  await fsp.writeFile(events, 'keep events');
  await service.cleanupEmptyCaptureArtifacts({ cleanPath, capturePath });
  assert.equal(await fsp.readFile(events, 'utf8'), 'keep events');
});

test('large avatar plans fall back from CUDA compositing without reducing the high-quality plan', () => {
  const service = new LiveRecordService();
  service.ffmpegCapabilities = { cudaAvatarComposite: true };
  service.settings.burnCodec = 'hevc_nvenc';
  const entries = (count) => ({ entries: Array.from({ length: count }, () => ({})) });

  assert.equal(service.shouldUseCudaAvatarComposite('hevc_nvenc', entries(48)), true);
  assert.equal(service.shouldUseCudaAvatarComposite('hevc_nvenc', entries(49)), false);
  assert.equal(service.shouldUseCudaAvatarComposite('hevc_nvv4l2', entries(1)), true);
  assert.equal(service.shouldUseCudaAvatarComposite('libx265', entries(1)), true);
});

test('a verified non-CUDA final-blend backend remains available for dense avatar plans', () => {
  const service = new LiveRecordService();
  service.ffmpegCapabilities = {
    avatarComposite: {
      value: 'vulkan',
      label: 'Vulkan 透明图层最终合成',
      mode: 'final-blend'
    },
    cudaAvatarComposite: false
  };
  const plan = { entries: Array.from({ length: 96 }, () => ({})) };

  assert.deepEqual(service.selectAvatarCompositeBackend(plan), service.ffmpegCapabilities.avatarComposite);
  assert.equal(service.shouldUseCudaAvatarComposite('libx265', plan), false);
  assert.match(
    service.getAvatarCompositeBackendLabel(
      { gpuComposite: true, gpuCompositeBackend: 'vulkan', compositeFps: 24, entries: [{}] },
      'high'
    ),
    /Vulkan.*CPU 24 fps/
  );
});

test('CUDA avatar composition failure retries the prebuilt CPU graph', async () => {
  const service = new LiveRecordService();
  const attempts = [];
  let cleanupCount = 0;
  let fallbackCount = 0;
  service.log = () => {};
  service.runFfmpegWithHardwareDecodeFallback = async ({ createArgs }) => {
    const next = createArgs('cuda');
    attempts.push(next);
    if (attempts.length === 1) {
      const error = new Error('ffmpeg 退出码 -22');
      error.ffmpegStderr = "[overlay_cuda] Can't overlay yuva420p on nv12";
      throw error;
    }
    return 'cuda';
  };

  const gpuLayer = {
    gpuComposite: true,
    filterScriptPath: 'C:/temp/avatar-layer.ffscript',
    cpuFilterScriptPath: 'C:/temp/avatar-layer.cpu.ffscript',
    entries: [{}]
  };
  const result = await service.runFfmpegWithCudaAvatarCompositeFallback({
    avatarLayer: gpuLayer,
    decoder: { value: 'cuda', label: 'NVIDIA CUDA', kind: 'hardware' },
    createArgs: (decoder, layer) => ({ decoder, layer }),
    beforeRetry: async () => {
      cleanupCount += 1;
    },
    onCudaFallback: () => {
      fallbackCount += 1;
    }
  });

  assert.equal(result, 'cuda');
  assert.equal(cleanupCount, 1);
  assert.equal(fallbackCount, 1);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].layer.gpuComposite, true);
  assert.equal(attempts[1].layer.gpuComposite, false);
  assert.equal(attempts[1].layer.filterScriptPath, gpuLayer.cpuFilterScriptPath);
});

test('a non-CUDA GPU final-blend failure retries the prebuilt CPU graph', async () => {
  const service = new LiveRecordService();
  const attempts = [];
  service.log = () => {};
  service.runFfmpegWithHardwareDecodeFallback = async ({ createArgs }) => {
    const next = createArgs('software');
    attempts.push(next);
    if (attempts.length === 1) {
      const error = new Error('ffmpeg 退出码 -22');
      error.ffmpegStderr = '[overlay_vulkan] Failed to create Vulkan image';
      throw error;
    }
    return 'software';
  };
  const result = await service.runFfmpegWithCudaAvatarCompositeFallback({
    avatarLayer: {
      gpuComposite: true,
      gpuCompositeBackend: 'vulkan',
      filterScriptPath: 'C:/temp/avatar-layer.vulkan.ffscript',
      cpuFilterScriptPath: 'C:/temp/avatar-layer.cpu.ffscript',
      entries: [{}]
    },
    createArgs: (decoder, layer) => ({ decoder, layer })
  });

  assert.equal(result, 'software');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].layer.gpuComposite, false);
  assert.equal(attempts[1].layer.gpuCompositeBackend, '');
});

test('legacy automatic source deletion hook is a no-op and preserves every original input', async () => {
  const outputDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-delete-source-after-burn-'));
  const sourcePath = path.join(outputDir, 'session.clean.mp4');
  const burnedPath = path.join(outputDir, 'session.danmaku.mp4');
  const sourceDanmakuPath = path.join(outputDir, 'session.danmaku.jsonl');
  const room = { id: 'delete-source', title: 'Delete source', anchor: 'test', currentRecording: { cleanPath: sourcePath } };
  try {
    await Promise.all([writeRecordingFile(sourcePath), writeRecordingFile(sourceDanmakuPath)]);
    const service = createService(outputDir);
    const sourceRecording = service.normalizeRecording({ cleanPath: sourcePath, danmakuPath: sourceDanmakuPath });
    service.recordings = [sourceRecording];

    await writeRecordingFile(burnedPath);
    const result = await service.deleteBurnSourceAfterSuccess(room, sourceRecording, burnedPath);

    assert.deepEqual(result, { deleted: false, retained: true });
    assert.equal(await fileExists(sourcePath), true);
    assert.equal(await fileExists(burnedPath), true);
    assert.equal(await fileExists(sourceDanmakuPath), true);
    assert.equal(service.recordings.length, 1);
    assert.equal(room.currentRecording.cleanPath, sourcePath);
  } finally {
    await fsp.rm(outputDir, { recursive: true, force: true });
  }
});

test('automatic merge cleanup keeps source metadata, subtitles and previously published videos', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'br2k-automatic-cleanup-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const service = createService(root);
  const part = service.normalizeRecording({ cleanPath: path.join(root, 'part.clean.mp4') });
  const merged = service.normalizeRecording({ cleanPath: path.join(root, 'session.merged.mp4') });
  const keep = [part.cleanPath, part.cleanPath + '.metadata.json', part.danmakuPath,
    part.sceneCachePath, part.cssPath, part.assPath, part.burnedPath, merged.cleanPath];
  await Promise.all(keep.map(writeRecordingFile));
  const temporary = path.join(root, 'part.clean.finalizing.mp4');
  await writeRecordingFile(temporary);
  await service.cleanupMergedSegmentFiles({ id: '1' }, [part], merged, { preserveSourceInputs: true });
  for (const file of keep) assert.equal(await fileExists(file), true, file);
  assert.equal(await fileExists(temporary), false);
});
