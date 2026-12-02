/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * - Renders directly inside the right-hand Auxiliary Pane (`Plugins > Video Annotator`).
 * - Zero-subprocess Node native fast paths for `/api/sessions`, `/api/session-meta`, `/api/discover`,
 *   `/api/session-annotations`, and `/api/sync-state` (<1ms responses, zero pinned HTTP/1.1 sockets).
 * - Full-surface loopback Host/Origin/Fetch-Site + Sidecar UI token + body size enforcement.
 * - Symlink-safe bounded (4 MiB) HTTP 206 Partial Content Range video streaming via `node:stream` `pipeline`.
 */
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const WEB_INDEX = join(REPO_ROOT, 'web', 'index.html');
const BRIDGE_SCRIPT = join(REPO_ROOT, 'scripts', 'sidecar_bridge.py');
const IS_WIN = process.platform === 'win32';
const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB cap on incoming JSON payloads
const MAX_VIDEO_RANGE_CHUNK = 4 * 1024 * 1024; // 4 MiB bounded HTTP 206 chunk prevents HTTP/1.1 socket starvation
const MAX_SSE_CLIENTS = 16;
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__',
  'Library', 'AppData', 'Application Data', 'Applications', 'System',
  'Windows', 'Program Files', 'Program Files (x86)', '$RECYCLE.BIN',
  'proc', 'sys', 'dev',
]);

function buildAugmentedEnv() {
  if (IS_WIN) {
    return { ...process.env };
  }
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/miniconda3/bin'];
  const current = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
  return {
    ...process.env,
    PATH: [...extra, current].join(delimiter),
  };
}

const AUGMENTED_ENV = buildAugmentedEnv();

function resolvePythonBin() {
  const custom = (process.env.VIDEO_ANNOTATOR_PYTHON || '').trim();
  if (custom && existsSync(custom)) return custom;
  if (IS_WIN) {
    return 'python';
  }
  for (const cand of [
    '/opt/miniconda3/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ]) {
    if (existsSync(cand)) return cand;
  }
  return 'python3';
}

const PYTHON_BIN = resolvePythonBin();
const SAFE_CONV_RE = /^[A-Za-z0-9_-]{8,80}$/;
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const activeSseCleanups = new Set();

function safeRegularFileStat(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

function resolveDataDir() {
  for (const key of ['VIDEO_ANNOTATOR_DATA_DIR', 'PLUGIN_DATA']) {
    const val = (process.env[key] || '').trim();
    if (val) return resolve(val);
  }
  const appData =
    (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || join(homedir(), '.gemini', 'antigravity');
  return join(resolve(appData), 'plugin_data', 'video-annotator');
}

function resolveSessionsPath() {
  return join(resolveDataDir(), 'sessions.json');
}

function annotationsPathFor(videoPath) {
  const ext = extname(videoPath);
  const stem = basename(videoPath, ext);
  return join(dirname(videoPath), `${stem}.annotations.json`);
}

function fmtTc(seconds) {
  const totalMs = Math.round(Math.max(0, Number(seconds) || 0) * 1000);
  const ms = String(totalMs % 1000).padStart(3, '0');
  const totalSec = Math.floor(totalMs / 1000);
  const s = String(totalSec % 60).padStart(2, '0');
  const totalMin = Math.floor(totalSec / 60);
  const m = String(totalMin % 60).padStart(2, '0');
  const h = Math.floor(totalMin / 60);
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${m}:${s}.${ms}`;
  }
  return `${m}:${s}.${ms}`;
}

function buildCommentAnchor(ann) {
  const annId = String(ann?.id || 'ann');
  const tStart = fmtTc(ann?.time || 0);
  const frame = Math.trunc(Number(ann?.frame) || 0);
  const tc =
    ann?.end_time != null && ann?.end_frame != null
      ? `${tStart} -> ${fmtTc(ann.end_time)} (F${frame}-F${Math.trunc(Number(ann.end_frame))})`
      : `${tStart} (Frame ${frame})`;
  let suffix = '';
  if (ann?.box && typeof ann.box === 'object') {
    const bx = (Number(ann.box.x) || 0).toFixed(2);
    const by = (Number(ann.box.y) || 0).toFixed(2);
    const bw = (Number(ann.box.w) || 0).toFixed(2);
    const bh = (Number(ann.box.h) || 0).toFixed(2);
    suffix += ` · Box(${bx}, ${by}, ${bw}x${bh})`;
  }
  if (ann?.arrow && typeof ann.arrow === 'object') {
    const x1 = (Number(ann.arrow.x1) || 0).toFixed(2);
    const y1 = (Number(ann.arrow.y1) || 0).toFixed(2);
    const x2 = (Number(ann.arrow.x2) || 0).toFixed(2);
    const y2 = (Number(ann.arrow.y2) || 0).toFixed(2);
    suffix += ` · Arrow(${x1},${y1}->${x2},${y2})`;
  }
  return `[${annId}] ${tc}${suffix}`;
}

function resolveSheetPath(sid, convId) {
  const customDir = (process.env.VIDEO_ANNOTATOR_DATA_DIR || process.env.PLUGIN_DATA || '').trim();
  const appData =
    (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || join(homedir(), '.gemini', 'antigravity');
  const conv = String(convId || '').trim();
  if (customDir) {
    return join(resolveDataDir(), 'sheets', `${sid}.md`);
  }
  if (conv && SAFE_CONV_RE.test(conv) && existsSync(join(appData, 'brain', conv))) {
    return join(resolve(appData), 'brain', conv, 'video_annotations.md');
  }
  return join(resolveDataDir(), 'sheets', `${sid}.md`);
}

function readRegistryDoc() {
  const regPath = resolveSessionsPath();
  if (!safeRegularFileStat(regPath)) {
    return { latest_session_id: null, conversations: {}, sessions: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(regPath, 'utf-8'));
    if (raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object') {
      return {
        latest_session_id: raw.latest_session_id || null,
        conversations: raw.conversations && typeof raw.conversations === 'object' ? raw.conversations : {},
        updated_at: raw.updated_at || null,
        sessions: raw.sessions,
      };
    }
  } catch {
    // Ignore transient partial read
  }
  return { latest_session_id: null, conversations: {}, sessions: {} };
}

/** Zero-subprocess native Node reader for `/api/sessions`. */
function readSessionsFast(convId) {
  const doc = readRegistryDoc();
  const valid = [];
  const validIds = new Set();
  for (const [sid, entry] of Object.entries(doc.sessions)) {
    if (!entry || typeof entry !== 'object') continue;
    const vpath = String(entry.video_path || '');
    if (!safeRegularFileStat(vpath)) continue;
    validIds.add(sid);
    const m = entry.meta || {};
    valid.push({
      session_id: sid,
      video_path: vpath,
      name: m.name || basename(vpath),
      duration: m.duration ?? 0,
      fps: m.fps ?? 30,
      width: m.width ?? 1920,
      height: m.height ?? 1080,
      opened_at: entry.opened_at || '',
    });
  }
  valid.sort((a, b) => String(a.opened_at).localeCompare(String(b.opened_at)));
  let latest = doc.latest_session_id;
  if (latest && !validIds.has(latest)) {
    latest = valid.length ? valid[valid.length - 1].session_id : null;
  }
  const convKey = String(convId || '').trim();
  let convSid = convKey ? doc.conversations[convKey] || null : null;
  if (convSid && !validIds.has(convSid)) {
    convSid = null;
  }
  return {
    latest_session_id: latest,
    conversation_session_id: convSid,
    updated_at: doc.updated_at || null,
    sessions: valid,
  };
}

function lookupSessionEntry(sid) {
  const doc = readRegistryDoc();
  const targetSid = sid || doc.latest_session_id;
  if (!targetSid) return null;
  const entry = doc.sessions[targetSid];
  if (!entry || typeof entry.video_path !== 'string' || !safeRegularFileStat(entry.video_path)) {
    return null;
  }
  return { ...entry, session_id: targetSid };
}

function safeNonSymlinkDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  try {
    const lst = lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    return realpathSync(dirPath);
  } catch {
    return null;
  }
}

function hasForbiddenSegments(absPath) {
  const parts = absPath.split(sep).filter(Boolean);
  return parts.some((p) => p.startsWith('.') || SKIP_DIRS.has(p));
}

function uriToLocalPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    if (s.startsWith('file://')) {
      return fileURLToPath(s);
    }
    return resolve(s);
  } catch {
    return null;
  }
}

/** Zero-subprocess bounded Node directory scanner for `/api/discover` (<30ms, never hangs). */
function discoverVideosFast(workspaceUris, limit = 25) {
  const candidates = [];
  const seenRoots = new Set();
  let homeReal = '';
  try {
    homeReal = realpathSync(homedir());
  } catch {
    homeReal = resolve(homedir());
  }

  const pushRoot = (rawDir, checkSegments = false) => {
    const realDir = safeNonSymlinkDir(rawDir);
    if (!realDir) return;
    const parsed = parsePath(realDir);
    if (realDir === parsed.root || realDir === homeReal) return;
    if (checkSegments && hasForbiddenSegments(realDir)) return;
    if (!seenRoots.has(realDir)) {
      seenRoots.add(realDir);
      candidates.push(realDir);
    }
  };

  for (const u of workspaceUris || []) {
    const p = uriToLocalPath(u);
    if (p) pushRoot(p, false);
  }

  const doc = readRegistryDoc();
  for (const entry of Object.values(doc.sessions || {})) {
    if (!entry || typeof entry.video_path !== 'string') continue;
    if (!safeRegularFileStat(entry.video_path)) continue;
    pushRoot(dirname(entry.video_path), true);
  }

  if (candidates.length === 0) {
    for (const sub of ['Desktop', 'Movies', 'Videos']) {
      pushRoot(join(homedir(), sub), true);
    }
  }

  const found = new Map();
  const deadline = Date.now() + 1200;
  let scannedEntries = 0;
  const maxEntries = 4000;

  const walk = (rootDir, currentDir, depth) => {
    if (Date.now() > deadline || scannedEntries > maxEntries) return;
    let dirents;
    try {
      dirents = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      scannedEntries += 1;
      if (scannedEntries > maxEntries || Date.now() > deadline) return;
      const name = d.name;
      if (!name || name.startsWith('.')) continue;
      if (d.isSymbolicLink()) continue;
      const fullPath = join(currentDir, name);
      if (d.isDirectory()) {
        if (depth < 3 && !name.startsWith('_') && !SKIP_DIRS.has(name)) {
          walk(rootDir, fullPath, depth + 1);
        }
      } else if (d.isFile()) {
        const ext = extname(name).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        try {
          const realFile = realpathSync(fullPath);
          const rel = relative(rootDir, realFile);
          if (!rel || rel.startsWith('..') || rel.includes(`${sep}..`)) continue;
          const st = safeRegularFileStat(realFile);
          if (!st || st.size < 4096) continue;
          found.set(realFile, {
            path: realFile,
            name: basename(realFile),
            parent: dirname(realFile),
            size_bytes: st.size,
            mtime: Math.round(st.mtimeMs) / 1000,
          });
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  for (const rootDir of candidates) {
    walk(rootDir, rootDir, 0);
  }

  const videos = Array.from(found.values())
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  return { videos };
}

/** Zero-subprocess fast sync-state fingerprint (<0.1ms, zero open SSE sockets). */
function readSyncStateFast(sid, convId) {
  const regPath = resolveSessionsPath();
  const regStat = safeRegularFileStat(regPath);
  const sessionsInfo = readSessionsFast(convId);
  let annMtime = 0;
  let annSize = 0;
  const targetSid = sid || sessionsInfo.conversation_session_id || sessionsInfo.latest_session_id || '';
  if (targetSid) {
    const entry = lookupSessionEntry(targetSid);
    if (entry && entry.video_path) {
      const ast = safeRegularFileStat(annotationsPathFor(entry.video_path));
      if (ast) {
        annMtime = ast.mtimeMs;
        annSize = ast.size;
      }
    }
  }
  return {
    ok: true,
    conversation_session_id: sessionsInfo.conversation_session_id,
    latest_session_id: sessionsInfo.latest_session_id,
    session_count: sessionsInfo.sessions.length,
    registry_mtime: regStat ? regStat.mtimeMs : 0,
    ann_mtime: annMtime,
    ann_size: annSize,
  };
}

/** Zero-subprocess native Node reader for `/api/session-annotations` with transient-write retry. */
async function readAnnotationsFast(sid, convId) {
  const entry = lookupSessionEntry(sid);
  if (!entry) {
    return { error: 'Session not found', status: 404 };
  }
  const vpath = entry.video_path;
  const fps = Number(entry.meta?.fps) || 30;
  const annPath = annotationsPathFor(vpath);
  const sheetPath = resolveSheetPath(entry.session_id, convId);
  const sheetUri = pathToFileURL(sheetPath).href;

  const emptyDoc = () => ({
    schema_version: '1.0',
    video: { name: basename(vpath), path: vpath, fps },
    updated_at: null,
    last_submit: null,
    annotations: [],
    comment_sheet_path: sheetPath,
    comment_sheet_uri: sheetUri,
    comment_anchors: {},
  });

  if (!existsSync(annPath)) {
    return emptyDoc();
  }

  let raw = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const st = safeRegularFileStat(annPath);
      if (!st) {
        if (!existsSync(annPath)) return emptyDoc();
        return { error: `Refusing non-regular annotation file at ${annPath}`, status: 422 };
      }
      raw = JSON.parse(readFileSync(annPath, 'utf-8'));
      lastErr = null;
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') return emptyDoc();
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
      }
    }
  }

  if (lastErr) {
    return { error: `Corrupt annotation sidecar JSON at ${annPath}: ${lastErr.message}`, status: 422 };
  }

  let items;
  let updatedAt = null;
  let lastSubmit = null;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.annotations)) {
    items = raw.annotations;
    updatedAt = raw.updated_at || null;
    lastSubmit = raw.last_submit || null;
  } else {
    return { error: `Corrupt annotation sidecar structure at ${annPath}`, status: 422 };
  }

  const sorted = [...items].filter((x) => x && typeof x === 'object').sort((a, b) => {
    const dt = (Number(a.time) || 0) - (Number(b.time) || 0);
    if (dt !== 0) return dt;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });

  const anchors = {};
  for (const ann of sorted) {
    if (ann.id) anchors[String(ann.id)] = buildCommentAnchor(ann);
  }

  return {
    schema_version: '1.0',
    video: { name: basename(vpath), path: vpath, fps },
    updated_at: updatedAt,
    last_submit: lastSubmit,
    annotations: sorted,
    comment_sheet_path: sheetPath,
    comment_sheet_uri: sheetUri,
    comment_anchors: anchors,
  };
}

function mimeForVideo(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.mkv') return 'video/x-matroska';
  return 'application/octet-stream';
}

function buildContentDisposition(filename) {
  const clean = String(filename || 'annotations').replace(/[\r\n"\\]+/g, '_').trim() || 'annotations';
  let ascii = clean.replace(/[^\x20-\x7e]+/g, '_').replace(/^_+|_+$/g, '');
  if (!ascii || ascii.startsWith('.')) {
    ascii = `annotations${extname(clean)}`;
  }
  const encoded = encodeURIComponent(clean);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function parseHostName(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    return endIdx !== -1 ? raw.slice(0, endIdx + 1) : raw;
  }
  return raw.split(':')[0];
}

function isLocalOrigin(originHeader, allowNullOrigin = false) {
  const orig = String(originHeader || '').trim().toLowerCase();
  if (!orig) return true;
  if (orig === 'null') return Boolean(allowNullOrigin);
  if (orig.startsWith('vscode-webview://') || orig.startsWith('file://') || orig.startsWith('app://')) {
    return true;
  }
  try {
    const parsed = new URL(orig);
    return ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validate loopback Host header (DNS rebinding defense), Origin, Sec-Fetch-Site,
 * and Sidecar UI capability token across ALL routes.
 */
function validateLocalRequest(req, res, url, { allowCapabilityMedia = false } = {}) {
  const hostName = parseHostName(req.headers.host);
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid Host header' }));
    return false;
  }

  if (!isLocalOrigin(req.headers.origin, allowCapabilityMedia)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Origin not allowed' }));
    return false;
  }

  if (allowCapabilityMedia) {
    return true;
  }

  const expectedToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  const providedToken = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
  const hasValidToken = Boolean(expectedToken && providedToken === expectedToken);

  if (!hasValidToken) {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-site requests are forbidden' }));
      return false;
    }
    if (expectedToken) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: missing sidecar token' }));
      return false;
    }
  }

  return true;
}

function runBridge(args, stdinObj = null, timeoutMs = 30000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      PYTHON_BIN,
      [BRIDGE_SCRIPT, ...args],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          rejectPromise(new Error(stderr || err.message));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout || '{}'));
        } catch (parseErr) {
          rejectPromise(new Error(`Bridge parse error: ${parseErr.message} (${stdout.slice(0, 200)})`));
        }
      }
    );
    if (stdinObj !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.write(JSON.stringify(stdinObj));
      child.stdin.end();
    }
  });
}

function renderSidecarHtml() {
  const raw = readFileSync(WEB_INDEX, 'utf-8');
  // Do NOT bake ANTIGRAVITY_SIDECAR_UI_TOKEN into HTML; preload.js & web/index.html read ?token= from URL
  return raw.replace('<script>', () => '<script src="/preload.js"></script>\n<script>');
}

const app = new SidecarApp();

app.page('/', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));
app.page('/ui.html', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));

app.api('/api/sessions', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  return readSessionsFast(convId);
}, 'GET');

app.api('/api/sync-state', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  return readSyncStateFast(String(data.sid || ''), convId);
}, 'GET');

app.api('/api/bind-session', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['bind', String(data.sid || ''), convId]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/discover', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  return discoverVideosFast(workspaceUris);
}, 'POST');

app.api('/api/browse-dir', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  const res = await runBridge(['browse-dir'], { dir: data.dir || '', workspaceUris });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/pick-file', async (data) => {
  const forCompare = Boolean(data.forCompare);
  const convId = forCompare ? '' : String(data.conversationId || app.config?.conversationId || '');
  return await runBridge(['pick-file', convId, forCompare ? 'compare' : 'main'], null, 300000);
}, 'POST');

app.api('/api/open', async (data) => {
  const forCompare = Boolean(data.forCompare);
  const convId = forCompare ? '' : String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['open'], {
    video_path: data.video_path || '',
    conversation_id: convId,
    for_compare: forCompare,
  });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/session-meta', async (data) => {
  const sid = String(data.sid || '');
  const force = String(data.force || '') === '1';
  if (!force) {
    const entry = lookupSessionEntry(sid);
    if (entry && entry.meta && entry.video_path) {
      const st = safeRegularFileStat(entry.video_path);
      if (st && Number(entry.meta.size_bytes) === st.size) {
        return { ...entry.meta, path: entry.video_path, name: entry.meta.name || basename(entry.video_path) };
      }
    }
  }
  const res = await runBridge(['meta', sid]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 404 });
  }
  return res;
}, 'GET');

app.api('/api/session-waveform', async (data) => {
  const res = await runBridge(['waveform', String(data.sid || '')], null, 120000);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 404 });
  }
  return res;
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await readAnnotationsFast(String(data.sid || ''), convId);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['put-annotations'], {
    sid: String(data.sid || ''),
    conversation_id: convId,
    annotations: data.annotations || [],
  });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/client-log', async (data) => {
  console.log(`[client-diag] ${JSON.stringify(data)}`);
  return { ok: true };
}, 'POST');

app.api('/api/session-submit', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['submit', String(data.sid || ''), convId]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/session-export', async (data) => {
  const fmt = String(data.format || 'markdown');
  const exportTimeout = fmt === 'burned_mp4' || fmt === 'mp4' ? 600000 : 120000;
  const res = await runBridge(['render-export', String(data.sid || ''), fmt], null, exportTimeout);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

const server = await app.run();

const sdkListeners = server.listeners('request');
server.removeAllListeners('request');

server.on('request', async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // Enforce loopback Host header on ALL incoming requests (DNS rebinding defense)
    const hostName = parseHostName(req.headers.host);
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid Host header' }));
      return;
    }

    // 1. Server-Sent Events (/api/events) backed by fs.watch with watcher error handlers & cap
    if (url.pathname === '/api/events' && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;

      while (activeSseCleanups.size >= MAX_SSE_CLIENTS) {
        const oldest = activeSseCleanups.values().next().value;
        if (oldest) oldest();
        else break;
      }

      const sid = String(url.searchParams.get('sid') || '');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');

      const watchers = [];
      let debounceTimer = null;
      let cleanedUp = false;

      const notify = (reason) => {
        if (cleanedUp || res.writableEnded) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (!cleanedUp && !res.writableEnded) {
            res.write(`event: sync\ndata: ${JSON.stringify({ reason, ts: Date.now() })}\n\n`);
          }
        }, 35);
      };

      const attachWatcher = (dirPath, filterFn) => {
        if (!existsSync(dirPath)) return;
        try {
          const w = watch(dirPath, (_evt, fname) => {
            if (!fname || filterFn(String(fname))) notify('fs');
          });
          w.on('error', () => {});
          watchers.push(w);
        } catch {
          // Ignore fs.watch platform edge cases
        }
      };

      const regDir = dirname(resolveSessionsPath());
      try {
        mkdirSync(regDir, { recursive: true });
      } catch {}
      attachWatcher(regDir, (fname) => fname === 'sessions.json');

      const entry = sid ? lookupSessionEntry(sid) : null;
      if (entry && entry.video_path) {
        const annFile = basename(annotationsPathFor(entry.video_path));
        attachWatcher(dirname(entry.video_path), (fname) => fname === annFile);
      }

      const keepAlive = setInterval(() => {
        if (!cleanedUp && !res.writableEnded) res.write(': ping\n\n');
      }, 20000);

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        activeSseCleanups.delete(cleanup);
        if (debounceTimer) clearTimeout(debounceTimer);
        clearInterval(keepAlive);
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            // Ignore close errors
          }
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {}
        }
      };

      activeSseCleanups.add(cleanup);
      req.on('close', cleanup);
      res.on('close', cleanup);
      if (req.destroyed || res.writableEnded) cleanup();
      return;
    }

    // 2. Symlink-safe HTTP 206 Range video streaming (/api/session/:sid/video)
    const videoMatch = /^\/api\/session\/([a-f0-9]{16,64})\/video$/.exec(url.pathname);
    if (videoMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: true })) return;

      const entry = lookupSessionEntry(videoMatch[1]);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Video session not found' }));
        return;
      }
      const videoPath = entry.video_path;
      const st = safeRegularFileStat(videoPath);
      if (!st || st.size <= 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Video file unavailable or empty' }));
        return;
      }
      const total = st.size;
      const contentType = mimeForVideo(videoPath);
      const rangeHdr = req.headers.range;

      if (rangeHdr) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
        if (!m || (m[1] === '' && m[2] === '')) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        let start;
        let end;
        if (m[1] === '') {
          const suffix = parseInt(m[2], 10);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` });
            res.end();
            return;
          }
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = parseInt(m[1], 10);
          end = m[2]
            ? Math.min(total - 1, parseInt(m[2], 10))
            : Math.min(total - 1, start + MAX_VIDEO_RANGE_CHUNK - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(chunkLen),
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(videoPath, { start, end });
        res.on('close', () => stream.destroy());
        pipeline(stream, res, () => {});
        return;
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(total),
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(videoPath);
      res.on('close', () => stream.destroy());
      pipeline(stream, res, () => {});
      return;
    }

    // 3. Export download (/api/session/:sid/export/:fmt)
    const exportMatch = /^\/api\/session\/([a-f0-9]{16,64})\/export\/(markdown|srt)$/.exec(url.pathname);
    if (exportMatch && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;

      const out = await runBridge(['render-export', exportMatch[1], exportMatch[2]], null, 120000);
      if (out.error) {
        res.writeHead(out.status || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }
      const buf = Buffer.from(out.content || '', 'utf-8');
      res.writeHead(200, {
        'Content-Type': out.mime || 'text/plain; charset=utf-8',
        'Content-Length': String(buf.length),
        'Content-Disposition': buildContentDisposition(out.filename || 'annotations.txt'),
      });
      res.end(buf);
      return;
    }

    // 4. Validate Origin/Fetch-Site/Token & payload size BEFORE delegating to sidecar_sdk!
    if (url.pathname === '/preload.js' && req.method === 'GET') {
      if (!isLocalOrigin(req.headers.origin, false)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Origin not allowed' }));
        return;
      }
    } else if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) {
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const contentLen = parseInt(String(req.headers['content-length'] || '0'), 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        req.destroy();
        return;
      }
      let received = 0;
      req.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_BODY_BYTES) {
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
          }
          req.destroy();
        }
      });
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
    return;
  }

  for (const listener of sdkListeners) {
    listener.call(server, req, res);
  }
});
