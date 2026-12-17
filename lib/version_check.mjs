/**
 * Strictly read-only GitHub Release version checker for Video Annotator.
 * - Pure Node.js 20+ ESM, zero external dependencies.
 * - Triggered ONLY on explicit user Refresh (`GET /api/check-release`) — zero background polling,
 *   zero binary downloads, zero filesystem writes, and zero self-modification of plugin files.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO_SLUG = 'oldsixxiaolv/video-annotator';
export const DEFAULT_LATEST_JSON_URL = `https://github.com/${REPO_SLUG}/releases/latest/download/latest.json`;
export const DEFAULT_API_LATEST_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
export const RELEASE_PAGE_URL = `https://github.com/${REPO_SLUG}/releases/latest`;
export const RELEASE_URL_PREFIX = `https://github.com/${REPO_SLUG}/releases/`;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const MAX_META_BYTES = 256 * 1024;
const MAX_NOTES_CHARS = 1200;

let cachedLocalVersion = '';

export function getLocalVersion() {
  if (cachedLocalVersion) return cachedLocalVersion;
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    const ver = String(pkg?.version || '').trim();
    if (SEMVER_RE.test(ver)) {
      cachedLocalVersion = ver.replace(/^v/, '');
      return cachedLocalVersion;
    }
  } catch {}
  return '0.0.0';
}

function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** Compare two semver strings: returns 1 if a > b, -1 if a < b, 0 if equal (or invalid). */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1; // stable > prerelease
  if (pb.pre.length === 0) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

function sanitizeReleaseUrl(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith(RELEASE_URL_PREFIX)) return s;
  return RELEASE_PAGE_URL;
}

function trimNotes(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.length <= MAX_NOTES_CHARS) return clean;
  return `${clean.slice(0, MAX_NOTES_CHARS).trimEnd()}…`;
}

function splitBilingualBody(body) {
  const raw = String(body || '').trim();
  if (!raw) return { zh: '', en: '' };
  const enM = raw.match(/###\s+English\s*\r?\n([\s\S]*?)(?=\r?\n###\s+|$)/);
  const zhM = raw.match(/###\s+中文\s*\r?\n([\s\S]*?)(?=\r?\n###\s+|$)/);
  const en = trimNotes(enM ? enM[1] : raw);
  const zh = trimNotes(zhM ? zhM[1] : en);
  return { zh, en };
}

function normalizeReleasePayload(data) {
  if (!data || typeof data !== 'object') return null;
  const rawVer = String(data.version || data.tag_name || '').trim();
  const parsed = parseSemver(rawVer);
  if (!parsed) return null;
  const version = rawVer.replace(/^v/, '');
  const releaseUrl = sanitizeReleaseUrl(data.release_url || data.html_url);
  const publishedAt = String(data.published_at || '').trim();

  let notes = { zh: '', en: '' };
  if (data.notes && typeof data.notes === 'object') {
    const en = trimNotes(data.notes.en || data.notes.zh || '');
    const zh = trimNotes(data.notes.zh || en);
    notes = { zh, en };
  } else if (typeof data.body === 'string' && data.body.trim()) {
    notes = splitBilingualBody(data.body);
  }

  return {
    version,
    release_url: releaseUrl,
    published_at: publishedAt,
    notes,
  };
}

function isAllowedCheckUrl(rawUrl, allowLocalOverride = false) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:') return true;
    if (allowLocalOverride && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function fetchJsonWithTimeout(url, { timeoutMs = 5000, userAgent = 'video-annotator', allowLocalOverride = false } = {}) {
  if (!isAllowedCheckUrl(url, allowLocalOverride)) {
    throw new Error('Blocked non-HTTPS release check URL');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || 5000));
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': userAgent,
        'Cache-Control': 'no-cache',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cl = Number(res.headers.get('content-length') || 0);
    if (cl > MAX_META_BYTES) throw new Error('Release metadata too large');
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_META_BYTES) {
      throw new Error('Release metadata too large');
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkLatestRelease({
  currentVersion = getLocalVersion(),
  latestJsonUrl = '',
  apiLatestUrl = '',
  timeoutMs = 5000,
} = {}) {
  const cur = String(currentVersion || getLocalVersion()).trim().replace(/^v/, '') || '0.0.0';
  const envOverride = String(process.env.VIDEO_ANNOTATOR_RELEASE_CHECK_URL || '').trim();
  const hasExplicitOverride = Boolean(latestJsonUrl || envOverride);
  const primaryUrl = latestJsonUrl || envOverride || DEFAULT_LATEST_JSON_URL;
  const fallbackUrl = apiLatestUrl || (hasExplicitOverride ? '' : DEFAULT_API_LATEST_URL);
  const userAgent = `video-annotator/${cur}`;

  const urls = [primaryUrl, fallbackUrl].filter(Boolean);
  let lastError = 'unreachable';

  for (const url of urls) {
    try {
      const payload = await fetchJsonWithTimeout(url, {
        timeoutMs,
        userAgent,
        allowLocalOverride: hasExplicitOverride,
      });
      const parsed = normalizeReleasePayload(payload);
      if (!parsed) {
        lastError = 'invalid_release_payload';
        continue;
      }
      return {
        ok: true,
        current_version: cur,
        latest_version: parsed.version,
        update_available: compareSemver(parsed.version, cur) > 0,
        release_url: parsed.release_url,
        published_at: parsed.published_at,
        notes: parsed.notes,
        checked_at: new Date().toISOString(),
      };
    } catch (err) {
      lastError = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err || 'fetch_failed');
    }
  }

  return {
    ok: false,
    current_version: cur,
    latest_version: '',
    update_available: false,
    release_url: RELEASE_PAGE_URL,
    published_at: '',
    notes: { zh: '', en: '' },
    error: lastError,
    checked_at: new Date().toISOString(),
  };
}
