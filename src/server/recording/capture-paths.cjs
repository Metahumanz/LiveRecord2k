'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { sanitizeFilename } = require('../shared/helpers.cjs');

function recordingBaseName({ directory, roomId, anchor, timestamp }, attempt = 0, platform = process.platform) {
  const prefix = sanitizeFilename(roomId) + '_';
  const suffix = '_' + timestamp + (attempt ? '.' + (attempt + 1) : '');
  // Keep the timestamp and collision suffix even on a long Windows path.
  // On Linux leave room in a 255-byte component for metadata and temp names.
  const budget = platform === 'win32' ? Math.max(24, 218 - path.resolve(directory).length) : 120;
  let label = '';
  for (const char of sanitizeFilename(anchor || 'anchor')) {
    const candidate = prefix + label + char + suffix;
    if (candidate.length > budget || (platform !== 'win32' && Buffer.byteLength(candidate) > 200)) break;
    label += char;
  }
  return prefix + (label.trimEnd() || 'x') + suffix;
}

async function reserveCaptureName(options) {
  const entries = (await fs.readdir(options.directory)).map(name => name.toLowerCase());
  for (let attempt = 0; ; attempt++) {
    const baseName = recordingBaseName(options, attempt);
    const prefix = baseName.toLowerCase() + '.';
    if (entries.some(name => name.startsWith(prefix))) continue;
    const danmakuPath = path.join(options.directory, baseName + '.danmaku.jsonl');
    try {
      // The event file doubles as an exclusive reservation until FFmpeg
      // creates its output. Two starts can otherwise select the same second.
      await fs.writeFile(danmakuPath, '', { flag: 'wx', mode: 0o660 });
      return { baseName, danmakuPath };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

module.exports = { recordingBaseName, reserveCaptureName };
