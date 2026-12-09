/**
 * Zero-touch cross-platform FFmpeg + FFprobe detector and automatic portable installer.
 * - Uses existing system FFmpeg/FFprobe first (PATH, Homebrew, WinGet, Scoop, Chocolatey, C:\ffmpeg\bin).
 * - If missing, downloads official standalone static binaries from npm registry mirrors into
 *   `<plugin_data>/bin/` (never touches home root, requires zero admin/UAC/Homebrew/7zip/tar).
 * - Supports Windows (x64 & ARM64 via x64 emulation), macOS (Apple Silicon & Intel), and Linux (x64 & ARM64).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { AUGMENTED_ENV, clearBinCache, IS_WIN, resolveManagedBinDir, whichBin, withFileLock } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

const REGISTRIES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org'];
export const MAX_INSTALLER_TARBALL_BYTES = 160 * 1024 * 1024;

export function verifyTarballIntegrity(tgzBuffer, dist, pkgName = 'package') {
  if (!Buffer.isBuffer(tgzBuffer) || tgzBuffer.length === 0) {
    throw new Error(`Empty tarball buffer for ${pkgName}`);
  }
  if (!dist || typeof dist !== 'object') {
    throw new Error(`Missing dist integrity metadata for ${pkgName}`);
  }

  let verifiedCount = 0;

  if (typeof dist.integrity === 'string' && dist.integrity.trim()) {
    let matchedSri = false;
    let parsedSri = false;
    for (const token of dist.integrity.trim().split(/\s+/)) {
      const m = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(token);
      if (!m) continue;
      parsedSri = true;
      const actual = createHash(m[1]).update(tgzBuffer).digest('base64');
      if (actual === m[2]) {
        matchedSri = true;
        break;
      }
    }
    if (parsedSri) {
      if (!matchedSri) {
        throw new Error(`SRI integrity mismatch for ${pkgName}`);
      }
      verifiedCount++;
    }
  }

  if (typeof dist.shasum === 'string' && /^[a-f0-9]{40}$/i.test(dist.shasum.trim())) {
    const actualSha1 = createHash('sha1').update(tgzBuffer).digest('hex').toLowerCase();
    if (actualSha1 !== dist.shasum.trim().toLowerCase()) {
      throw new Error(`SHA-1 shasum mismatch for ${pkgName}`);
    }
    verifiedCount++;
  }

  if (verifiedCount === 0) {
    throw new Error(`No verifiable integrity digest (integrity/shasum) provided for ${pkgName}`);
  }
  return true;
}

let inFlightInstall = null;

export function resolveInstallerPackages(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return {
      ffmpegPkg: '@ffmpeg-installer/win32-x64',
      ffprobePkg: '@ffprobe-installer/win32-x64',
      ffmpegBinName: 'ffmpeg.exe',
      ffprobeBinName: 'ffprobe.exe',
    };
  }
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return {
      ffmpegPkg: `@ffmpeg-installer/darwin-${arch}`,
      ffprobePkg: `@ffprobe-installer/darwin-${arch}`,
      ffmpegBinName: 'ffmpeg',
      ffprobeBinName: 'ffprobe',
    };
  }
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    return {
      ffmpegPkg: `@ffmpeg-installer/linux-${arch}`,
      ffprobePkg: `@ffprobe-installer/linux-${arch}`,
      ffmpegBinName: 'ffmpeg',
      ffprobeBinName: 'ffprobe',
    };
  }
  return null;
}

export function manualInstallHint(platform = process.platform) {
  if (platform === 'win32') return 'winget install --id Gyan.FFmpeg -e';
  if (platform === 'darwin') return 'brew install ffmpeg';
  return 'sudo apt update && sudo apt install -y ffmpeg';
}

export function getFfmpegStatusSync() {
  const ffmpegPath = whichBin('ffmpeg');
  const ffprobePath = whichBin('ffprobe');
  return {
    ready: Boolean(ffmpegPath && ffprobePath),
    ffmpeg_path: ffmpegPath,
    ffprobe_path: ffprobePath,
    installing: Boolean(inFlightInstall),
    auto_supported: Boolean(resolveInstallerPackages()),
    manual_hint: manualInstallHint(),
  };
}

/**
 * Extract a single named binary (e.g. `ffmpeg` or `ffmpeg.exe`) from an npm `.tgz` Buffer
 * using pure Node.js `zlib.gunzipSync` + POSIX USTAR 512-byte block parsing.
 */
export function extractBinaryFromTgzBuffer(tgzBuffer, targetFilename) {
  const tar = gunzipSync(tgzBuffer);
  const wantLower = targetFilename.toLowerCase();
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const hdr = tar.subarray(offset, offset + 512);
    // Two zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (hdr[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = hdr.subarray(0, 100).toString('utf-8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf-8').replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeOctal = hdr.subarray(124, 136).toString('utf-8').replace(/\0.*$/, '').trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = hdr[156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + (Number.isFinite(size) && size > 0 ? size : 0);

    const isRegular = typeFlag === 0 || typeFlag === 0x30 /* '0' */;
    const entryBase = fullName.replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (isRegular && dataEnd <= tar.length && entryBase === wantLower && size > 1024) {
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }

    const padded = Math.ceil((Number.isFinite(size) && size > 0 ? size : 0) / 512) * 512;
    offset = dataStart + padded;
  }

  throw new Error(`Binary '${targetFilename}' not found inside archive`);
}

function httpsGetBuffer(url, timeoutMs = 60000, maxBytes = MAX_INSTALLER_TARBALL_BYTES, redirectsLeft = 5) {
  return new Promise((resolveBuf, rejectBuf) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      rejectBuf(new Error(`Invalid URL: ${url}`));
      return;
    }
    if (parsed.protocol !== 'https:') {
      rejectBuf(new Error(`Refusing non-HTTPS installer URL: ${url}`));
      return;
    }
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) rejectBuf(err);
      else resolveBuf(val);
    };
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          finish(new Error(`Too many redirects fetching ${url}`));
          return;
        }
        const nextUrl = new URL(res.headers.location, url).href;
        httpsGetBuffer(nextUrl, timeoutMs, maxBytes, redirectsLeft - 1).then(
          (v) => finish(null, v),
          (e) => finish(e)
        );
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        finish(new Error(`HTTP ${code} fetching ${url}`));
        return;
      }
      const chunks = [];
      let received = 0;
      res.on('data', (c) => {
        received += c.length;
        if (received > maxBytes) {
          req.destroy();
          res.destroy();
          finish(new Error(`Installer download exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => finish(null, Buffer.concat(chunks)));
      res.on('error', (e) => finish(e));
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout fetching ${url}`)));
    req.on('error', (e) => finish(e));
  });
}

async function downloadUrlBuffer(url, timeoutSec = 90, maxBytes = MAX_INSTALLER_TARBALL_BYTES) {
  if (new URL(url).protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS installer URL: ${url}`);
  }
  // Prefer system curl (built into Windows 10/11, macOS, and most Linux distros) because it honors OS proxies natively.
  const curlBin = whichBin('curl') || (IS_WIN ? 'C:\\Windows\\System32\\curl.exe' : '/usr/bin/curl');
  try {
    const { stdout } = await execFileAsync(
      curlBin,
      ['-fsSL', '--proto', '=https', '--max-filesize', String(maxBytes), '--connect-timeout', '8', '--max-time', String(timeoutSec), url],
      { env: AUGMENTED_ENV, encoding: 'buffer', maxBuffer: maxBytes + 1024 * 1024, timeout: (timeoutSec + 5) * 1000 }
    );
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
    if (buf.length > 0 && buf.length <= maxBytes) return buf;
  } catch {
    // Fallback to pure Node HTTPS client if curl is missing or failed
  }
  return await httpsGetBuffer(url, timeoutSec * 1000, maxBytes);
}

async function fetchPackageTarballBuffer(pkgName) {
  let lastErr = null;
  for (const reg of REGISTRIES) {
    try {
      const metaBuf = await downloadUrlBuffer(`${reg}/${pkgName}/latest`, 15, 2 * 1024 * 1024);
      const meta = JSON.parse(metaBuf.toString('utf-8'));
      const tarballUrl = meta?.dist?.tarball;
      if (!tarballUrl) throw new Error(`Missing dist.tarball for ${pkgName}`);
      const tgzBuf = await downloadUrlBuffer(tarballUrl, 120, MAX_INSTALLER_TARBALL_BYTES);
      verifyTarballIntegrity(tgzBuf, meta.dist, pkgName);
      return tgzBuf;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to download ${pkgName}: ${lastErr?.message || lastErr}`);
}

async function installSingleBinary(pkgName, binFilename, destDir) {
  mkdirSync(destDir, { recursive: true });
  const destPath = join(destDir, binFilename);
  const tgzBuf = await fetchPackageTarballBuffer(pkgName);
  const rawBin = extractBinaryFromTgzBuffer(tgzBuf, binFilename);

  const tmpPath = join(destDir, `.${binFilename}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmpPath, rawBin, { mode: 0o755 });
    if (!IS_WIN) chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, destPath);
    if (!IS_WIN) chmodSync(destPath, 0o755);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }

  // Smoke-verify binary actually executes on this OS/CPU
  await execFileAsync(destPath, ['-version'], { env: AUGMENTED_ENV, timeout: 10000 });
  return destPath;
}

/**
 * Ensure both `ffmpeg` and `ffprobe` are available.
 * Returns immediately in <1ms if already installed on the user's machine; otherwise downloads
 * portable static binaries into `<plugin_data>/bin/` automatically.
 */
export async function ensureFfmpeg() {
  const initial = getFfmpegStatusSync();
  if (initial.ready) {
    return { ...initial, installed_now: false };
  }
  if (inFlightInstall) {
    return await inFlightInstall;
  }

  const pkgs = resolveInstallerPackages();
  if (!pkgs) {
    throw new Error(
      `FFmpeg not found and automatic install is unsupported on ${process.platform}/${process.arch}. Run: ${manualInstallHint()}`
    );
  }

  const binDir = resolveManagedBinDir();
  mkdirSync(binDir, { recursive: true });
  const lockFile = join(binDir, '.ffmpeg_install.lock');

  inFlightInstall = withFileLock(
    lockFile,
    async () => {
      clearBinCache();
      const recheck = getFfmpegStatusSync();
      if (recheck.ready) {
        return { ...recheck, installed_now: false };
      }
      if (!recheck.ffmpeg_path) {
        await installSingleBinary(pkgs.ffmpegPkg, pkgs.ffmpegBinName, binDir);
      }
      if (!recheck.ffprobe_path) {
        await installSingleBinary(pkgs.ffprobePkg, pkgs.ffprobeBinName, binDir);
      }
      clearBinCache();
      const finalStatus = getFfmpegStatusSync();
      if (!finalStatus.ready) {
        throw new Error(`FFmpeg auto-install completed but binaries could not be resolved in ${binDir}`);
      }
      return { ...finalStatus, installing: false, installed_now: true };
    },
    180000
  ).finally(() => {
    inFlightInstall = null;
  });

  return await inFlightInstall;
}
