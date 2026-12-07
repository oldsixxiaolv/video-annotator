/**
 * Lightweight, non-blocking release update checker for Video Annotator (Tier 1).
 * - Checks GitHub Releases `latest.json` (CDN, no API rate limit) with fallback to GitHub Releases API.
 * - Strictly throttled to at most once every 24h (unless `force: true`), 3s timeout, silent on offline/errors.
 * - Zero-network cached reads (`getCachedUpdateStatusSync`) for Sidecar `/api/update-status` and PreInvocation hook.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteJson, AUGMENTED_ENV } from './fs_atomic.mjs';
import { resolveDataDir } from './registry.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export const REPO_SLUG = 'oldsixxiaolv/video-annotator';
export const DEFAULT_LATEST_JSON_URL = `https://github.com/${REPO_SLUG}/releases/latest/download/latest.json`;
export const DEFAULT_API_LATEST_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
export const RELEASE_PAGE_URL = `https://github.com/${REPO_SLUG}/releases/latest`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
  if (!pa.pre) return 1; // stable > prerelease
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

export function isTrustedDownloadUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'github.com') return u.pathname.startsWith(`/${REPO_SLUG}/`);
    if (host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com') return true;
    return false;
  } catch {
    return false;
  }
}

function stateFilePath(dataDir = null) {
  return join(dataDir ? resolve(dataDir) : resolveDataDir(), 'update_state.json');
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

function nodeHttpGetText(url, timeoutMs, userAgent, redirectsLeft = 4) {
  return new Promise((resolveText, rejectText) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectText(err);
      else resolveText(val);
    };
    const req = mod.get(
      url,
      { headers: { 'User-Agent': userAgent, Accept: 'application/json' }, timeout: timeoutMs },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            done(new Error('Too many redirects'));
            return;
          }
          const next = new URL(res.headers.location, url).href;
          nodeHttpGetText(next, timeoutMs, userAgent, redirectsLeft - 1).then((v) => done(null, v), (e) => done(e));
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          done(new Error(`HTTP ${code}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > 512 * 1024) {
            req.destroy();
            done(new Error('Response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => done(null, Buffer.concat(chunks).toString('utf-8')));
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

async function fetchJson(url, timeoutMs, userAgent) {
  const parsed = new URL(url);
  // Local test mocks (`http://127.0.0.1`) go directly via Node http.get; HTTPS tries OS curl first for proxy parity.
  if (parsed.protocol === 'https:') {
    try {
      const sec = Math.max(1, Math.ceil(timeoutMs / 1000));
      const { stdout } = await execFileAsync(
        'curl',
        ['-fsSL', '--max-time', String(sec), '-H', `User-Agent: ${userAgent}`, '-H', 'Accept: application/json', url],
        { env: AUGMENTED_ENV, timeout: timeoutMs + 500, maxBuffer: 512 * 1024 }
      );
      return JSON.parse(stdout);
    } catch {
      // Fallback to pure Node https.get if curl is unavailable or fails
    }
  }
  const text = await nodeHttpGetText(url, timeoutMs, userAgent);
  return JSON.parse(text);
}

function normalizeReleasePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Format A: latest.json
  if (typeof raw.version === 'string') {
    const sv = parseSemver(raw.version);
    if (!sv) return null;
    const notesObj =
      raw.notes && typeof raw.notes === 'object'
        ? { zh: String(raw.notes.zh || '').trim(), en: String(raw.notes.en || '').trim() }
        : { zh: String(raw.notes || '').trim(), en: String(raw.notes || '').trim() };
    const zipUrl = isTrustedDownloadUrl(raw.zip_url) ? raw.zip_url : '';
    return {
      latest: sv.normalized,
      published_at: String(raw.published_at || ''),
      zip_url: zipUrl,
      sha256: typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(raw.sha256) ? raw.sha256.toLowerCase() : '',
      min_node: String(raw.min_node || '20'),
      notes: notesObj,
      critical: Boolean(raw.critical),
      release_url: isTrustedDownloadUrl(raw.release_url) ? raw.release_url : `https://github.com/${REPO_SLUG}/releases/tag/v${sv.normalized}`,
    };
  }
  // Format B: GitHub Releases API fallback
  if (typeof raw.tag_name === 'string') {
    const sv = parseSemver(raw.tag_name);
    if (!sv) return null;
    const assets = Array.isArray(raw.assets) ? raw.assets : [];
    const zipAsset = assets.find((a) => typeof a?.name === 'string' && a.name.endsWith('.zip'));
    const zipUrl = isTrustedDownloadUrl(zipAsset?.browser_download_url) ? zipAsset.browser_download_url : '';
    const body = String(raw.body || '').trim().slice(0, 1200);
    return {
      latest: sv.normalized,
      published_at: String(raw.published_at || ''),
      zip_url: zipUrl,
      sha256: '',
      min_node: '20',
      notes: { zh: body, en: body },
      critical: false,
      release_url: isTrustedDownloadUrl(raw.html_url) ? raw.html_url : `https://github.com/${REPO_SLUG}/releases/tag/v${sv.normalized}`,
    };
  }
  return null;
}

export function getCachedUpdateStatusSync({ dataDir = null, pluginJsonPath = undefined, nowMs = Date.now() } = {}) {
  const current = getLocalVersion(pluginJsonPath);
  const st = readUpdateStateSync(dataDir);
  const latest = typeof st.latest === 'string' ? st.latest : '';
  const hasUpdate = Boolean(latest && compareSemver(latest, current) > 0);
  const critical = Boolean(st.critical);
  const skipped = !critical && Boolean(latest && st.skipped_version === latest);
  const snoozed = Boolean(st.snoozed_until && nowMs < Number(st.snoozed_until));
  return {
    current,
    latest: latest || current,
    has_update: hasUpdate,
    visible: hasUpdate && !skipped && !snoozed,
    critical,
    notes: st.notes && typeof st.notes === 'object' ? st.notes : { zh: '', en: '' },
    zip_url: st.zip_url || '',
    sha256: st.sha256 || '',
    release_url: st.release_url || RELEASE_PAGE_URL,
    published_at: st.published_at || '',
    last_check_at: Number(st.last_check_at) || 0,
    skipped_version: st.skipped_version || '',
    snoozed_until: Number(st.snoozed_until) || 0,
    hook_notified_version: st.hook_notified_version || '',
    is_git_repo: existsSync(join(REPO_ROOT, '.git')),
  };
}

export async function checkForUpdate({
  force = false,
  timeoutMs = 3000,
  endpoints = null,
  dataDir = null,
  pluginJsonPath = undefined,
} = {}) {
  const now = Date.now();
  const cached = getCachedUpdateStatusSync({ dataDir, pluginJsonPath, nowMs: now });
  if (!force && cached.last_check_at > 0 && now - cached.last_check_at < CHECK_INTERVAL_MS) {
    return { ...cached, from_cache: true };
  }

  const urls = Array.isArray(endpoints) && endpoints.length > 0 ? endpoints : [DEFAULT_LATEST_JSON_URL, DEFAULT_API_LATEST_URL];
  const userAgent = `video-annotator/${cached.current}`;
  let lastErr = '';

  for (const url of urls) {
    try {
      const raw = await fetchJson(url, timeoutMs, userAgent);
      const norm = normalizeReleasePayload(raw);
      if (!norm) {
        lastErr = 'Invalid release metadata';
        continue;
      }
      const prev = readUpdateStateSync(dataDir);
      const nextState = {
        ...prev,
        ...norm,
        last_check_at: Date.now(),
      };
      writeUpdateStateSync(nextState, dataDir);
      return {
        ...getCachedUpdateStatusSync({ dataDir, pluginJsonPath }),
        from_cache: false,
      };
    } catch (err) {
      lastErr = String(err?.message || err);
    }
  }

  return { ...cached, from_cache: true, error: lastErr || 'Update check failed' };
}

export function dismissUpdate({ mode = 'snooze', version = '', hours = 24, dataDir = null, pluginJsonPath = undefined } = {}) {
  const prev = readUpdateStateSync(dataDir);
  const next = { ...prev };
  if (mode === 'skip') {
    if (!prev.critical && version) {
      next.skipped_version = String(version).replace(/^[vV]/, '');
    }
  } else {
    const h = Math.max(1, Math.min(168, Number(hours) || 24));
    next.snoozed_until = Date.now() + h * 60 * 60 * 1000;
  }
  writeUpdateStateSync(next, dataDir);
  return getCachedUpdateStatusSync({ dataDir, pluginJsonPath });
}

export function markHookNotifiedSync(version, dataDir = null) {
  if (!version) return;
  const prev = readUpdateStateSync(dataDir);
  if (prev.hook_notified_version === version) return;
  writeUpdateStateSync({ ...prev, hook_notified_version: String(version).replace(/^[vV]/, '') }, dataDir);
}
