'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { deriveClipPath, hasUsableVideoPayload } = require('../shared/helpers.cjs');
const { runBounded } = require('../shared/bounded-work.cjs');
const { mediaPathKey } = require('./media-safety.cjs');

const nameKey = name => process.platform === 'win32' ? name.toLowerCase() : name;
const clipName = /^(.+)\.clip_(\d+(?:_\d+)?)-(\d+(?:_\d+)?)\.(clean|danmaku|danmaku-only)\.(mp4|mkv)$/i;

function indexSources(recordings) {
  const index = new Map();
  for (const { cleanPath } of recordings) {
    if (!cleanPath) continue;
    const parsed = path.parse(cleanPath);
    const key = nameKey(parsed.name.replace(/\.clean$/i, '') + parsed.ext);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(cleanPath);
  }
  return ({ outputPath, match, startTime, endTime }) => {
    const directory = path.dirname(outputPath);
    let candidates = index.get(nameKey(match[1] + '.' + match[5]));
    // Windows shortens very long stems using a suffix-dependent hash.
    // Only these exceptional names need a full reconstruction.
    if (!candidates && process.platform === 'win32' && /-[a-f0-9]{8}$/i.test(match[1])) {
      const overlay = match[4].toLowerCase();
      const mode = overlay === 'danmaku-only' ? 'danmaku' : overlay === 'danmaku' ? 'danmaku-gift' : 'clean';
      const key = mediaPathKey(outputPath);
      candidates = recordings.map(row => row.cleanPath).filter(file => file &&
        mediaPathKey(deriveClipPath(file, directory, mode, startTime, endTime)) === key);
    }
    if (!candidates?.length) return '';
    if (candidates.length === 1) return candidates[0];
    const ownerDirectory = mediaPathKey(directory);
    return candidates.find(file => mediaPathKey(path.dirname(file)) === ownerDirectory) || '';
  };
}

// Final clips are separate from source recordings. Discover published names
// on disk so refresh/restart also finds exports made before this index existed.
async function discoverExportedClips(root, recordings = [], { maxDepth = 4, limit = 160, ffmpegPath } = {}) {
  const candidates = [];
  let directories = [path.resolve(root)];
  for (let depth = 0; directories.length && depth <= maxDepth; depth++) {
    const next = [];
    await runBounded(directories, 4, async directory => {
      const entries = depth === 0 ? await fs.readdir(directory, { withFileTypes: true })
        : await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory()) {
          if (depth < maxDepth && !/\.danmaku\.avatars$/i.test(entry.name)) next.push(path.join(directory, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const match = entry.name.match(clipName);
        if (!match || /\.tmp\.|\.finalizing\./i.test(entry.name)) continue;
        const startTime = Number(match[2].replace('_', '.'));
        const endTime = Number(match[3].replace('_', '.'));
        if (!Number.isFinite(endTime) || !(endTime > startTime)) continue;
        candidates.push({ outputPath: path.join(directory, entry.name), match, startTime, endTime });
      }
    });
    directories = next;
  }
  const files = [];
  await runBounded(candidates, 8, async candidate => {
    const stat = await fs.lstat(candidate.outputPath).catch(() => null);
    if (stat?.isFile() && stat.size) files.push({ ...candidate, fileSize: stat.size, modifiedAt: stat.mtimeMs });
  });
  files.sort((a, b) => b.modifiedAt - a.modifiedAt || a.outputPath.localeCompare(b.outputPath));
  const lookup = indexSources(recordings);
  const results = [];
  for (const file of files) {
    if (results.length >= limit) break;
    if (!(await hasUsableVideoPayload(ffmpegPath, file.outputPath, file.fileSize))) continue;
    const { match, ...detail } = file;
    results.push({ outputPath: file.outputPath, cleanPath: lookup(file), mode: match[4].toLowerCase() === 'clean' ? 'clean' : 'burn',
      startTime: detail.startTime, endTime: detail.endTime, fileSize: detail.fileSize, modifiedAt: detail.modifiedAt });
  }
  return results;
}

module.exports = { discoverExportedClips };
