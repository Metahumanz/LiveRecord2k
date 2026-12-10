'use strict';
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

async function digestFile(file, isCancelled) {
  const hash = crypto.createHash('sha256');
  for await (const bytes of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    if (isCancelled?.()) throw Object.assign(new Error('导出已取消。'), { code: 'BR2K_MEDIA_CANCELLED' });
    hash.update(bytes);
  }
  return hash.digest('hex');
}

// Completed windows survive a failed later window and a service restart.
// A different source, render graph, asset, or encoder starts a different cache.
async function openSceneChunkCheckpoint({ root, cleanPath, finalOutputPath, graph, settings, isCancelled, onVerify }) {
  const source = await fs.stat(cleanPath);
  const assets = await Promise.all((graph.assets || []).map(async asset => {
    const file = asset.filePath || asset.path;
    if (!file) return asset;
    const stat = await fs.stat(file);
    // Built-in emoji are recreated inside PrivateTmp after a service restart.
    // Their render identity is the PNG content, not its new cache timestamp.
    if (asset.type === 'emoji' && String(asset.key || '').startsWith('unicode:')) {
      return { ...asset, size: stat.size, sha256: await digestFile(file, isCancelled) };
    }
    return { ...asset, size: stat.size, mtimeMs: stat.mtimeMs };
  }));
  // Hash the same JSON incrementally: a dense multi-hour graph can exceed
  // V8's single-string limit even with enough heap to render bounded chunks.
  // Keep revision/key bytes compatible with existing verified checkpoints.
  const identity = { revision: 2, cleanPath, sourceSize: source.size, sourceMtimeMs: source.mtimeMs,
    finalOutputPath, settings, canvas: graph.canvas, timeline: graph.timeline };
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(identity).slice(0, -1) + ',"objects":[');
  for (const [index, object] of graph.objects.entries()) {
    if (isCancelled?.()) throw Object.assign(new Error('导出已取消。'), { code: 'BR2K_MEDIA_CANCELLED' });
    if (index) hash.update(',');
    hash.update(JSON.stringify(object) ?? 'null');
    if (index % 2048 === 2047) await new Promise(resolve => setImmediate(resolve));
  }
  hash.update('],"assets":' + JSON.stringify(assets) + '}');
  const key = hash.digest('hex');
  const directory = path.join(root, key);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(directory, 'checkpoint.json');
  const outputDirectory = path.dirname(finalOutputPath);
  const safePath = file => {
    const relative = path.relative(outputDirectory, file);
    return path.isAbsolute(file) && (path.dirname(file) === directory ||
      relative && !relative.startsWith('..') && !path.isAbsolute(relative) &&
      /^\.br2k-export-media-[^/\\]+$/.test(path.basename(path.dirname(file)))) &&
      /^scene-chunk-\d+\.mkv$/.test(path.basename(file));
  };
  let saved;
  try { saved = JSON.parse(await fs.readFile(manifestPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const chunks = [], pendingChunks = [];
  let nextFileIndex = 0;
  const endOfPrefix = () => chunks.reduce((sum, chunk) => sum + chunk.duration, 0);
  const validChunk = async (chunk, hash = true) => {
    if (!chunk || typeof chunk.path !== 'string' || !safePath(chunk.path) || !Number.isFinite(chunk.duration) || !(chunk.duration > 0) ||
        !/^[a-f0-9]{64}$/.test(chunk.sha256 || '')) return false;
    nextFileIndex = Math.max(nextFileIndex, Number(path.basename(chunk.path).match(/\d+/)[0]) + 1);
    try {
      const stat = await fs.lstat(chunk.path);
      return stat.isFile() && !stat.isSymbolicLink() && stat.size === chunk.size &&
        (!hash || await digestFile(chunk.path, isCancelled) === chunk.sha256);
    } catch (error) { if (error.code === 'BR2K_MEDIA_CANCELLED') throw error; return false; }
  };
  if (saved?.key === key && Array.isArray(saved.chunks)) {
    let start = 0;
    const candidates = [];
    for (const chunk of saved.chunks) {
      if (!Number.isFinite(chunk?.duration) || !(chunk.duration > 0)) break;
      candidates.push({ start, chunk }); start += chunk.duration;
    }
    candidates.push(...(Array.isArray(saved.pendingChunks) ? saved.pendingChunks.filter(item => item && typeof item === 'object') : []));
    let previousEnd = 0;
    for (const [index, candidate] of candidates.sort((a, b) => a.start - b.start).entries()) {
      if (!Number.isFinite(candidate.start) || candidate.start < 0 || candidate.start < previousEnd - 0.001) continue;
      onVerify?.(index + 1, candidates.length);
      if (!await validChunk(candidate.chunk)) continue;
      previousEnd = candidate.start + candidate.chunk.duration;
      if (Math.abs(candidate.start - endOfPrefix()) < 0.001) chunks.push(candidate.chunk);
      else pendingChunks.push(candidate);
    }
  }
  const save = async () => {
    const temporary = manifestPath + '.tmp';
    await fs.writeFile(temporary, JSON.stringify({ version: 1, key, chunks,
      ...(pendingChunks.length ? { pendingChunks } : {}) }, null, 2), { mode: 0o600 });
    await fs.rename(temporary, manifestPath);
  };
  await save();
  return {
    directory, manifestPath, chunks, pendingChunks,
    allocateFileName() { return `scene-chunk-${String(nextFileIndex++).padStart(4, '0')}.mkv`; },
    async reusableAt(start) {
      const candidate = pendingChunks.find(item => Math.abs(item.start - start) < 0.001);
      if (!candidate) return null;
      if (await validChunk(candidate.chunk)) return candidate.chunk;
      pendingChunks.splice(pendingChunks.indexOf(candidate), 1);
      await save();
      return null;
    },
    // Reconcile storage loss without dropping independently verified later
    // windows. Their original media offsets stay bound to this graph's key.
    async reconcile() {
      let start = 0;
      const candidates = chunks.map(chunk => { const item = { start, chunk }; start += chunk.duration; return item; });
      candidates.push(...pendingChunks); chunks.length = 0; pendingChunks.length = 0;
      for (const candidate of candidates) {
        if (!await validChunk(candidate.chunk, false)) continue;
        if (Math.abs(candidate.start - endOfPrefix()) < 0.001) chunks.push(candidate.chunk);
        else pendingChunks.push(candidate);
      }
      await save();
      const retained = [...chunks, ...pendingChunks.map(item => item.chunk)];
      return { manifestPath, chunkCount: retained.length,
        completedSeconds: retained.reduce((sum, chunk) => sum + chunk.duration, 0),
        contiguousSeconds: endOfPrefix(), missingWindows: pendingChunks.length > 0 };
    },
    async append(file, duration, sha256, sceneClock) {
      if (!safePath(file)) throw new Error('烧录分段不在可恢复工作目录内。');
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1024) throw new Error('烧录分段文件无效。');
      const start = endOfPrefix();
      chunks.push({ path: file, duration, size: stat.size, sha256: sha256 || await digestFile(file, isCancelled),
        ...(sceneClock ? { sceneClock } : {}) });
      const reused = pendingChunks.findIndex(item => Math.abs(item.start - start) < 0.001 && item.chunk.path === file);
      if (reused >= 0) pendingChunks.splice(reused, 1);
      await save();
    },
    async discard() {
      for (const chunk of [...chunks, ...pendingChunks.map(item => item.chunk)]) if (safePath(chunk.path)) {
        await fs.rm(chunk.path, { force: true });
        if (path.dirname(chunk.path) !== directory) await fs.rmdir(path.dirname(chunk.path)).catch(() => {});
      }
      await fs.rm(manifestPath, { force: true });
      await fs.rmdir(directory).catch(() => {});
    }
  };
}
module.exports = { openSceneChunkCheckpoint, digestFile };
