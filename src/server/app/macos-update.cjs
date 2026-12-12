'use strict';

const crypto = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { fileSha256, normalizeUpdateManifest } = require('../shared/helpers.cjs');

const execute = promisify(execFile);
const APP_NAME = 'BiliRecord2K.app';
const BUNDLE_ID = 'com.metahumanz.bilirecord2k';
const RELEASE_SIGNING = 'local-identity';
const NESTED_EXECUTABLES = ['node', 'ffmpeg', 'ffmpeg-bin', 'ffprobe'];
const NODE_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>
`;

function getMacConfigRoot() {
  if (process.env.BILI_RECORD_CONFIG_DIR) return path.resolve(process.env.BILI_RECORD_CONFIG_DIR);
  const home = os.homedir();
  const support = path.join(home, 'Library', 'Application Support');
  const legacy = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const settings = path.join('BiliRecord2K', 'settings.json');
  return !existsSync(path.join(support, settings)) && existsSync(path.join(legacy, settings)) ? legacy : support;
}

function localMacUpdateBundle(dataDirectory) {
  return path.join(dataDirectory, 'update-source', APP_NAME);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeSignedMacManifest(payload, publicKey, arch = process.arch) {
  const signed = payload?.signed;
  if (payload?.schemaVersion !== 3 || payload.signatureAlgorithm !== 'ed25519' ||
      signed?.schemaVersion !== 1 || signed.app !== 'bili-record-2k' ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(signed.version) ||
      signed.tagName !== `v${signed.version}` || !Array.isArray(signed.files) ||
      !crypto.verify(null, Buffer.from(stableStringify(signed)), publicKey, Buffer.from(payload.signature || '', 'base64'))) {
    throw new Error('macOS 官方更新清单签名验证失败。');
  }
  const fileName = `bili-record-2k_${signed.version}_macos_${arch}.zip`;
  const files = signed.files.filter((file) => file?.platform === 'darwin' && file.kind === 'macos-app' &&
    file.arch === arch && file.name === fileName && /^https:\/\//i.test(file.url) && /^[a-f0-9]{64}$/i.test(file.sha256) &&
    (!file.signing || file.signing === RELEASE_SIGNING));
  if (files.length > 1) throw new Error('macOS 官方更新清单含有重复安装包。');
  const { signature, signatureAlgorithm } = payload;
  const manifest = normalizeUpdateManifest({ ...signed, files, signed, signature, signatureAlgorithm },
    { platform: 'darwin', arch, packageType: 'macos-app' });
  return { ...manifest, schemaVersion: 3, signing: files[0]?.signing };
}

async function run(command, args, timeout = 30_000) {
  try {
    return await execute(command, args, { encoding: 'utf8', timeout });
  } catch (error) {
    throw new Error(`${path.basename(command)}：${String(error.stderr || error.message).trim()}`);
  }
}

async function designatedRequirement(bundle) {
  const { stdout, stderr } = await run('/usr/bin/codesign', ['-d', '-r-', bundle]);
  const requirement = (stdout + stderr).match(/^designated => (.+)$/m)?.[1];
  if (!requirement || requirement.includes('cdhash')) {
    throw new Error('当前应用没有可跨版本使用的签名身份。');
  }
  return requirement;
}

async function verifyMacBundle(candidate) {
  if (!(await fs.lstat(candidate)).isDirectory()) throw new Error('更新包缺少 macOS 应用。');
  await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', candidate]);
  const appInfo = path.join(candidate, 'Contents', 'Info.plist');
  const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', appInfo]);
  if (stdout.trim() !== BUNDLE_ID) throw new Error('更新包的应用标识不匹配。');
}

async function verifyReplacement(current, candidate) {
  await verifyMacBundle(candidate);
  if (current) {
    const requirement = await designatedRequirement(current);
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R', `=${requirement}`, candidate]);
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R', `=${await designatedRequirement(candidate)}`, current]);
  } else {
    await designatedRequirement(candidate);
  }
}

async function signMacBundle(bundle, { hash, keychain }, scratch) {
  const macOS = path.join(bundle, 'Contents', 'MacOS');
  if (await fs.realpath(macOS) !== path.join(await fs.realpath(bundle), 'Contents', 'MacOS')) {
    throw new Error('macOS 更新包的可执行目录无效。');
  }
  const entitlements = path.join(scratch, 'node.entitlements');
  await fs.writeFile(entitlements, NODE_ENTITLEMENTS, { flag: 'wx', mode: 0o600 });
  try {
    const args = ['--force', '--sign', hash, '--options', 'runtime', '--timestamp=none',
      ...(keychain ? ['--keychain', keychain] : [])];
    for (const executable of NESTED_EXECUTABLES) {
      const file = path.join(macOS, executable);
      if (!(await fs.lstat(file)).isFile()) throw new Error(`macOS 更新包的 ${executable} 无效。`);
      const options = executable === 'node' ? ['--entitlements', entitlements] : [];
      await run('/usr/bin/codesign', [...args, ...options, file]);
    }
    await run('/usr/bin/codesign', [...args, bundle]);
  } finally {
    await fs.unlink(entitlements);
  }
}

async function resignOfficialBundle(current, candidate, scratch) {
  await verifyMacBundle(candidate);
  const { stderr } = await run('/usr/bin/codesign', ['--display', '--verbose=4', candidate]);
  if (!/^Signature=adhoc$/m.test(stderr)) throw new Error('macOS 发布包的签名格式无效。');
  const certPrefix = path.join(scratch, 'current-cert');
  await run('/usr/bin/codesign', ['--display', `--extract-certificates=${certPrefix}`, current]);
  const cert = new crypto.X509Certificate(await fs.readFile(`${certPrefix}0`));
  const hash = cert.fingerprint.replaceAll(':', '');
  const { stdout } = await run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']);
  const available = [...stdout.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/gm)];
  const existing = available.find(([, fingerprint]) => fingerprint === hash);
  const commonName = cert.subject.match(/^CN=(.+)$/m)?.[1];
  const renewals = available.filter(([, , name]) => name === commonName);
  const identity = existing || (renewals.length === 1 ? renewals[0] : null);
  if (!identity) throw new Error('钥匙串中找不到当前应用的签名身份。请恢复或续期同一身份后重试。');
  await signMacBundle(candidate, { hash: identity[1] }, scratch);
}

async function bundleVersion(candidate) {
  const resources = path.join(candidate, 'Contents', 'Resources');
  const version = JSON.parse(await fs.readFile(path.join(resources, 'version.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version.version) ||
      version.arch !== process.arch || version.packageType !== 'macos-app') {
    throw new Error('更新包的版本或架构无效。');
  }
  return version.version;
}

async function readLocalMacUpdate(current, candidate) {
  const stat = await fs.lstat(candidate).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return null;
  await verifyReplacement(current, candidate);
  return { version: await bundleVersion(candidate), localBundle: candidate, packageType: 'macos-app', packageUrl: '' };
}

async function stageMacUpdate({ current, packagePath, manifest, publicKey }) {
  const staging = await fs.mkdtemp(path.join(path.dirname(current), '.bilirecord2k-update-'));
  try {
    const candidate = path.join(staging, APP_NAME);
    if (manifest.localBundle) {
      await run('/usr/bin/ditto', [manifest.localBundle, candidate], 120_000);
    } else {
      const verified = normalizeSignedMacManifest(manifest, publicKey);
      if (!verified.packageUrl || verified.version !== manifest.version || verified.packageName !== manifest.packageName) {
        throw new Error('macOS 更新包与签名清单不匹配。');
      }
      const archive = path.join(staging, 'update.zip');
      await fs.copyFile(packagePath, archive);
      if (await fileSha256(archive) !== verified.sha256.toLowerCase()) {
        throw new Error('更新包 SHA256 校验失败。');
      }
      await run('/usr/bin/ditto', ['-x', '-k', archive, staging], 120_000);
      await fs.unlink(archive);
      if (await bundleVersion(candidate) !== verified.version) {
        throw new Error('macOS 发布包版本与签名清单不匹配。');
      }
      if (verified.signing === RELEASE_SIGNING) await resignOfficialBundle(current, candidate, staging);
    }
    await verifyReplacement(current, candidate);
    if (await bundleVersion(candidate) !== manifest.version) {
      throw new Error('更新包版本已变更，请重新检查更新。');
    }
    await run(path.join(candidate, 'Contents', 'MacOS', 'node'), ['--check', path.join(candidate, 'Contents', 'Resources', 'server.bundle.cjs')]);
    return staging;
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

module.exports = {
  APP_NAME, BUNDLE_ID, RELEASE_SIGNING, getMacConfigRoot, localMacUpdateBundle, readLocalMacUpdate,
  normalizeSignedMacManifest, signMacBundle, stageMacUpdate, verifyMacBundle, verifyReplacement
};
