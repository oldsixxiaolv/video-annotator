/**
 * Cross-platform FFmpeg + FFprobe detector and user-confirmed portable installer.
 * - Uses existing system FFmpeg/FFprobe first (PATH, Homebrew, WinGet, Scoop, Chocolatey, C:\ffmpeg\bin).
 * - If missing, never installs binaries silently; only downloads pinned, integrity-verified standalone
 *   binaries into `<plugin_data>/bin/` after explicit user confirmation (`userConfirmed: true`).
 * - Supports Windows (x64 & ARM64 via x64 emulation), macOS (Apple Silicon & Intel), and Linux (x64 & ARM64).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import {
  atomicReplaceSync,
  AUGMENTED_ENV,
  clearBinCache,
  IS_WIN,
  resolveManagedBinDir,
  whichBin,
  withFileLock,
} from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

const REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'];
export const MAX_INSTALLER_TARBALL_BYTES = 160 * 1024 * 1024;
const MAX_UNZIPPED_TAR_BYTES = 320 * 1024 * 1024;

export const PINNED_INSTALLER_SPECS = Object.freeze({
  '@ffmpeg-installer/darwin-arm64': {
    version: '4.1.5',
    integrity: 'sha512-hYqTiP63mXz7wSQfuqfFwfLOfwwFChUedeCVKkBtl/cliaTM7/ePI9bVzfZ2c+dWu3TqCwLDRWNSJ5pqZl8otA==',
    shasum: 'b7b5c262dd96d1aea4807514e1cdcf6e11f82743',
  },
  '@ffprobe-installer/darwin-arm64': {
    version: '5.0.1',
    integrity: 'sha512-vwNCNjokH8hfkbl6m95zICHwkSzhEvDC3GVBcUp5HX8+4wsX10SP3B+bGur7XUzTIZ4cQpgJmEIAx6TUwRepMg==',
    shasum: 'a020a623955d55aa8daf45cb668c3044876b553b',
  },
  '@ffmpeg-installer/darwin-x64': {
    version: '4.1.0',
    integrity: 'sha512-Z4EyG3cIFjdhlY8wI9aLUXuH8nVt7E9SlMVZtWvSPnm2sm37/yC2CwjUzyCQbJbySnef1tQwGG2Sx+uWhd9IAw==',
    shasum: '48e1706c690e628148482bfb64acb67472089aaa',
  },
  '@ffprobe-installer/darwin-x64': {
    version: '5.1.0',
    integrity: 'sha512-J+YGscZMpQclFg31O4cfVRGmDpkVsQ2fZujoUdMAAYcP0NtqpC49Hs3SWJpBdsGB4VeqOt5TTm1vSZQzs1NkhA==',
    shasum: 'f52316ac0bbe6f4ac70fdaea8db259ba4a055b00',
  },
  '@ffmpeg-installer/win32-x64': {
    version: '4.1.0',
    integrity: 'sha512-Drt5u2vzDnIONf4ZEkKtFlbvwj6rI3kxw1Ck9fpudmtgaZIHD4ucsWB2lCZBXRxJgXR+2IMSti+4rtM4C4rXgg==',
    shasum: '17e8699b5798d4c60e36e2d6326a8ebe5e95a2c5',
  },
  '@ffprobe-installer/win32-x64': {
    version: '5.1.0',
    integrity: 'sha512-jMGYeAgkrdn4e2vvYt/qakgHRE3CPju4bn5TmdPfoAm1BlX1mY9cyMd8gf5vSzI8gH8Zq5WQAyAkmekX/8TSTg==',
    shasum: '87841123e8b903cc327f1e5b9aa69e5d2fbe6d7b',
  },
  '@ffmpeg-installer/linux-x64': {
    version: '4.1.0',
    integrity: 'sha512-Y5BWhGLU/WpQjOArNIgXD3z5mxxdV8c41C+U15nsE5yF8tVcdCGet5zPs5Zy3Ta6bU7haGpIzryutqCGQA/W8A==',
    shasum: 'b4a5d89c4e12e6d9306dbcdc573df716ec1c4323',
  },
  '@ffprobe-installer/linux-x64': {
    version: '5.2.0',
    integrity: 'sha512-D3UeqTLYPNs7pBWPLUYGehPdRVqU8eACox4OZy3pZUZatxye2YKlvBwEfaLdL1v2Z4FOAlLUhms0kY8m8kqSRA==',
    shasum: '5dd8dbd51d130b5997bf49cb874e1f92e97f02e7',
  },
  '@ffmpeg-installer/linux-arm64': {
    version: '4.1.4',
    integrity: 'sha512-dljEqAOD0oIM6O6DxBW9US/FkvqvQwgJ2lGHOwHDDwu/pX8+V0YsDL1xqHbj1DMX/+nP9rxw7G7gcUvGspSoKg==',
    shasum: '7219f3f901bb67f7926cb060b56b6974a6cad29f',
  },
  '@ffprobe-installer/linux-arm64': {
    version: '5.2.0',
    integrity: 'sha512-X1VvWtlLs6ScP73biVLuHD5ohKJKsMTa0vafCESOen4mOoNeLAYbxOVxDWAdFz9cpZgRiloFj5QD6nDj8E28yQ==',
    shasum: 'b6cb3735792d9d012d1caba4de2a6f90af2a8966',
  },
});

export function isTrustedInstallerUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'npmjs.org' || h.endsWith('.npmjs.org') || h === 'npmmirror.com' || h.endsWith('.npmmirror.com');
  } catch {
    return false;
  }
}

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
    install_dir: resolveManagedBinDir(),
    manual_hint: manualInstallHint(),
  };
}

/**
 * Extract a single named binary (e.g. `ffmpeg` or `ffmpeg.exe`) from an npm `.tgz` Buffer
 * using pure Node.js `zlib.gunzipSync` + POSIX USTAR 512-byte block parsing.
 */
export function extractBinaryFromTgzBuffer(tgzBuffer, targetFilename) {
  const tar = gunzipSync(tgzBuffer, { maxOutputLength: MAX_UNZIPPED_TAR_BYTES });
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
    if (!isTrustedInstallerUrl(url)) {
      rejectBuf(new Error(`Refusing untrusted installer URL: ${url}`));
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
  if (!isTrustedInstallerUrl(url)) {
    throw new Error(`Refusing untrusted installer URL: ${url}`);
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
  const pinned = PINNED_INSTALLER_SPECS[pkgName];
  if (!pinned) {
    throw new Error(`No pinned trust digest configured for ${pkgName}`);
  }
  let lastErr = null;
  for (const reg of REGISTRIES) {
    try {
      const metaBuf = await downloadUrlBuffer(`${reg}/${pkgName}/${pinned.version}`, 15, 2 * 1024 * 1024);
      const meta = JSON.parse(metaBuf.toString('utf-8'));
      const tarballUrl = meta?.dist?.tarball;
      if (!tarballUrl) throw new Error(`Missing dist.tarball for ${pkgName}@${pinned.version}`);
      const tgzBuf = await downloadUrlBuffer(tarballUrl, 120, MAX_INSTALLER_TARBALL_BYTES);
      // Verify against hardcoded SHA-512 + SHA-1 trust anchor (immune to mirror metadata tampering)
      verifyTarballIntegrity(tgzBuf, pinned, `${pkgName}@${pinned.version}`);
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

  const ext = extname(binFilename);
  const stem = basename(binFilename, ext);
  const tmpPath = join(destDir, `.${stem}.tmp.${process.pid}.${randomBytes(4).toString('hex')}${ext}`);
  try {
    writeFileSync(tmpPath, rawBin, { mode: 0o755 });
    if (!IS_WIN) chmodSync(tmpPath, 0o755);
    // Smoke-verify binary actually executes on this OS/CPU BEFORE replacing live destPath
    await execFileAsync(tmpPath, ['-version'], { env: AUGMENTED_ENV, timeout: 10000 });
    atomicReplaceSync(tmpPath, destPath);
    if (!IS_WIN) chmodSync(destPath, 0o755);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }

  return destPath;
}

/**
 * Ensure both `ffmpeg` and `ffprobe` are available.
 * Returns immediately in <1ms if already installed on the user's machine.
 * Otherwise, requires explicit user confirmation (`userConfirmed: true`) before downloading
 * pinned, integrity-verified portable static binaries into `<plugin_data>/bin/`.
 */
export async function ensureFfmpeg({ userConfirmed = false, statusProvider = getFfmpegStatusSync } = {}) {
  const initial = statusProvider();
  if (initial.ready) {
    return { ...initial, installed_now: false };
  }
  if (userConfirmed !== true) {
    const err = new Error(
      `FFmpeg/FFprobe not found. Downloading portable binaries requires explicit user confirmation — click "Download Portable FFmpeg" in the Video Annotator panel, or install manually: ${manualInstallHint()}`
    );
    err.code = 'FFMPEG_CONSENT_REQUIRED';
    err.status = 400;
    err.manual_hint = manualInstallHint();
    throw err;
  }
  if (inFlightInstall) {
    return await inFlightInstall;
  }

  const pkgs = resolveInstallerPackages();
  if (!pkgs) {
    throw new Error(
      `FFmpeg not found and portable download is unsupported on ${process.platform}/${process.arch}. Run: ${manualInstallHint()}`
    );
  }

  const binDir = resolveManagedBinDir();
  mkdirSync(binDir, { recursive: true });
  const lockFile = join(binDir, '.ffmpeg_install.lock');

  inFlightInstall = withFileLock(
    lockFile,
    async () => {
      clearBinCache();
      const recheck = statusProvider();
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
      const finalStatus = statusProvider();
      if (!finalStatus.ready) {
        throw new Error(`Portable FFmpeg install completed but binaries could not be resolved in ${binDir}`);
      }
      return { ...finalStatus, installing: false, installed_now: true };
    },
    180000
  ).finally(() => {
    inFlightInstall = null;
  });

  return await inFlightInstall;
}

/** Resolve an already-installed `ffmpeg` or `ffprobe` binary without silent downloads. Returns path or null when `required` is false. */
export async function resolveMediaBin(name, { required = true } = {}) {
  const bin = whichBin(name);
  if (!bin && required) {
    const err = new Error(
      `${name} not found. Click "Download Portable FFmpeg" in the Video Annotator panel to install portable binaries with your permission, or install manually: ${manualInstallHint()}`
    );
    err.code = 'FFMPEG_NOT_INSTALLED';
    err.manual_hint = manualInstallHint();
    throw err;
  }
  return bin || null;
}
