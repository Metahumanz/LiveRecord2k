'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { mediaPathKey } = require('./media-safety.cjs');

function fingerprint(stat) {
  // A CIFS directory's size and mtime can change during a sibling copy.
  // Check its identity and the complete list of child files instead.
  return stat.isDirectory()
    ? [0, 0, true, stat.dev, stat.ino]
    : [stat.size, stat.mtimeMs, false, stat.dev, stat.ino, stat.ctimeMs];
}

async function snapshotArtifacts(paths) {
  const result = {};
  const visit = async (target, depth) => {
    const stat = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return;
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()) || depth > 12) {
      throw new Error('配套文件包含符号链接、特殊文件或过深的目录，不能自动清理。');
    }
    result[path.resolve(target)] = fingerprint(stat);
    if (stat.isDirectory()) {
      for (const entry of await fs.readdir(target)) await visit(path.join(target, entry), depth + 1);
    }
  };
  for (const target of new Set(paths)) await visit(target, 0);
  return result;
}

function snapshotManualMergeArtifacts(segments, artifacts) {
  return snapshotArtifacts(segments.flatMap(artifacts));
}

// Never recursively remove a directory: a file created after validation must
// survive. Remove the exact checked children, then only empty directories.
async function removeCheckedArtifact(target, snapshot) {
  const absolute = path.resolve(target);
  const expected = snapshot[absolute];
  if (!expected) throw new Error('文件未包含在清理预览中，请重新扫描。');
  const stat = await fs.lstat(absolute);
  if (stat.isSymbolicLink() || !isDeepStrictEqual(fingerprint(stat), expected)) {
    throw new Error('文件在清理期间发生变化，已保留：' + path.basename(absolute));
  }
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(absolute)) {
      await removeCheckedArtifact(path.join(absolute, name), snapshot);
    }
    await fs.rmdir(absolute);
  } else {
    await fs.unlink(absolute);
  }
}

async function deleteManualMergeSources({ root, outputPath, outputPaths = [outputPath], segments, expected, artifacts,
  artifactSnapshot, isBusy = () => false, onValidated = () => {} }) {
  const rootReal = await fs.realpath(root);
  const inside = value => {
    const relative = path.relative(rootReal, value);
    return relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
  };
  const outputs = new Set();
  for (const output of outputPaths) {
    const real = await fs.realpath(output);
    const stat = await fs.lstat(output);
    if (!inside(real) || !stat.isFile() || !stat.size) throw new Error('合并成片路径无效，源文件保留。');
    outputs.add(mediaPathKey(real));
  }
  if (!outputs.size) throw new Error('没有可核对的合并成片，源文件保留。');
  const plans = new Map();
  for (const segment of segments) {
    if (isBusy(segment.cleanPath)) throw new Error('源录像仍有录制、预览或导出任务，源文件保留。');
    const source = await fs.lstat(segment.cleanPath);
    const saved = expected[segment.cleanPath];
    if (!saved || !source.isFile() || source.size !== saved.size || source.mtimeMs !== saved.mtimeMs) {
      throw new Error(`源录像在合并期间发生变化，源文件保留：${path.basename(segment.cleanPath)}；大小 ${saved?.size} → ${source.size}，mtime ${saved?.mtimeMs} → ${source.mtimeMs}。`);
    }
    const directory = await fs.realpath(path.dirname(segment.cleanPath));
    for (const target of artifacts(segment)) {
      const stat = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!stat) continue;
      const real = await fs.realpath(target);
      if (stat.isSymbolicLink() || !inside(real) || outputs.has(mediaPathKey(real)) || path.dirname(real) !== directory) {
        throw new Error('源配套文件不在受保护的清理范围内，源文件保留。');
      }
      plans.set(mediaPathKey(real), target);
    }
  }
  // Check ALL resolution groups before deleting the first source in any group.
  const current = await snapshotManualMergeArtifacts(segments, artifacts);
  if (artifactSnapshot && !isDeepStrictEqual(current, artifactSnapshot)) {
    const changed = [...Object.keys(current), ...Object.keys(artifactSnapshot)]
      .find(key => !isDeepStrictEqual(current[key], artifactSnapshot[key]));
    throw new Error(`源配套文件在合并期间发生变化，源文件保留：${path.basename(changed)}。`);
  }
  if (segments.some(segment => isBusy(segment.cleanPath))) throw new Error('源录像开始被其它任务使用，源文件保留。');
  await onValidated();
  let deleted = 0;
  for (const target of plans.values()) {
    if (segments.some(segment => isBusy(segment.cleanPath))) throw new Error('源录像开始被其它任务使用，剩余源文件保留。');
    await removeCheckedArtifact(target, current);
    deleted++;
  }
  return deleted;
}

module.exports = { deleteManualMergeSources, snapshotManualMergeArtifacts, snapshotArtifacts, removeCheckedArtifact };
