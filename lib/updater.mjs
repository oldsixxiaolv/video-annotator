/**
 * Lightweight update checker and atomic per-file updater/rollback engine for Video Annotator.
 * - Tier 1 (Check): `latest.json` CDN first (no API rate limit), fallback to GitHub Releases API; 6h throttle, 5s timeout.
 * - Tier 2 (Apply & Rollback): pure-Node `.tgz` extraction with SHA-256 verification, path-traversal & symlink rejection,
 *   `.va-manifest.json` obsolete-file pruning, per-file atomic write+rename (safe on Windows while Sidecar/MCP hold cwd),
 *   automatic byte-for-byte restore on mid-install error, and 1-backup rollback.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { atomicWriteBuffer, atomicWriteJson, AUGMENTED_ENV, withFileLock } from './fs_atomic.mjs';
import { resolveDataDir } from './registry.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export const REPO_SLUG = 'oldsixxiaolv/video-annotator';
export const DEFAULT_LATEST_JSON_URL = `https://github.com/${REPO_SLUG}/releases/latest/download/latest.json`;
export const DEFAULT_API_LATEST_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
export const RELEASE_PAGE_URL = `https://github.com/${REPO_SLUG}/releases/latest`;
export const MANIFEST_FILENAME = '.va-manifest.json';

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 30 * 1024 * 1024;
const MAX_EXTRACT_FILES = 2000;

let checkingInFlight = false;
let applyInFlight = false;

export function getLocalVersion(pluginJsonPath = join(REPO_ROOT, 'plugin.json')) {
  try {
    const parsed = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim().replace(/^[vV]/, '');
    }
  } catch {}
  return '0.0.0';
}

export function parseSemver(raw) {
  const s = String(raw || '').trim().replace(/^[vV]/, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(s);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || '',
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

export function isTrustedDownloadUrl(rawUrl, { allowLocalhostForTest = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    if (allowLocalhostForTest && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'github.com') return u.pathname.startsWith(`/${REPO_SLUG}/`);
    if (host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com') return true;
    return false;
  } catch {
    return false;
  }
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function stateFilePath(dataDir = null) {
  return join(dataDir ? resolve(dataDir) : resolveDataDir(), 'update_state.json');
}

function updatesRootDir(dataDir = null) {
  return join(dataDir ? resolve(dataDir) : resolveDataDir(), 'updates');
}

function readUpdateStateSync(dataDir = null) {
  const file = stateFilePath(dataDir);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeUpdateStateSync(state, dataDir = null) {
  try {
    atomicWriteJson(stateFilePath(dataDir), state);
  } catch {}
}

function findLatestBackupSync(dataDir = null) {
  const root = updatesRootDir(dataDir);
  if (!existsSync(root)) return null;
  try {
    const candidates = [];
    for (const d of readdirSync(root)) {
      if (!d.startsWith('backup-')) continue;
      const full = join(root, d);
      const metaPath = join(full, '.va-backup-meta.json');
      if (!existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
        if (!meta || typeof meta.from_version !== 'string') continue;
        const parsedMs = meta.created_at ? Date.parse(meta.created_at) : NaN;
        const suffixTs = Number(d.split('-').pop());
        const ts = Number.isFinite(parsedMs)
          ? parsedMs
          : Number.isFinite(suffixTs)
            ? suffixTs
            : statSync(metaPath).mtimeMs;
        candidates.push({ dir: full, meta, ts });
      } catch {}
    }
    candidates.sort((a, b) => b.ts - a.ts);
    if (candidates.length > 0) {
      return { dir: candidates[0].dir, meta: candidates[0].meta };
    }
  } catch {}
  return null;
}

function nodeHttpGetBuffer(
  url,
  { timeoutMs = 15000, maxBytes = MAX_DOWNLOAD_BYTES, userAgent = 'video-annotator', onProgress = null, verifyUrl = null } = {},
  redirectsLeft = 5
) {
  return new Promise((resolveBuf, rejectBuf) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectBuf(err);
      else resolveBuf(val);
    };
    const req = mod.get(
      url,
      { headers: { 'User-Agent': userAgent, Accept: '*/*' }, timeout: timeoutMs },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            done(new Error('Too many redirects'));
            return;
          }
          const next = new URL(res.headers.location, url).href;
          if (verifyUrl && !verifyUrl(next)) {
            done(new Error(`Untrusted redirect target rejected: ${next}`));
            return;
          }
          nodeHttpGetBuffer(next, { timeoutMs, maxBytes, userAgent, onProgress, verifyUrl }, redirectsLeft - 1).then(
            (v) => done(null, v),
            (e) => done(e)
          );
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          done(new Error(`HTTP ${code}`));
          return;
        }
        const totalHdr = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
        if (totalHdr > maxBytes) {
          req.destroy();
          done(new Error(`Download exceeds ${Math.round(maxBytes / 1048576)} MB limit`));
          return;
        }
        const chunks = [];
        let received = 0;
        res.on('data', (c) => {
          received += c.length;
          if (received > maxBytes) {
            req.destroy();
            done(new Error(`Download exceeds ${Math.round(maxBytes / 1048576)} MB limit`));
            return;
          }
          chunks.push(c);
          if (onProgress) {
            const pct = totalHdr > 0 ? Math.min(99, Math.round((received / totalHdr) * 100)) : Math.min(90, Math.round(received / 4096));
            onProgress(pct, received, totalHdr);
          }
        });
        res.on('end', () => done(null, Buffer.concat(chunks)));
        res.on('error', (e) => done(e));
      }
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(new Error('Request timed out'));
    }, timeoutMs);
    req.on('error', (e) => done(e));
  });
}

function curlDownloadBuffer(url, { timeoutMs = 45000, maxBytes = MAX_DOWNLOAD_BYTES, userAgent = 'video-annotator', onProgress = null } = {}) {
  return new Promise((resolveBuf, rejectBuf) => {
    const sec = Math.max(2, Math.ceil(timeoutMs / 1000));
    const child = spawn(
      'curl',
      ['-fsSL', '--retry', '1', '--retry-delay', '1', '--max-time', String(sec), '--max-filesize', String(maxBytes), '-H', `User-Agent: ${userAgent}`, url],
      { env: AUGMENTED_ENV, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let received = 0;
    let errText = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectBuf(err);
      else resolveBuf(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(new Error('curl download timed out'));
    }, timeoutMs + 1000);

    child.stdout.on('data', (c) => {
      received += c.length;
      if (received > maxBytes) {
        try { child.kill('SIGKILL'); } catch {}
        done(new Error(`Download exceeds ${Math.round(maxBytes / 1048576)} MB limit`));
        return;
      }
      chunks.push(c);
      if (onProgress) onProgress(Math.min(95, Math.round((received / 150000) * 100)), received, 0);
    });
    child.stderr.on('data', (d) => { errText += d.toString('utf-8').slice(0, 300); });
    child.on('error', (e) => done(e));
    child.on('close', (code) => {
      if (code === 0) done(null, Buffer.concat(chunks));
      else done(new Error(errText.trim() || `curl exited ${code}`));
    });
  });
}

async function fetchJson(url, timeoutMs, userAgent) {
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') {
    try {
      const sec = Math.max(1, Math.ceil(timeoutMs / 1000));
      const { stdout } = await execFileAsync(
        'curl',
        ['-fsSL', '--retry', '1', '--retry-delay', '1', '--max-time', String(sec), '-H', `User-Agent: ${userAgent}`, '-H', 'Accept: application/json', url],
        { env: AUGMENTED_ENV, timeout: timeoutMs + 1000, maxBuffer: 512 * 1024 }
      );
      return JSON.parse(stdout);
    } catch {}
  }
  const buf = await nodeHttpGetBuffer(url, { timeoutMs, maxBytes: 512 * 1024, userAgent });
  return JSON.parse(buf.toString('utf-8'));
}

async function downloadBinary(url, opts) {
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') {
    try {
      return await curlDownloadBuffer(url, opts);
    } catch {}
  }
  return await nodeHttpGetBuffer(url, opts);
}

function normalizeReleasePayload(raw, { allowLocalhostForTest = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const trust = (u) => isTrustedDownloadUrl(u, { allowLocalhostForTest });
  const cleanHex = (s) => (typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s) ? s.toLowerCase() : '');

  if (typeof raw.version === 'string') {
    const sv = parseSemver(raw.version);
    if (!sv) return null;
    const notesObj =
      raw.notes && typeof raw.notes === 'object'
        ? { zh: String(raw.notes.zh || '').trim(), en: String(raw.notes.en || '').trim() }
        : { zh: String(raw.notes || '').trim(), en: String(raw.notes || '').trim() };
    return {
      latest: sv.normalized,
      published_at: String(raw.published_at || ''),
      zip_url: trust(raw.zip_url) ? raw.zip_url : '',
      sha256: cleanHex(raw.sha256),
      tgz_url: trust(raw.tgz_url) ? raw.tgz_url : '',
      tgz_sha256: cleanHex(raw.tgz_sha256),
      manifest_version: Number(raw.manifest_version) || 0,
      min_node: String(raw.min_node || '20'),
      notes: notesObj,
      critical: Boolean(raw.critical),
      release_url: trust(raw.release_url) ? raw.release_url : `https://github.com/${REPO_SLUG}/releases/tag/v${sv.normalized}`,
    };
  }
  if (typeof raw.tag_name === 'string') {
    const sv = parseSemver(raw.tag_name);
    if (!sv) return null;
    const assets = Array.isArray(raw.assets) ? raw.assets : [];
    const zipAsset = assets.find((a) => typeof a?.name === 'string' && a.name.endsWith('.zip'));
    const tgzAsset = assets.find((a) => typeof a?.name === 'string' && (a.name.endsWith('.tgz') || a.name.endsWith('.tar.gz')));
    const extractDigestSha = (asset) => {
      const d = typeof asset?.digest === 'string' ? asset.digest.trim() : '';
      const m = /^sha256:([a-f0-9]{64})$/i.exec(d);
      return m ? m[1].toLowerCase() : '';
    };
    const body = String(raw.body || '').trim().slice(0, 1200);
    return {
      latest: sv.normalized,
      published_at: String(raw.published_at || ''),
      zip_url: trust(zipAsset?.browser_download_url) ? zipAsset.browser_download_url : '',
      sha256: extractDigestSha(zipAsset),
      tgz_url: trust(tgzAsset?.browser_download_url) ? tgzAsset.browser_download_url : '',
      tgz_sha256: extractDigestSha(tgzAsset),
      manifest_version: 0,
      min_node: '20',
      notes: { zh: body, en: body },
      critical: false,
      release_url: trust(raw.html_url) ? raw.html_url : `https://github.com/${REPO_SLUG}/releases/tag/v${sv.normalized}`,
    };
  }
  return null;
}

/**
 * Pure-Node POSIX USTAR `.tgz` extractor with strict path-traversal & symlink rejection.
 * Returns Map<relativePosixPath, Buffer>.
 */
export function extractAllFromTgzBuffer(tgzBuffer) {
  const tar = gunzipSync(tgzBuffer);
  const rawEntries = new Map();
  let offset = 0;
  let totalBytes = 0;
  let paxPath = '';
  let gnuLongName = '';

  while (offset + 512 <= tar.length) {
    const hdr = tar.subarray(offset, offset + 512);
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
    let fullName = paxPath || gnuLongName || (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = '';
    gnuLongName = '';

    const sizeOctal = hdr.subarray(124, 136).toString('utf-8').replace(/\0.*$/, '').trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = hdr[156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + (Number.isFinite(size) && size > 0 ? size : 0);
    const padded = Math.ceil((Number.isFinite(size) && size > 0 ? size : 0) / 512) * 512;
    offset = dataStart + padded;

    if (dataEnd > tar.length) {
      throw new Error('Truncated tar archive entry');
    }

    // PAX extended header ('x') may carry long path
    if (typeFlag === 0x78 /* 'x' */) {
      const paxBody = tar.subarray(dataStart, dataEnd).toString('utf-8');
      const m = /\d+ path=([^\n]+)\n/.exec(paxBody);
      if (m) paxPath = m[1];
      continue;
    }
    // GNU tar LongLink header ('L') carries paths > 100 bytes
    if (typeFlag === 0x4c /* 'L' */) {
      gnuLongName = tar.subarray(dataStart, dataEnd).toString('utf-8').replace(/\0.*$/, '');
      continue;
    }
    // Global PAX header ('g') or directory ('5')
    if (typeFlag === 0x67 /* 'g' */ || typeFlag === 0x35 /* '5' */) continue;

    // Reject symlinks ('2') and hardlinks ('1') strictly!
    if (typeFlag === 0x31 /* '1' */ || typeFlag === 0x32 /* '2' */) {
      throw new Error(`Archive contains forbidden link entry: ${fullName}`);
    }

    // Regular file (0 or '0')
    if (typeFlag !== 0 && typeFlag !== 0x30) continue;

    const cleanName = fullName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (
      !cleanName ||
      cleanName.startsWith('/') ||
      /^[A-Za-z]:\//.test(cleanName) ||
      cleanName.split('/').some((seg) => seg === '..' || seg === '')
    ) {
      throw new Error(`Unsafe archive path rejected: ${fullName}`);
    }

    // Skip macOS AppleDouble metadata (`._*`), `__MACOSX`, and PAX metadata pseudo-entries
    const segs = cleanName.split('/');
    const baseName = segs[segs.length - 1];
    if (
      baseName.startsWith('._') ||
      segs.includes('__MACOSX') ||
      segs.some((seg) => seg === 'PaxHeaders' || seg.startsWith('PaxHeaders.'))
    ) {
      continue;
    }

    totalBytes += size;
    if (rawEntries.size >= MAX_EXTRACT_FILES || totalBytes > MAX_EXTRACT_BYTES) {
      throw new Error('Archive exceeds extraction safety limits');
    }
    rawEntries.set(cleanName, Buffer.from(tar.subarray(dataStart, dataEnd)));
  }

  if (rawEntries.size === 0) {
    throw new Error('Archive contains no files');
  }

  // If every entry shares a single leading directory (e.g. `video-annotator-v0.5.7/`), strip it
  if (!rawEntries.has('plugin.json')) {
    const firstPrefix = Array.from(rawEntries.keys())[0].split('/')[0];
    if (firstPrefix && Array.from(rawEntries.keys()).every((k) => k.startsWith(`${firstPrefix}/`))) {
      const stripped = new Map();
      for (const [k, v] of rawEntries.entries()) {
        const nextK = k.slice(firstPrefix.length + 1);
        if (nextK) stripped.set(nextK, v);
      }
      return stripped;
    }
  }
  return rawEntries;
}

export function getCachedUpdateStatusSync({
  dataDir = null,
  pluginRoot = REPO_ROOT,
  pluginJsonPath = undefined,
  bootVersion = '',
  nowMs = Date.now(),
} = {}) {
  const pkgPath = pluginJsonPath || join(pluginRoot, 'plugin.json');
  const diskVersion = getLocalVersion(pkgPath);
  const runningVersion = bootVersion ? String(bootVersion).replace(/^[vV]/, '') : diskVersion;
  const st = readUpdateStateSync(dataDir);
  const latest = typeof st.latest === 'string' ? st.latest : '';
  const hasUpdate = Boolean(latest && compareSemver(latest, diskVersion) > 0);
  const critical = Boolean(st.critical);
  const skipped = !critical && Boolean(latest && st.skipped_version === latest);
  const snoozed = Boolean(st.snoozed_until && nowMs < Number(st.snoozed_until));

  const needsRestart =
    (Boolean(bootVersion) && compareSemver(diskVersion, runningVersion) !== 0) ||
    (Boolean(st.needs_restart) && Boolean(st.installed_version) && compareSemver(st.installed_version, runningVersion) !== 0);
  const justUpdated =
    Boolean(st.needs_restart) &&
    Boolean(st.installed_version) &&
    compareSemver(st.installed_version, runningVersion) === 0;

  const backup = findLatestBackupSync(dataDir);
  const rawBackupVer = backup?.meta?.from_version || '';
  const backupVersion =
    rawBackupVer &&
    compareSemver(rawBackupVer, runningVersion) !== 0 &&
    compareSemver(rawBackupVer, diskVersion) !== 0
      ? rawBackupVer
      : '';
  const gitBlocked = existsSync(join(pluginRoot, '.git')) && process.env.VA_UPDATE_BLOCK_GIT === '1';

  return {
    current: runningVersion,
    disk_version: diskVersion,
    latest: latest || diskVersion,
    has_update: hasUpdate,
    visible: hasUpdate && !skipped && !snoozed && !needsRestart,
    checking: checkingInFlight,
    needs_restart: needsRestart,
    just_updated: justUpdated,
    installed_version: st.installed_version || '',
    backup_version: backupVersion,
    can_apply: Boolean(st.tgz_url && st.tgz_sha256) && !gitBlocked,
    critical,
    notes: st.notes && typeof st.notes === 'object' ? st.notes : { zh: '', en: '' },
    zip_url: st.zip_url || '',
    sha256: st.sha256 || '',
    tgz_url: st.tgz_url || '',
    tgz_sha256: st.tgz_sha256 || '',
    min_node: st.min_node || '20',
    release_url: st.release_url || RELEASE_PAGE_URL,
    published_at: st.published_at || '',
    last_check_at: Number(st.last_check_at) || 0,
    skipped_version: st.skipped_version || '',
    snoozed_until: Number(st.snoozed_until) || 0,
    hook_notified_version: st.hook_notified_version || '',
    is_git_repo: gitBlocked,
  };
}

export async function checkForUpdate({
  force = false,
  timeoutMs = 5000,
  endpoints = null,
  dataDir = null,
  pluginRoot = REPO_ROOT,
  pluginJsonPath = undefined,
  bootVersion = '',
  allowLocalhostForTest = false,
} = {}) {
  const now = Date.now();
  const cached = getCachedUpdateStatusSync({ dataDir, pluginRoot, pluginJsonPath, bootVersion, nowMs: now });
  if (!force && cached.last_check_at > 0 && now - cached.last_check_at < CHECK_INTERVAL_MS) {
    return { ...cached, from_cache: true };
  }

  const urls = Array.isArray(endpoints) && endpoints.length > 0 ? endpoints : [DEFAULT_LATEST_JSON_URL, DEFAULT_API_LATEST_URL];
  const userAgent = `video-annotator/${cached.current}`;
  let lastErr = '';
  checkingInFlight = true;
  try {
    for (const url of urls) {
      try {
        const raw = await fetchJson(url, timeoutMs, userAgent);
        const norm = normalizeReleasePayload(raw, { allowLocalhostForTest });
        if (!norm) {
          lastErr = 'Invalid release metadata';
          continue;
        }
        const prev = readUpdateStateSync(dataDir);
        writeUpdateStateSync({ ...prev, ...norm, last_check_at: Date.now() }, dataDir);
        return {
          ...getCachedUpdateStatusSync({ dataDir, pluginRoot, pluginJsonPath, bootVersion }),
          from_cache: false,
        };
      } catch (err) {
        lastErr = String(err?.message || err);
      }
    }
  } finally {
    checkingInFlight = false;
  }

  return { ...cached, checking: false, from_cache: true, error: lastErr || 'Update check failed' };
}

export function dismissUpdate({
  mode = 'snooze',
  version = '',
  hours = 24,
  dataDir = null,
  pluginRoot = REPO_ROOT,
  pluginJsonPath = undefined,
  bootVersion = '',
} = {}) {
  const prev = readUpdateStateSync(dataDir);
  const next = { ...prev };
  if (mode === 'skip') {
    if (!prev.critical && version) {
      next.skipped_version = String(version).replace(/^[vV]/, '');
    }
  } else if (mode === 'ack_installed') {
    next.needs_restart = false;
  } else {
    const h = Math.max(1, Math.min(168, Number(hours) || 24));
    next.snoozed_until = Date.now() + h * 60 * 60 * 1000;
  }
  writeUpdateStateSync(next, dataDir);
  return getCachedUpdateStatusSync({ dataDir, pluginRoot, pluginJsonPath, bootVersion });
}

export function markHookNotifiedSync(version, dataDir = null) {
  if (!version) return;
  const prev = readUpdateStateSync(dataDir);
  const clean = String(version).replace(/^[vV]/, '');
  if (prev.hook_notified_version === clean) return;
  writeUpdateStateSync({ ...prev, hook_notified_version: clean }, dataDir);
}

function safeResolveUnderRoot(rootDir, relPosix) {
  const rootAbs = resolve(rootDir);
  const dest = resolve(rootAbs, ...relPosix.split('/'));
  const rel = relative(rootAbs, dest);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refusing path outside plugin root: ${relPosix}`);
  }
  return dest;
}

function pruneOldBackups(updatesDir, keepName) {
  try {
    for (const name of readdirSync(updatesDir)) {
      if (name.startsWith('backup-') && name !== keepName) {
        rmSync(join(updatesDir, name), { recursive: true, force: true });
      }
    }
  } catch {}
}

/**
 * Atomic per-file self-update and rollback engine (safe on Windows, macOS, and Linux).
 */
export async function applyUpdate({
  rollback = false,
  pluginRoot = REPO_ROOT,
  dataDir = null,
  endpoints = null,
  allowLocalhostForTest = false,
  writeFileHook = null,
  onProgress = null,
} = {}) {
  const emit = (phase, pct, extra = {}) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ phase, pct, ...extra }); } catch {}
    }
  };

  const rootAbs = resolve(pluginRoot);
  const hasGitDir = existsSync(join(rootAbs, '.git'));
  if (hasGitDir && process.env.VA_UPDATE_BLOCK_GIT === '1') {
    const msg = 'Self-update is disabled via VA_UPDATE_BLOCK_GIT=1.';
    emit('error', 0, { error: msg });
    return { ok: false, code: 'GIT_REPO', error: msg };
  }
  // Protect developer working trees with uncommitted local edits (skip once .va-manifest.json marks a managed self-update)
  if (hasGitDir && !existsSync(join(rootAbs, MANIFEST_FILENAME))) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', rootAbs, 'status', '--porcelain'], {
        env: AUGMENTED_ENV,
        timeout: 3000,
      });
      if (String(stdout || '').trim()) {
        const msg = 'Uncommitted local git changes detected; commit or stash them before applying a self-update.';
        emit('error', 0, { error: msg });
        return { ok: false, code: 'GIT_DIRTY', error: msg };
      }
    } catch {}
  }

  if (applyInFlight) {
    return { ok: false, code: 'BUSY', error: 'Another update is already in progress' };
  }
  applyInFlight = true;

  const updatesDir = updatesRootDir(dataDir);
  mkdirSync(updatesDir, { recursive: true });
  const lockFile = join(updatesDir, 'update.lock');
  const writePluginFile = (dst, buf) => {
    const isExec = buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21; // '#!' shebang
    atomicWriteBuffer(dst, buf, { mode: isExec ? 0o755 : 0o644 });
  };
  const writeOne = writeFileHook || writePluginFile;

  try {
    return await withFileLock(
      lockFile,
      async () => {
        if (rollback) {
          emit('install', 30);
          const backup = findLatestBackupSync(dataDir);
          if (!backup) {
            const msg = 'No backup version available for rollback';
            emit('error', 0, { error: msg });
            return { ok: false, code: 'NO_BACKUP', error: msg };
          }
          const { dir: backupDir, meta } = backup;
          const filesRoot = join(backupDir, 'files');
          const restoredList = Array.isArray(meta.backed_up_files) ? meta.backed_up_files : [];
          const addedList = Array.isArray(meta.added_files) ? meta.added_files : [];

          for (const rel of restoredList) {
            const src = join(filesRoot, ...rel.split('/'));
            const dst = safeResolveUnderRoot(rootAbs, rel);
            if (existsSync(src)) {
              writeOne(dst, readFileSync(src));
            }
          }
          for (const rel of addedList) {
            const dst = safeResolveUnderRoot(rootAbs, rel);
            if (existsSync(dst)) {
              try { unlinkSync(dst); } catch {}
            }
          }
          // Consume the backup directory after successful rollback so UI never offers rolling back to current version
          try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
          const prev = readUpdateStateSync(dataDir);
          writeUpdateStateSync({
            ...prev,
            installed_version: meta.from_version,
            installed_at: Date.now(),
            needs_restart: true,
          }, dataDir);
          emit('done', 100);
          return {
            ok: true,
            rollback: true,
            from_version: meta.to_version,
            to_version: meta.from_version,
            needs_restart: true,
          };
        }

      // 1. Check latest metadata
      emit('check', 5);
      const status = await checkForUpdate({
        force: true,
        endpoints,
        dataDir,
        pluginRoot: rootAbs,
        allowLocalhostForTest,
      });
      if (!status.has_update) {
        emit('done', 100);
        return { ok: true, already_latest: true, current: status.disk_version, latest: status.latest };
      }

      const curNodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
      const reqNodeMajor = Number(String(status.min_node || '20').split('.')[0]) || 20;
      if (curNodeMajor < reqNodeMajor) {
        const msg = `Node.js ${reqNodeMajor}+ is required (current ${process.versions.node})`;
        emit('error', 0, { error: msg });
        return { ok: false, code: 'MIN_NODE', error: msg };
      }
      if (!status.tgz_url || !isTrustedDownloadUrl(status.tgz_url, { allowLocalhostForTest })) {
        const msg = 'Release metadata is missing a trusted .tgz download URL';
        emit('error', 0, { error: msg });
        return { ok: false, code: 'NO_TGZ_URL', error: msg };
      }
      if (!status.tgz_sha256) {
        const msg = 'Release metadata is missing tgz_sha256 checksum';
        emit('error', 0, { error: msg });
        return { ok: false, code: 'NO_SHA256', error: msg };
      }

      // 2. Download .tgz
      emit('download', 10);
      const tgzBuf = await downloadBinary(status.tgz_url, {
        maxBytes: MAX_DOWNLOAD_BYTES,
        timeoutMs: 45000,
        userAgent: `video-annotator/${status.disk_version}`,
        verifyUrl: (u) => isTrustedDownloadUrl(u, { allowLocalhostForTest }),
        onProgress: (pct) => emit('download', 10 + Math.round(pct * 0.55)),
      });

      // 3. Verify SHA-256 & extract safely
      emit('verify', 70);
      const actualSha = sha256Hex(tgzBuf);
      if (actualSha !== status.tgz_sha256.toLowerCase()) {
        const msg = `SHA-256 mismatch (expected ${status.tgz_sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…)`;
        emit('error', 0, { error: msg });
        return { ok: false, code: 'SHA256_MISMATCH', error: msg };
      }

      const filesMap = extractAllFromTgzBuffer(tgzBuf);
      const pkgBuf = filesMap.get('plugin.json');
      if (!pkgBuf) {
        throw new Error('Archive is missing plugin.json');
      }
      const pkg = JSON.parse(pkgBuf.toString('utf-8'));
      const pkgVer = String(pkg?.version || '').replace(/^[vV]/, '');
      if (pkg?.name !== 'video-annotator' || pkgVer !== status.latest) {
        throw new Error(`Archive plugin.json mismatch (${pkg?.name}@${pkgVer} vs video-annotator@${status.latest})`);
      }

      // 4. Compute obsolete files via .va-manifest.json (user-added files are NEVER deleted)
      const oldVer = status.disk_version;
      const oldManifestPath = join(rootAbs, MANIFEST_FILENAME);
      let oldManifestFiles = [];
      if (existsSync(oldManifestPath)) {
        try {
          const parsedM = JSON.parse(readFileSync(oldManifestPath, 'utf-8'));
          if (parsedM && parsedM.files && typeof parsedM.files === 'object') {
            oldManifestFiles = Object.keys(parsedM.files);
          }
        } catch {}
      }
      const obsoleteFiles = oldManifestFiles.filter((rel) => !filesMap.has(rel));

      // 5. Backup overwritten & obsolete files
      emit('install', 80);
      const backupName = `backup-${oldVer}-${Date.now()}`;
      const backupDir = join(updatesDir, backupName);
      const backupFilesRoot = join(backupDir, 'files');
      mkdirSync(backupFilesRoot, { recursive: true });

      const backedUpFiles = [];
      const addedFiles = [];
      for (const rel of filesMap.keys()) {
        const dst = safeResolveUnderRoot(rootAbs, rel);
        if (existsSync(dst)) {
          atomicWriteBuffer(join(backupFilesRoot, ...rel.split('/')), readFileSync(dst));
          backedUpFiles.push(rel);
        } else {
          addedFiles.push(rel);
        }
      }
      for (const rel of obsoleteFiles) {
        const dst = safeResolveUnderRoot(rootAbs, rel);
        if (existsSync(dst)) {
          atomicWriteBuffer(join(backupFilesRoot, ...rel.split('/')), readFileSync(dst));
          backedUpFiles.push(rel);
        }
      }
      atomicWriteJson(join(backupDir, '.va-backup-meta.json'), {
        from_version: oldVer,
        to_version: status.latest,
        created_at: new Date().toISOString(),
        backed_up_files: backedUpFiles,
        added_files: addedFiles,
      });

      // 6. Per-file atomic overwrite + obsolete removal, with automatic byte-for-byte restore on failure
      const writtenFiles = [];
      try {
        const entries = Array.from(filesMap.entries());
        for (let i = 0; i < entries.length; i++) {
          const [rel, buf] = entries[i];
          const dst = safeResolveUnderRoot(rootAbs, rel);
          writeOne(dst, buf);
          writtenFiles.push(rel);
          if (i % 8 === 0) emit('install', 82 + Math.round(((i + 1) / entries.length) * 14));
        }
        for (const rel of obsoleteFiles) {
          const dst = safeResolveUnderRoot(rootAbs, rel);
          if (existsSync(dst)) unlinkSync(dst);
        }
      } catch (installErr) {
        // Restore every backed-up file and remove any newly added files
        for (const rel of backedUpFiles) {
          const src = join(backupFilesRoot, ...rel.split('/'));
          const dst = safeResolveUnderRoot(rootAbs, rel);
          if (existsSync(src)) {
            try { writePluginFile(dst, readFileSync(src)); } catch {}
          }
        }
        for (const rel of addedFiles) {
          if (writtenFiles.includes(rel)) {
            const dst = safeResolveUnderRoot(rootAbs, rel);
            if (existsSync(dst)) {
              try { unlinkSync(dst); } catch {}
            }
          }
        }
        // Clean up failed-attempt backup so it never leaks or shadows a valid previous backup
        try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
        const msg = `Install failed (restored v${oldVer}): ${String(installErr?.message || installErr)}`;
        emit('error', 0, { error: msg, restored: true });
        return { ok: false, code: 'INSTALL_FAILED', restored: true, error: msg };
      }

      // 7. Prune old backups & record state
      pruneOldBackups(updatesDir, backupName);
      const prev = readUpdateStateSync(dataDir);
      writeUpdateStateSync({
        ...prev,
        installed_version: status.latest,
        installed_at: Date.now(),
        needs_restart: true,
      }, dataDir);
      emit('done', 100);
      return {
        ok: true,
        from_version: oldVer,
        to_version: status.latest,
        files_written: writtenFiles.length,
        files_removed: obsoleteFiles.length,
        needs_restart: true,
      };
      },
      60000
    );
  } catch (err) {
    const msg = String(err?.message || err);
    emit('error', 0, { error: msg });
    return { ok: false, code: 'ERROR', error: msg };
  } finally {
    applyInFlight = false;
  }
}
