'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = '6.1.1';
const BUNDLED_FFMPEG = path.resolve(__dirname, '../release/webui/bin/ffmpeg.exe');

function resolveWindowsTestFfmpeg(override = process.env.FFMPEG_BIN) {
  let source = 'Windows 发布目录';
  let executable = BUNDLED_FFMPEG;
  if (override?.trim()) {
    source = '显式指定';
    executable = path.resolve(override.trim());
  } else if (!fs.existsSync(executable)) {
    // Fresh CI checkouts install the same binary before building the Windows package.
    source = 'ffmpeg-static';
    try {
      executable = path.join(path.dirname(require.resolve('ffmpeg-static')), 'ffmpeg.exe');
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      throw new Error(`Windows 测试需要 FFmpeg ${VERSION}。找不到 ${BUNDLED_FFMPEG} 或 ffmpeg-static，请先运行 npm ci。`);
    }
  }

  const probe = spawnSync(executable, ['-version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const banner = /^ffmpeg version (\S+)/im.exec(`${probe.stdout || ''}\n${probe.stderr || ''}`)?.[1];
  const version = banner?.replace(/^n/, '').split(/[-+]/, 1)[0];
  if (probe.error || probe.status !== 0 || version !== VERSION) {
    const actual = probe.error?.message || banner || `未识别版本（退出码 ${probe.status ?? probe.signal ?? '未知'}）`;
    throw new Error(`Windows 测试需要 FFmpeg ${VERSION}，实际为 ${actual}。来源：${source}。路径：${executable}`);
  }
  console.log(`Windows 测试使用 FFmpeg ${banner}（${source}）`);
  return executable;
}

module.exports = { resolveWindowsTestFfmpeg };
