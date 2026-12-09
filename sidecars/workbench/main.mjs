/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * Zero-long-socket media architecture (permanently eliminates gateway 4 MiB Send-Q deadlocks & 6-socket exhaustion):
 * - Control plane: single-roundtrip `/api/activate` (<0.5ms) + 40-byte `/api/rev`.
 * - Short-video media plane (`<=16 MiB`): stateless `2 MiB` `/api/video-chunk` fetches -> client `Blob` URL (`0` sockets during playback!).
 * - Medium/large-video media plane (`>16 MiB`): stateless `/api/video-segment` (`ffmpeg -c copy` 6s keyframe fMP4 in ~50ms) -> client `MediaSource` (MSE) rolling buffer (`0` persistent sockets!).
 */
import { readFileSync, statSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { exportAnnotations } from '../../lib/exporter.mjs';
import { ensureFfmpeg, getFfmpegStatusSync } from '../../lib/ffmpeg_installer.mjs';
import { safeRegularFileStat } from '../../lib/fs_atomic.mjs';
import { probeVideo } from '../../lib/probe.mjs';
import {
  browseDirectorySync,
  capturePreRenderSnapshot,
  clearHookDelivered,
  computeOpenFingerprint,
  discoverVideos,
  pickNativeVideoFile,
  recordHookDelivered,
  resolveDataDir,
  SharedSessionRegistry,
  videoFileStampSync,
} from '../../lib/registry.mjs';
import { extractMseSegment } from '../../lib/segment.mjs';
import { AnnotationStore, CorruptAnnotationsError } from '../../lib/store.mjs';
import { applyUpdate, CHECK_INTERVAL_MS, checkForUpdate, dismissUpdate, getCachedUpdateStatusSync, getLocalVersion } from '../../lib/updater.mjs';
import { extractWaveformPeaks, getCachedWaveformSync, getWaveformDetail } from '../../lib/waveform.mjs';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(__dirname, '..', '..');
const WEB_INDEX = join(REPO_ROOT, 'web', 'index.html');
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB strictly < 4 MiB loopback kernel buffer
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const registry = new SharedSessionRegistry();
const waveformCacheDir = () => join(resolveDataDir(), 'waveforms');
const BOOT_VERSION = getLocalVersion();
let updateProgress = { phase: 'idle', pct: 0, error: '', result: null };

let activeWaveformAbort = null;
let activeWaveformDetailAbort = null;
let activePickerAbort = null;
const activeSegmentAborts = new Map(); // slot -> AbortController

function cancelActiveWaveform() {
  if (activeWaveformAbort) {
    activeWaveformAbort.abort();
    activeWaveformAbort = null;
  }
  if (activeWaveformDetailAbort) {
    activeWaveformDetailAbort.abort();
    activeWaveformDetailAbort = null;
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
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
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

function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function requireVideoEntry(sid, res) {
  const entry = registry.getSessionSync(sid);
  if (!entry) {
    sendJson(res, 404, { error: 'Video session not found' });
    return null;
  }
  const st = safeRegularFileStat(entry.video_path);
  if (!st || st.size <= 0) {
    sendJson(res, 404, { error: 'Video file unavailable or empty' });
    return null;
  }
  return { entry, st };
}

function validateLocalRequest(req, res, url, { allowCapabilityMedia = false } = {}) {
  if (!isLocalOrigin(req.headers.origin, allowCapabilityMedia)) {
    sendJson(res, 403, { error: 'Origin not allowed' });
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
      sendJson(res, 403, { error: 'Cross-site requests are forbidden' });
      return false;
    }
    if (expectedToken) {
      sendJson(res, 401, { error: 'Unauthorized: missing sidecar token' });
      return false;
    }
  }

  return true;
}

/** Stateless async bounded byte-chunk reader (<= 2 MiB) for fast client-side Blob assembly. */
async function serveVideoChunk(req, res, url) {
  const found = requireVideoEntry(String(url.searchParams.get('sid') || ''), res);
  if (!found) return;
  const { entry, st } = found;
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
  let fh = null;
  let bytesRead = 0;
  try {
    fh = await fsOpen(entry.video_path, 'r');
    while (bytesRead < len) {
      const { bytesRead: n } = await fh.read(buf, bytesRead, len - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    if (fh) {
      try { await fh.close(); } catch {}
    }
  }
  if (res.destroyed) return;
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

/** Stateless keyframe-aligned fMP4 segmenter for MSE playback of medium/large (>16 MiB) or non-native videos. */
async function serveVideoSegment(req, res, url) {
  const sid = String(url.searchParams.get('sid') || '');
  const slot = url.searchParams.get('slot') === 'compare' ? 'compare' : 'main';
  const found = requireVideoEntry(sid, res);
  if (!found) return;
  const { entry, st } = found;

  const startSec = Math.max(0, Number(url.searchParams.get('t')) || 0);
  const durSec = Math.max(2, Math.min(10, Number(url.searchParams.get('dur')) || 6));
  const transcode = url.searchParams.get('transcode') === '1';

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
      sizeBytes: st.size,
      transcode,
      signal: ctrl.signal,
    });
    if (res.destroyed || ctrl.signal.aborted) return;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(seg.buffer.length),
      'X-Seg-Offset': seg.kfDts.toFixed(6),
      'X-Seg-Pts': seg.kfPts.toFixed(6),
      'X-Seg-End': seg.approxEnd.toFixed(6),
      'X-Seg-Transcoded': seg.transcoded ? '1' : '0',
      'X-Seg-Cache': seg.fromCache ? 'HIT' : 'MISS',
      'Cache-Control': 'private, max-age=60',
    });
    res.end(seg.buffer);
  } catch (err) {
    const aborted = ctrl.signal.aborted || err?.name === 'AbortError';
    sendJson(res, aborted ? 499 : 500, { error: String(err?.message || err) });
  } finally {
    res.off('close', onAbort);
    if (activeSegmentAborts.get(slot) === ctrl) activeSegmentAborts.delete(slot);
  }
}

async function buildParentReviewInfo(parentVideoPath) {
  if (!parentVideoPath || !safeRegularFileStat(parentVideoPath)) return null;
  try {
    const parentEntry = await registry.registerVideo(parentVideoPath, { forCompare: true });
    const pStore = new AnnotationStore(parentEntry.video_path, parentEntry.meta?.fps || 30);
    const pDoc = pStore.loadDocumentSync();
    const pending = pDoc.annotations.filter((a) => a.status === 'needs_review' || a.status === 'open');
    return {
      session_id: parentEntry.session_id,
      video_path: parentEntry.video_path,
      name: parentEntry.meta?.name || basename(parentEntry.video_path),
      meta: { ...parentEntry.meta, mtime_ms: parentEntry.mtime_ms || 0 },
      items: pending,
      total_count: pDoc.annotations.length,
    };
  } catch {
    return null;
  }
}

async function buildSnapshotCompareInfo(videoPath, annotationsDoc) {
  const snap = annotationsDoc?.last_snapshot;
  if (!snap?.path || !safeRegularFileStat(snap.path)) return null;
  const curStamp = videoFileStampSync(videoPath);
  if (!curStamp || curStamp === snap.source_stamp) return null;
  try {
    const snapEntry = await registry.registerVideo(snap.path, { forCompare: true });
    return {
      session_id: snapEntry.session_id,
      video_path: snapEntry.video_path,
      name: `${basename(videoPath)} (v1)`,
      meta: { ...snapEntry.meta, mtime_ms: snapEntry.mtime_ms || 0 },
      source_stamp: snap.source_stamp,
    };
  } catch {
    return null;
  }
}

function jsonError(message, status = 400, extra = null) {
  return new Response(
    JSON.stringify({ error: message, status, ...(extra && typeof extra === 'object' ? extra : {}) }),
    {
      contentType: 'application/json',
      status,
    }
  );
}

let cachedHtmlMtime = -1;
let cachedHtmlBody = '';
function renderSidecarHtml() {
  const mtime = statSync(WEB_INDEX).mtimeMs;
  if (mtime !== cachedHtmlMtime || !cachedHtmlBody) {
    const raw = readFileSync(WEB_INDEX, 'utf-8');
    cachedHtmlBody = raw.replace('<script>', () => '<script src="/preload.js"></script>\n<script>');
    cachedHtmlMtime = mtime;
  }
  return cachedHtmlBody;
}

async function buildActivatedState({
  sid = '',
  videoPath = '',
  conversationId = '',
  forCompare = false,
  forceReload = false,
} = {}) {
  if (!forCompare) {
    cancelActiveWaveform();
    cancelActiveSegments(null);
  } else {
    cancelActiveSegments('compare');
  }

  const convId = String(conversationId || '').trim();
  let probedFresh = false;
  let targetEntry = null;
  if (videoPath && String(videoPath).trim()) {
    targetEntry = await registry.registerVideo(videoPath, {
      conversationId: forCompare ? null : convId || null,
      forCompare,
      forceProbe: forceReload,
    });
    probedFresh = forceReload;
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
      const needsMetaUpgrade =
        targetEntry &&
        (!targetEntry.meta || !('mse_mime' in targetEntry.meta) || !('browser_native' in targetEntry.meta));
      if (targetEntry && (forceReload || needsMetaUpgrade)) {
        targetEntry = await registry.registerVideo(targetEntry.video_path, {
          sessionId: chosenSid,
          conversationId: forCompare ? null : convId || null,
          forCompare,
          forceProbe: true,
        });
        probedFresh = true;
      }
    }
  }

  const sessionsInfo = registry.listSessionsSync(convId);
  if (!targetEntry) {
    const revState = registry.getRevStateSync('', convId);
    return {
      ok: true,
      rev: revState.rev,
      ffmpeg_status: getFfmpegStatusSync(),
      session_id: null,
      sessions: sessionsInfo.sessions,
      conversation_session_id: sessionsInfo.conversation_session_id,
      latest_session_id: sessionsInfo.latest_session_id,
      meta: null,
      annotations_doc: null,
      corrupt_error: null,
      waveform: null,
      parent_review: null,
      prev_snapshot: null,
    };
  }

  const liveEntry = registry.getSessionSync(targetEntry.session_id) || targetEntry;
  const meta =
    forceReload || (!probedFresh && (!liveEntry.meta || !('mse_mime' in liveEntry.meta) || !('browser_native' in liveEntry.meta)))
      ? await probeVideo(liveEntry.video_path, { force: forceReload })
      : await probeVideo(liveEntry.video_path);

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

  const parentReview = annotationsDoc?.parent_video
    ? await buildParentReviewInfo(annotationsDoc.parent_video)
    : null;
  const prevSnapshot = !parentReview
    ? await buildSnapshotCompareInfo(liveEntry.video_path, annotationsDoc)
    : null;

  const revState = registry.getRevStateSync(liveEntry.session_id, convId);
  return {
    ok: true,
    rev: revState.rev,
    ffmpeg_status: getFfmpegStatusSync(),
    session_id: liveEntry.session_id,
    sessions: sessionsInfo.sessions,
    conversation_session_id: sessionsInfo.conversation_session_id,
    latest_session_id: sessionsInfo.latest_session_id,
    meta: { ...meta, mtime_ms: liveEntry.mtime_ms || 0 },
    annotations_doc: annotationsDoc,
    corrupt_error: corruptError,
    waveform,
    parent_review: parentReview,
    prev_snapshot: prevSnapshot,
  };
}

const app = new SidecarApp();

app.page('/', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));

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
    return jsonError(String(err?.message || err), err?.status || 400, {
      code: err?.code || '',
      ffmpeg_status: getFfmpegStatusSync(),
    });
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
  return await discoverVideos(workspaceUris, registry);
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

app.api('/api/session-waveform-detail', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  if (entry.meta?.has_audio === false) {
    return { has_audio: false, rate: 0, len: 0, b64: '' };
  }
  if (activeWaveformDetailAbort) {
    activeWaveformDetailAbort.abort();
  }
  const ctrl = new AbortController();
  activeWaveformDetailAbort = ctrl;
  try {
    const d = await getWaveformDetail(entry.video_path, {
      numBars: 160,
      duration: entry.meta?.duration || 0,
      cacheDir: waveformCacheDir(),
      signal: ctrl.signal,
    });
    if (d.aborted) return { has_audio: false, rate: 0, len: 0, b64: '', aborted: true };
    if (!d.has_audio || !d.data || d.data.length === 0) {
      return { has_audio: false, rate: 0, len: 0, b64: '' };
    }
    const b64 = Buffer.from(d.data.buffer, d.data.byteOffset, d.data.byteLength).toString('base64');
    return { has_audio: true, rate: d.rate, len: d.data.length, b64 };
  } finally {
    if (activeWaveformDetailAbort === ctrl) activeWaveformDetailAbort = null;
  }
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  try {
    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    const doc = store.loadDocumentSync();
    const parentReview = doc?.parent_video ? await buildParentReviewInfo(doc.parent_video) : null;
    const prevSnapshot = !parentReview ? await buildSnapshotCompareInfo(entry.video_path, doc) : null;
    return { ...doc, parent_review: parentReview, prev_snapshot: prevSnapshot };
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
    const doc = await store.replaceAll(data.annotations, { baseStates: data.base_states || null });
    if (convId) {
      const openItems = doc.annotations.filter((a) => a.status === 'open');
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
    await capturePreRenderSnapshot(entry.video_path, store, { forceRefresh: true });
    const { submitInfo, document: doc } = await store.markSubmitted();
    if (convId) {
      const openItems = doc.annotations.filter((a) => a.status === 'open');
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

app.api('/api/ensure-ffmpeg', async (data) => {
  try {
    if (data?.confirm !== true) {
      return jsonError(
        'Explicit user confirmation (confirm: true) is required before downloading portable FFmpeg binaries.',
        400
      );
    }
    const status = await ensureFfmpeg({ userConfirmed: true });
    return { ok: true, ...status };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 500);
  }
}, 'POST');

app.api('/api/export', async (data) => {
  try {
    const sid = String(data.sid || '');
    const entry = registry.getSessionSync(sid);
    if (!entry) return jsonError('Session not found', 404);
    const fmt = String(data.format || '').trim().toLowerCase();
    if (fmt !== 'markdown' && fmt !== 'srt' && fmt !== 'burned_mp4') {
      return jsonError('Invalid export format. Expected: markdown, srt, burned_mp4', 400);
    }
    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    const items = store.listSync();
    if (!items.length) return jsonError('No annotations to export', 400);
    const result = await exportAnnotations(entry.meta, items, fmt, { allowExternalOutput: false });
    return { ok: true, ...result };
  } catch (err) {
    const status = err instanceof CorruptAnnotationsError ? 409 : err?.status || 500;
    return jsonError(String(err?.message || err), status);
  }
}, 'POST');

app.api('/api/update-status', async (data) => {
  const force = String(data.force || '') === '1' || data.force === true;
  if (force) return await checkForUpdate({ force: true, bootVersion: BOOT_VERSION });
  const cached = getCachedUpdateStatusSync({ bootVersion: BOOT_VERSION });
  if (!cached.checking && (!cached.last_check_at || Date.now() - cached.last_check_at >= CHECK_INTERVAL_MS)) {
    checkForUpdate({ bootVersion: BOOT_VERSION }).catch(() => {});
    return { ...cached, checking: true };
  }
  return cached;
}, 'GET');

app.api('/api/update-dismiss', async (data) => {
  const rawMode = String(data.mode || 'snooze');
  const mode = rawMode === 'skip' || rawMode === 'ack_installed' ? rawMode : 'snooze';
  return dismissUpdate({
    mode,
    version: String(data.version || ''),
    hours: Number(data.hours) || 24,
    bootVersion: BOOT_VERSION,
  });
}, 'POST');

app.api('/api/update-apply', async (data) => {
  if (updateProgress.phase === 'check' || updateProgress.phase === 'download' || updateProgress.phase === 'verify' || updateProgress.phase === 'install') {
    return { started: false, busy: true, progress: updateProgress };
  }
  const rollback = Boolean(data.rollback);
  updateProgress = { phase: rollback ? 'install' : 'check', pct: 5, error: '', result: null };
  applyUpdate({
    rollback,
    onProgress: (p) => {
      updateProgress = { ...updateProgress, ...p };
    },
  }).then((res) => {
    updateProgress = {
      phase: res.ok ? 'done' : 'error',
      pct: res.ok ? 100 : 0,
      error: res.ok ? '' : String(res.error || 'Update failed'),
      result: res,
    };
  }).catch((err) => {
    updateProgress = { phase: 'error', pct: 0, error: String(err?.message || err), result: { ok: false } };
  });
  return { started: true, progress: updateProgress };
}, 'POST');

app.api('/api/update-progress', async () => updateProgress, 'GET');

app.api('/api/parent-review-action', async (data) => {
  try {
    const parentSid = String(data.parent_sid || '');
    const annId = String(data.annotation_id || '');
    const status = String(data.status || 'resolved');
    const note = String(data.resolution_note || '');
    const parentEntry = registry.getSessionSync(parentSid);
    if (!parentEntry) return jsonError('Parent session not found', 404);
    if (!annId) return jsonError('annotation_id is required', 400);

    const pStore = new AnnotationStore(parentEntry.video_path, parentEntry.meta?.fps || 30);
    await pStore.updateStatus(annId, status, note);
    const parentReview = await buildParentReviewInfo(parentEntry.video_path);
    return { ok: true, parent_review: parentReview };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

app.api('/api/link-parent', async (data) => {
  try {
    const sid = String(data.sid || '');
    const entry = registry.getSessionSync(sid);
    if (!entry) return jsonError('Session not found', 404);
    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
    const parentPath = data.parent_video_path ? String(data.parent_video_path).trim() : null;
    await store.setParentVideo(parentPath);
    const parentReview = parentPath ? await buildParentReviewInfo(parentPath) : null;
    return { ok: true, parent_review: parentReview };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

const server = await app.run();
server.timeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// Non-blocking background update check (throttled to 6h, silent on failure)
checkForUpdate().catch(() => {});

const sdkListeners = server.listeners('request');
server.removeAllListeners('request');

server.on('request', async (req, res) => {
  try {
    req.socket?.setNoDelay(true);
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    const hostName = parseHostName(req.headers.host);
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
      sendJson(res, 400, { error: 'Invalid Host header' });
      return;
    }

    // Stateless binary media routes (zero long-lived sockets!)
    if (url.pathname === '/api/video-chunk' && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;
      await serveVideoChunk(req, res, url);
      return;
    }
    if (url.pathname === '/api/video-segment' && req.method === 'GET') {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) return;
      await serveVideoSegment(req, res, url);
      return;
    }

    if (url.pathname === '/preload.js' && req.method === 'GET') {
      if (!isLocalOrigin(req.headers.origin, false)) {
        sendJson(res, 403, { error: 'Origin not allowed' });
        return;
      }
    } else if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false })) {
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const contentLen = parseInt(String(req.headers['content-length'] || '0'), 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'Payload too large' });
        req.destroy();
        return;
      }
      // Decode UTF-8 cleanly across chunk boundaries before SDK's `body += chunk`
      req.setEncoding('utf8');
      let received = 0;
      req.on('data', (chunk) => {
        received += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
        if (received > MAX_BODY_BYTES) {
          sendJson(res, 413, { error: 'Payload too large' });
          req.destroy();
        }
      });
    }
  } catch (err) {
    sendJson(res, 500, { error: String(err?.message || err) });
    return;
  }

  for (const listener of sdkListeners) {
    listener.call(server, req, res);
  }
});
