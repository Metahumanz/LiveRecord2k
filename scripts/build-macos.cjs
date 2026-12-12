'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fileSha256 } = require('../src/server/shared/helpers.cjs');
const {
  APP_NAME, BUNDLE_ID, getMacConfigRoot, localMacUpdateBundle, signMacBundle, verifyMacBundle, verifyReplacement
} = require('../src/server/app/macos-update.cjs');

const root = path.resolve(__dirname, '..');
const packaging = path.join(root, 'packaging', 'macos');
const tools = path.join(root, 'build', 'macos-tools');
const release = path.join(root, 'release');
const version = require('../package.json').version;
const ffmpegPackage = 'ffmpeg-9.0.2-full-macos-arm64.zip';
const ffmpegSha256 = '004ed3719259c9ce973b82ae399ada187bba62b2eba0c09e7751524b15cbaec3';
const ffmpegUrl = `https://github.com/aagedal/ffmpeg-apple-silicon/releases/download/v9.0.2-1/${ffmpegPackage}`;

async function main() {
  const args = process.argv.slice(2);
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('当前 macOS 构建需要 Apple 芯片和 ARM64 Node.js。');
  if (args.length > 1 || args.some((arg) => !['--stage-update', '--install', '--release-archive'].includes(arg))) {
    throw new Error('可用选项为 --install、--stage-update 或 --release-archive。');
  }
  const releaseArchive = args.includes('--release-archive');
  const identity = releaseArchive ? { hash: '-' } : signingIdentity();
  await fs.mkdir(tools, { recursive: true });
  const output = path.join(release, 'macos');
  await fs.mkdir(output, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(output, '.build-'));
  try {
    command(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
    command(process.execPath, ['node_modules/vite/bin/vite.js', 'build']);
    const app = path.join(scratch, APP_NAME);
    await buildApp(app, identity);
    if (releaseArchive) await verifyMacBundle(app);
    else await verifyReplacement('', app);
    command(path.join(app, 'Contents/MacOS/node'), ['--check', path.join(app, 'Contents/Resources/server.bundle.cjs')]);

    if (releaseArchive) {
      const name = `bili-record-2k_${version}_macos_arm64.zip`;
      const archive = path.join(scratch, name);
      command('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, archive]);
      const destination = path.join(release, name);
      await fs.rename(archive, destination);
      console.log(`macOS 应用内更新包：${destination}`);
    } else if (args.includes('--stage-update')) {
      await installApp(app, localMacUpdateBundle(path.join(getMacConfigRoot(), 'BiliRecord2K')));
    } else if (args.includes('--install')) {
      await installApp(app, path.join(os.homedir(), 'Applications', APP_NAME));
    } else {
      await installApp(app, path.join(output, APP_NAME));
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

function command(executable, args, { capture = false } = {}) {
  const result = spawnSync(executable, args, { cwd: root, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(executable)} 执行失败${capture ? `：${result.stderr.trim()}` : '。'}`);
  return result.stdout || '';
}

function signingIdentity() {
  const keychain = process.env.MACOS_SIGN_KEYCHAIN;
  const available = command('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', ...(keychain ? [keychain] : [])], { capture: true });
  const configured = process.env.MACOS_SIGN_IDENTITY;
  const identities = [...available.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/gm)]
    .filter(([, hash, name]) => configured ? hash === configured.toUpperCase() || name === configured
      : name.startsWith('Apple Development:'));
  if (identities.length !== 1) {
    throw new Error('需要一个可用的 Apple Development 签名身份。可用 MACOS_SIGN_IDENTITY 指定证书名称或指纹。');
  }
  return { hash: identities[0][1], keychain };
}

async function buildApp(app, identity) {
  const macOS = path.join(app, 'Contents', 'MacOS');
  const resources = path.join(app, 'Contents', 'Resources');
  await fs.mkdir(macOS, { recursive: true });
  await fs.mkdir(path.join(resources, 'bin'), { recursive: true });
  command('/usr/bin/xcrun', ['swiftc', '-O', '-target', 'arm64-apple-macos14.0', '-module-cache-path',
    path.join(tools, 'swift-cache'), path.join(packaging, 'Launcher.swift'), '-o', path.join(macOS, 'BiliRecord2K')]);
  await fs.copyFile(process.execPath, path.join(macOS, 'node'));
  await haveFfmpeg(macOS, resources);
  await require('esbuild').build({
    entryPoints: [path.join(root, 'src/server/index.cjs')],
    outfile: path.join(resources, 'server.bundle.cjs'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    external: ['vite', 'ffmpeg-static']
  });
  await fs.cp(path.join(root, 'dist'), path.join(resources, 'dist'), { recursive: true });
  const assets = path.join(resources, 'assets');
  await fs.mkdir(assets);
  await fs.copyFile(path.join(root, 'assets/app-icon.png'), path.join(assets, 'app-icon.png'));
  await fs.cp(path.join(root, 'assets/emoji'), path.join(assets, 'emoji'), { recursive: true });
  await fs.cp(path.join(root, 'assets/jetson-self-test'), path.join(assets, 'jetson-self-test'), { recursive: true });
  await fs.copyFile(path.join(root, 'packaging/linux/update-public-key.pem'), path.join(resources, 'update-public-key.pem'));
  await fs.copyFile(path.join(path.dirname(process.execPath), '..', 'LICENSE'), path.join(resources, 'Node-LICENSE')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  command('/usr/bin/sips', ['-s', 'format', 'icns', path.join(root, 'assets/app-icon.png'),
    '--out', path.join(resources, 'AppIcon.icns')], { capture: true });
  await fs.writeFile(path.join(resources, 'version.json'), JSON.stringify({ version, packageType: 'macos-app', arch: process.arch }));
  await fs.writeFile(path.join(app, 'Contents', 'Info.plist'), infoPlist());
  await signMacBundle(app, identity, path.dirname(app));
  const smokeScript = path.resolve(app, '..', 'smoke.filter');
  await fs.writeFile(smokeScript, "[0:v]drawtext=fontfile='/System/Library/Fonts/Hiragino Sans GB.ttc':text=弹幕:fontsize=8[out]\n");
  command(path.join(resources, 'bin', 'ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=0.1',
    '-filter_complex_script', smokeScript, '-map', '[out]', '-frames:v', '1', '-c:v', 'libx264', '-f', 'null', '-']);
  const filters = command(path.join(macOS, 'ffmpeg'), ['-hide_banner', '-filters'], { capture: true });
  if (!/\bass\s+V->V/.test(filters)) throw new Error('内置 FFmpeg 缺少 ASS 字幕滤镜。');
  const protocols = command(path.join(macOS, 'ffmpeg'), ['-hide_banner', '-protocols'], { capture: true });
  if (!/^\s+https\s*$/m.test(protocols)) throw new Error('内置 FFmpeg 缺少 HTTPS 源流支持。');
}

async function haveFfmpeg(macOS, resources) {
  const archive = path.join(tools, ffmpegPackage);
  if (await fileSha256(archive).catch(() => '') !== ffmpegSha256) {
    const temporary = `${archive}.${process.pid}.tmp`;
    try {
      command('/usr/bin/curl', ['-4', '-fLsS', '--connect-timeout', '15', '--retry', '2', '--max-time', '300', ffmpegUrl, '-o', temporary]);
      if (await fileSha256(temporary) !== ffmpegSha256) throw new Error('FFmpeg 下载包 SHA256 校验失败。');
      await fs.rename(temporary, archive);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  const extracted = await fs.mkdtemp(path.join(tools, 'ffmpeg-'));
  try {
    command('/usr/bin/ditto', ['-x', '-k', archive, extracted]);
    const entries = await fs.readdir(extracted, { recursive: true });
    for (const executable of ['ffmpeg', 'ffprobe']) {
      const source = entries.find((entry) => path.basename(entry) === executable);
      if (!source) throw new Error(`FFmpeg 下载包缺少 ${executable}。`);
      const target = path.join(macOS, executable === 'ffmpeg' ? 'ffmpeg-bin' : executable);
      await fs.copyFile(path.join(extracted, source), target);
      await fs.chmod(target, 0o755);
      const libraries = command('/usr/bin/otool', ['-L', target], { capture: true }).split('\n').slice(1).filter(Boolean);
      if (libraries.some((line) => !/^\s*\/(?:usr\/lib|System\/Library)\//.test(line))) {
        throw new Error(`${executable} 依赖包外的动态库。`);
      }
      await fs.symlink(`../../MacOS/${executable}`, path.join(resources, 'bin', executable));
    }
    command('/usr/bin/xcrun', ['clang', '-O2', '-arch', 'arm64', '-mmacosx-version-min=14.0',
      path.join(packaging, 'ffmpeg-launcher.c'), '-o', path.join(macOS, 'ffmpeg')]);
    for (const [sourceName, bundledName] of [['README.md', 'FFmpeg-build.md'], ['LICENSE', 'FFmpeg-LICENSE']]) {
      const source = entries.find((entry) => path.basename(entry) === sourceName);
      if (source) await fs.copyFile(path.join(extracted, source), path.join(resources, bundledName));
    }
    await fs.writeFile(path.join(resources, 'FFmpeg-source.txt'),
      'FFmpeg is GPL-3.0-or-later. Corresponding source and build scripts:\nhttps://github.com/aagedal/ffmpeg-apple-silicon/tree/v9.0.2-1\n');
  } finally {
    await fs.rm(extracted, { recursive: true, force: true });
  }
}

function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>BiliRecord2K</string>
  <key>CFBundleName</key><string>BiliRecord2K</string>
  <key>CFBundleDisplayName</key><string>哔哩录播 2K</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
  <key>CFBundleShortVersionString</key><string>${version.split(/[-+]/)[0]}</string>
  <key>CFBundleVersion</key><string>${version.split(/[-+]/)[0]}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`;
}

async function installApp(app, destination) {
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(parent, '.bilirecord2k-install-'));
  try {
    const candidate = path.join(scratch, APP_NAME);
    command('/usr/bin/ditto', [app, candidate]);
    const existing = await fs.lstat(destination).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing && !existing.isDirectory()) throw new Error(`安装路径不是应用目录：${destination}`);
    await verifyReplacement(existing ? destination : '', candidate);
    if (existing) {
      command(path.join(candidate, 'Contents/MacOS/BiliRecord2K'), ['--replace-bundle', candidate, destination]);
    } else {
      await fs.rename(candidate, destination);
    }
    console.log(`应用：${destination}`);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
