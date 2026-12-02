/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * Zero-long-socket media architecture (permanently eliminates gateway 4 MiB Send-Q deadlocks & 6-socket exhaustion):
 * - Control plane: single-roundtrip `/api/activate` (<0.5ms) + 40-byte `/api/rev`.
 * - Short-video media plane (`<=96 MiB`): stateless `2 MiB` `/api/video-chunk` fetches -> client `Blob` URL (`0` sockets during playback!).
 * - Giant-video media plane (`>96 MiB`, e.g. 2GB 4K): stateless `/api/video-segment` (`ffmpeg -c copy` 6s keyframe fMP4 in ~50ms) -> client `MediaSource` (MSE) rolling buffer (`0` persistent sockets!).
 */
import { closeSync, createReadStream, openSync, readFileSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { safeRegularFileStat } from '../../lib/fs_atomic.mjs';
import { probeVideo } from '../../lib/probe.mjs';
import {
  browseDirectorySync,
  clearHookDelivered,
  computeOpenFingerprint,
  discoverVideosFast,
  pickNativeVideoFile,
  recordHookDelivered,
  resolveDataDir,
  SharedSessionRegistry,
} from '../../lib/registry.mjs';
import { extractMseSegment } from '../../lib/segment.mjs';
import { AnnotationStore, CorruptAnnotationsError } from '../../lib/store.mjs';
import { extractWaveformPeaks, getCachedWaveformSync } from '../../lib/waveform.mjs';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(__dirname, '..', '..');
const WEB_INDEX = join(REPO_ROOT, 'web', 'index.html');
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB strictly < 4 MiB loopback kernel buffer
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const registry = new SharedSessionRegistry();
const waveformCacheDir = () => join(resolveDataDir(), 'waveforms');

let activeWaveformAbort = null;
let activePickerAbort = null;
const activeSegmentAborts = new Map(); // slot -> AbortController

function cancelActiveWaveform() {
  if (activeWaveformAbort) {
    activeWaveformAbort.abort();
    activeWaveformAbort = null;
  }
}

function cancelActiveSegments(slot = null) {
  for (const [k, ctrl] of Array.from(activeSegmentAborts.entries())) {
    if (slot === null || k === slot) {
      activeSegmentAborts.delete(k);
      try { ctrl.abort(); } catch {}
    }
  }
}

function mimeForVideo(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  return 'application/octet-stream';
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

export function validateLocalRequest(req, res, url, { allowCapabilityMedia = false } = {}) {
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

/** Stateless bounded byte-chunk reader (<= 2 MiB) for fast client-side Blob assembly (<2ms/chunk). */
function serveVideoChunk(req, res, url) {
  const sid = String(url.searchParams.get('sid') || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video session not found' }));
    return;
  }
  const st = safeRegularFileStat(entry.video_path);
  if (!st || st.size <= 0) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video file unavailable or empty' }));
    return;
  }
  const total = st.size;
  const start = Math.max(0, Math.trunc(Number(url.searchParams.get('start')) || 0));
  const reqLen = Math.trunc(Number(url.searchParams.get('len')) || MAX_VIDEO_CHUNK_BYTES);
  const len = Math.max(1, Math.min(MAX_VIDEO_CHUNK_BYTES, reqLen, total - start));
  if (start >= total) {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': '0',
      'X-Total-Bytes': String(total),
      'X-Mime-Type': mimeForVideo(entry.video_path),
    });
    res.end();
    return;
  }

  const buf = Buffer.allocUnsafe(len);
  let fd = -1;
  let bytesRead = 0;
  try {
    fd = openSync(entry.video_path, 'r');
    while (bytesRead < len) {
      const n = readSync(fd, buf, bytesRead, len - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
  }
  const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(slice.length),
    'X-Total-Bytes': String(total),
    'X-Mime-Type': mimeForVideo(entry.video_path),
    'Cache-Control': 'private, max-age=3600',
  });
  res.end(slice);
}

/** Stateless keyframe-aligned fMP4 segmenter for MSE playback of huge (>96 MiB) videos. */
async function serveVideoSegment(req, res, url) {
  const sid = String(url.searchParams.get('sid') || '');
  const slot = url.searchParams.get('slot') === 'compare' ? 'compare' : 'main';
  const entry = registry.getSessionSync(sid);
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video session not found' }));
    return;
  }
  const st = safeRegularFileStat(entry.video_path);
  if (!st || st.size <= 0) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video file unavailable or empty' }));
    return;
  }

  const startSec = Math.max(0, Number(url.searchParams.get('t')) || 0);
  const durSec = Math.max(2, Math.min(10, Number(url.searchParams.get('dur')) || 6));

  cancelActiveSegments(slot);
  const ctrl = new AbortController();
  activeSegmentAborts.set(slot, ctrl);
  const onAbort = () => {
    if (!res.writableEnded) {
      try { ctrl.abort(); } catch {}
    }
  };
  res.on('close', onAbort);

  try {
    const seg = await extractMseSegment(entry.video_path, {
      startSec,
      durSec,
      hasAudio: entry.meta?.has_audio !== false,
      totalDuration: Number(entry.meta?.duration) || 0,
      signal: ctrl.signal,
    });
    if (res.destroyed || ctrl.signal.aborted) return;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(seg.buffer.length),
      'X-Seg-Offset': seg.kfDts.toFixed(6),
      'X-Seg-Pts': seg.kfPts.toFixed(6),
      'X-Seg-End': seg.approxEnd.toFixed(6),
      'Cache-Control': 'private, max-age=60',
    });
    res.end(seg.buffer);
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      const aborted = ctrl.signal.aborted || err?.name === 'AbortError';
      res.writeHead(aborted ? 499 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  } finally {
    res.off('close', onAbort);
    if (activeSegmentAborts.get(slot) === ctrl) activeSegmentAborts.delete(slot);
  }
}

/** Last-resort fallback Range stream for exotic non-MSE huge files. */
function serveFallbackVideoStream(req, res, sid) {
  const entry = registry.getSessionSync(sid);
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video session not found' }));
    return;
  }
  const st = safeRegularFileStat(entry.video_path);
  if (!st || st.size <= 0) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Video file unavailable or empty' }));
    return;
  }
  const total = st.size;
  const contentType = mimeForVideo(entry.video_path);
  const etag = `"${total.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const lastModified = st.mtime.toUTCString();
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': lastModified,
    'Cache-Control': 'private, max-age=3600',
  };
  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  if (!req.headers.range && ifNoneMatch && ifNoneMatch === etag) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  const ifRange = String(req.headers['if-range'] || '').trim();
  const rangeAllowed = !ifRange || ifRange === etag || ifRange === lastModified;
  const rangeHdr = rangeAllowed ? req.headers.range : undefined;
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (rangeHdr) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    if (m[1] === '') {
      const suffix = parseInt(m[2], 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    status = 206;
  }
  res.writeHead(status, {
    ...baseHeaders,
    'Content-Length': String(end - start + 1),
    ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(entry.video_path, { start, end, highWaterMark: 256 * 1024 });
  stream.on('error', () => {});
  const cleanup = () => { if (!stream.destroyed) stream.destroy(); };
  res.on('close', () => { if (!res.writableEnded) cleanup(); });
  pipeline(stream, res, cleanup);
}

function jsonError(message, status = 400) {
  return new Response(JSON.stringify({ error: message, status }), {
    contentType: 'application/json',
    status,
  });
}

function renderSidecarHtml() {
  const raw = readFileSync(WEB_INDEX, 'utf-8');
  return raw.replace('<script>', () => '<script src="/preload.js"></script>\n<script>');
}

async function buildActivatedState({
  sid = '',
  videoPath = '',
  conversationId = '',
  forCompare = false,
  forceReload = false,
} = {}) {
  cancelActiveWaveform();
  if (!forCompare) cancelActiveSegments(null);
  else cancelActiveSegments('compare');

  const convId = String(conversationId || '').trim();

  let targetEntry = null;
  if (videoPath && String(videoPath).trim()) {
    targetEntry = await registry.registerVideo(videoPath, {
      conversationId: forCompare ? null : convId || null,
      forCompare,
      forceProbe: forceReload,
    });
  } else {
    const listBefore = registry.listSessionsSync(convId);
    const chosenSid =
      (sid && listBefore.sessions.some((s) => s.session_id === sid) ? sid : '') ||
      listBefore.conversation_session_id ||
      listBefore.latest_session_id ||
      (listBefore.sessions.length ? listBefore.sessions[listBefore.sessions.length - 1].session_id : '');
    if (chosenSid) {
      if (!forCompare && convId && listBefore.conversation_session_id !== chosenSid) {
        await registry.bindConversation(convId, chosenSid);
      }
      targetEntry = registry.getSessionSync(chosenSid);
      if (targetEntry && (forceReload || !targetEntry.meta?.mse_mime)) {
        targetEntry = await registry.registerVideo(targetEntry.video_path, {
          sessionId: chosenSid,
          conversationId: convId || null,
          forCompare: false,
          forceProbe: true,
        });
      }
    }
  }

  const sessionsInfo = registry.listSessionsSync(convId);
  if (!targetEntry) {
    const revState = registry.getRevStateSync('', convId);
    return {
      ok: true,
      rev: revState.rev,
      session_id: null,
      sessions: sessionsInfo.sessions,
      conversation_session_id: sessionsInfo.conversation_session_id,
      latest_session_id: sessionsInfo.latest_session_id,
      meta: null,
      annotations_doc: null,
      corrupt_error: null,
      waveform: null,
    };
  }

  const liveEntry = registry.getSessionSync(targetEntry.session_id) || targetEntry;
  const meta =
    forceReload || !liveEntry.meta?.mse_mime
      ? await probeVideo(liveEntry.video_path, { force: forceReload })
      : liveEntry.meta;

  if (forCompare) {
    return {
      ok: true,
      session_id: liveEntry.session_id,
      video_path: liveEntry.video_path,
      meta: { ...meta, mtime_ms: liveEntry.mtime_ms || 0 },
    };
  }

  const store = new AnnotationStore(liveEntry.video_path, meta.fps || 30);
  let annotationsDoc = null;
  let corruptError = null;
  try {
    annotationsDoc = store.loadDocumentSync({ bypassCache: forceReload });
  } catch (err) {
    if (err instanceof CorruptAnnotationsError) {
      corruptError = err.message;
      annotationsDoc = store.emptyDocument();
    } else {
      throw err;
    }
  }

  let waveform = null;
  if (meta.has_audio === false) {
    waveform = { has_audio: false, bars: 160, peaks: [] };
  } else {
    waveform = getCachedWaveformSync(liveEntry.video_path, {
      numBars: 160,
      cacheDir: waveformCacheDir(),
    });
  }

  const revState = registry.getRevStateSync(liveEntry.session_id, convId);
  return {
    ok: true,
    rev: revState.rev,
    session_id: liveEntry.session_id,
    sessions: sessionsInfo.sessions,
    conversation_session_id: sessionsInfo.conversation_session_id,
    latest_session_id: sessionsInfo.latest_session_id,
    meta: { ...meta, mtime_ms: liveEntry.mtime_ms || 0 },
    annotations_doc: annotationsDoc,
    corrupt_error: corruptError,
    waveform,
  };
}

const app = new SidecarApp();

app.page('/', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));
app.page('/ui.html', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));

app.api('/api/activate', async (data) => {
  try {
    const convId = String(data.conversationId ?? app.config?.conversationId ?? '');
    return await buildActivatedState({
      sid: String(data.sid || ''),
      videoPath: String(data.video_path || data.videoPath || ''),
      conversationId: convId,
      forCompare: Boolean(data.forCompare),
      forceReload: Boolean(data.forceReload),
    });
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

app.api('/api/rev', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  return registry.getRevStateSync(String(data.sid || ''), convId);
}, 'GET');

app.api('/api/sessions', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  return registry.listSessionsSync(convId);
}, 'GET');

app.api('/api/discover', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  return discoverVideosFast(workspaceUris, registry);
}, 'POST');

app.api('/api/browse-dir', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  const res = browseDirectorySync(data.dir || '', workspaceUris, registry);
  if (res.error) return jsonError(res.error, res.status || 400);
  return res;
}, 'POST');

app.api('/api/pick-file', async (data) => {
  if (activePickerAbort) {
    activePickerAbort.abort();
  }
  const ctrl = new AbortController();
  activePickerAbort = ctrl;
  try {
    const chosen = await pickNativeVideoFile(ctrl.signal);
    if (!chosen) return { cancelled: true };
    const forCompare = Boolean(data.forCompare);
    const convId = forCompare ? '' : String(data.conversationId || app.config?.conversationId || '');
    const state = await buildActivatedState({
      videoPath: chosen,
      conversationId: convId,
      forCompare,
      forceReload: false,
    });
    return { cancelled: false, ...state };
  } catch (err) {
    return jsonError(String(err?.message || err), 400);
  } finally {
    if (activePickerAbort === ctrl) activePickerAbort = null;
  }
}, 'POST');

app.api('/api/session-waveform', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  if (entry.meta?.has_audio === false) {
    return { has_audio: false, bars: 160, peaks: [] };
  }
  const cached = getCachedWaveformSync(entry.video_path, {
    numBars: 160,
    cacheDir: waveformCacheDir(),
  });
  if (cached) return cached;

  cancelActiveWaveform();
  const ctrl = new AbortController();
  activeWaveformAbort = ctrl;
  try {
    return await extractWaveformPeaks(entry.video_path, {
      numBars: 160,
      duration: entry.meta?.duration || 0,
      cacheDir: waveformCacheDir(),
      signal: ctrl.signal,
    });
  } finally {
    if (activeWaveformAbort === ctrl) activeWaveformAbort = null;
  }
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  try {
    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    return store.loadDocumentSync();
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 422);
  }
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  try {
    const sid = String(data.sid || '');
    const convId = String(data.conversationId || app.config?.conversationId || '').trim();
    const entry = registry.getSessionSync(sid);
    if (!entry) return jsonError('Session not found', 404);
    if (!Array.isArray(data.annotations)) return jsonError("'annotations' must be a JSON array", 400);
    if (convId) await registry.bindConversation(convId, entry.session_id);

    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    const doc = await store.replaceAll(data.annotations);
    if (convId) {
      const openItems = doc.annotations.filter((a) => a.status !== 'resolved');
      if (openItems.length === 0) {
        await clearHookDelivered(convId);
      }
    }
    const revState = registry.getRevStateSync(entry.session_id, convId);
    return { ok: true, count: doc.annotations.length, document: doc, rev: revState.rev };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

app.api('/api/session-submit', async (data) => {
  try {
    const sid = String(data.sid || '');
    const convId = String(data.conversationId || app.config?.conversationId || '').trim();
    const entry = registry.getSessionSync(sid);
    if (!entry) return jsonError('Session not found', 404);
    if (convId) await registry.bindConversation(convId, entry.session_id);

    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    const { submitInfo, document: doc } = await store.markSubmitted();
    if (convId) {
      const openItems = doc.annotations.filter((a) => a.status !== 'resolved');
      if (openItems.length > 0) {
        const fp = computeOpenFingerprint(entry.session_id, openItems);
        await recordHookDelivered(convId, fp);
      } else {
        await clearHookDelivered(convId);
      }
    }
    const revState = registry.getRevStateSync(entry.session_id, convId);
    return { ok: true, last_submit: submitInfo, document: doc, rev: revState.rev };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

const server = await app.run();
server.timeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const sdkListeners = server.listeners('request');
server.removeAllListeners('request');

server.on('request', async (req, res) => {
  try {
    req.socket?.setNoDelay(true);
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    const hostName = parseHostName(req.headers.host);
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid Host header' }));
      return;
    }

    // Stateless binary media routes (zero long-lived sockets!)
    if (url.pathname === '/api/video-chunk' && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;
      serveVideoChunk(req, res, url);
      return;
    }
    if (url.pathname === '/api/video-segment' && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;
      await serveVideoSegment(req, res, url);
      return;
    }

    const videoMatch = /^\/api\/session\/([a-f0-9]{16,64})\/video$/.exec(url.pathname);
    if (videoMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: true })) return;
      serveFallbackVideoStream(req, res, videoMatch[1]);
      return;
    }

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
