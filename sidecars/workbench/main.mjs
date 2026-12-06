/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * Zero-long-socket media architecture (permanently eliminates gateway 4 MiB Send-Q deadlocks & 6-socket exhaustion):
 * - Control plane: single-roundtrip `/api/activate` (<0.5ms) + 40-byte `/api/rev`.
 * - Short-video media plane (`<=96 MiB`): stateless `2 MiB` `/api/video-chunk` fetches -> client `Blob` URL (`0` sockets during playback!).
 * - Giant-video media plane (`>96 MiB`, e.g. 2GB 4K): stateless `/api/video-segment` (`ffmpeg -c copy` 6s keyframe fMP4 in ~50ms) -> client `MediaSource` (MSE) rolling buffer (`0` persistent sockets!).
 */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { probeFramePts } from '../../lib/exporter.mjs';
import { safeRegularFileStat } from '../../lib/fs_atomic.mjs';
import { probeVideo } from '../../lib/probe.mjs';
import {
  browseDirectory,
  clearHookDelivered,
  discoverVideos,
  pickNativeVideoFile,
  recordHookDeliveredItems,
  resolveDataDir,
  SharedSessionRegistry,
} from '../../lib/registry.mjs';
import { extractMseSegment } from '../../lib/segment.mjs';
import { AnnotationStore, CorruptAnnotationsError } from '../../lib/store.mjs';
import { extractWaveformPeaks, getCachedWaveformSync, waveformTimeoutMs } from '../../lib/waveform.mjs';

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
// Handed from the request wrapper to the /api/pick-file handler: `{ ctrl, alive }` for the request
// currently being served. `alive` flips to false the moment that request's socket goes away.
let pendingPicker = null;
const activeSegmentAborts = new Map(); // slot -> AbortController
// Request order of the activations (/api/activate, /api/pick-file) this process has started. A
// client that aborts an activation only closes its socket: nothing in the route observes that, so a
// superseded request keeps probing and still reaches buildActivatedState — where it must no longer
// touch the work of the session the pane has since moved to.
let latestActivationSeq = 0;

function cancelActiveWaveform() {
  if (activeWaveformAbort) {
    activeWaveformAbort.abort();
    activeWaveformAbort = null;
  }
}

function cancelActivePicker() {
  if (activePickerAbort) {
    try { activePickerAbort.abort(); } catch {}
    activePickerAbort = null;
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

function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// How long an over-sized request's socket is kept open after its 413 so the client can read it.
const OVERSIZED_BODY_GRACE_MS = 1500;

/**
 * Refuse a request body over MAX_BODY_BYTES — and make sure the client actually gets the 413.
 * Destroying the request right after res.end() resets the connection while the response is still
 * unread in the client's socket buffer, and the client then reports a network error instead of the
 * reason (measured with a raw-socket client that keeps uploading or is not reading at that moment:
 * 0 bytes received). So: answer, stop reading the body (the upload stalls instead of filling
 * memory), give the client a moment to read the answer, then close.
 */
function rejectOversizedBody(req, res) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  sendJson(res, 413, { error: 'Payload too large' });
  try { req.pause(); } catch {}
  const timer = setTimeout(() => {
    try { req.destroy(); } catch {}
  }, OVERSIZED_BODY_GRACE_MS);
  if (typeof timer.unref === 'function') timer.unref();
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

/** Stateless keyframe-aligned fMP4 segmenter for MSE playback of huge (>96 MiB) videos. */
async function serveVideoSegment(req, res, url) {
  const sid = String(url.searchParams.get('sid') || '');
  const slot = url.searchParams.get('slot') === 'compare' ? 'compare' : 'main';
  const found = requireVideoEntry(sid, res);
  if (!found) return;
  const { entry, st } = found;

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
      // The codecs parameter must describe every track in the segment: mux audio only when the
      // probed MSE MIME actually declares an audio codec (a legacy meta may have a video-only MIME
      // while has_audio is true, and an undeclared track makes Chrome kill the SourceBuffer).
      hasAudio: entry.meta?.has_audio !== false && /codecs="[^"]+,/.test(String(entry.meta?.mse_mime || '')),
      totalDuration: Number(entry.meta?.duration) || 0,
      sizeBytes: st.size,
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
    const aborted = ctrl.signal.aborted || err?.name === 'AbortError';
    // A segment that can never be served is not a transient failure: answer 413 so the client stops
    // re-requesting it and uses the Range stream. That covers a span that can never fit the child's
    // stdout cap (wide GOP on a high-bitrate file) and a segment with no media at all (seek past the
    // end of a truncated file), which the client would otherwise re-request in a tight loop.
    const terminal =
      err?.code === 'SEG_TOO_LARGE' || err?.code === 'SEG_EMPTY' || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    sendJson(res, aborted ? 499 : terminal ? 413 : 500, { error: String(err?.message || err) });
  } finally {
    res.off('close', onAbort);
    if (activeSegmentAborts.get(slot) === ctrl) activeSegmentAborts.delete(slot);
  }
}

/** Last-resort fallback Range stream for exotic non-MSE huge files. */
function serveFallbackVideoStream(req, res, sid) {
  const found = requireVideoEntry(sid, res);
  if (!found) return;
  const { entry, st } = found;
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
  deferBind = false,
  mySeq = 0,
} = {}) {
  const convId = String(conversationId || '').trim();
  const wantedSid = String(sid || '').trim();
  const hasVideoPath = Boolean(String(videoPath || '').trim());

  // An explicitly requested session is authoritative. `listSessionsSync` drops every entry whose
  // video file is gone (deleted, renamed, external drive unmounted), so a stale sid would otherwise
  // fall through to the conversation binding and then to the *global* latest session — handing the
  // caller another video (possibly another conversation's) and rebinding this conversation to it.
  // The client's ↻ recovery then merges this video's unsaved annotations into that substitute and
  // saves them under its session id, writing them into the wrong video's sidecar. Refuse instead:
  // no fallback, no bind, no state change.
  if (wantedSid && !hasVideoPath) {
    const listed = registry.listSessionsSync(convId);
    if (!listed.sessions.some((s) => s.session_id === wantedSid)) {
      const err = new Error(`Video session is no longer available: ${wantedSid}`);
      err.status = 410;
      throw err;
    }
  }

  let probedFresh = false;
  let targetEntry = null;
  if (hasVideoPath) {
    targetEntry = await registry.registerVideo(videoPath, {
      conversationId: forCompare || deferBind ? null : convId || null,
      forCompare,
      forceProbe: forceReload,
      // The native file dialog only *offered* this video: the client still has to decide whether it
      // switches (it asks about an unsaved draft after the dialog returns), so nothing may claim
      // the conversation — or latest_session_id — here. The follow-up /api/activate by sid binds.
      deferClaim: deferBind,
    });
    probedFresh = forceReload;
  } else {
    const listBefore = registry.listSessionsSync(convId);
    // The same rule for a conversation that asked for nothing in particular (the pane's boot posts
    // `sid: ''`): its own recorded binding is read from the registry document, because
    // `listSessionsSync` drops a binding whose video file is gone, and a conversation that IS bound
    // would then look unbound and silently fall through to another conversation's video — which
    // this pane would adopt and bind, so the PreInvocation hook would inject that other video's
    // annotations into this conversation. Refuse, exactly like the MCP's no-argument open.
    if (!wantedSid && !forCompare && convId) {
      const recorded = String(registry.readSync().conversations?.[convId] || '').trim();
      if (recorded && !listBefore.sessions.some((s) => s.session_id === recorded)) {
        const err = new Error(`This conversation's video session is no longer available: ${recorded}`);
        err.status = 410;
        throw err;
      }
    }
    const chosenSid =
      (wantedSid && listBefore.sessions.some((s) => s.session_id === wantedSid) ? wantedSid : '') ||
      listBefore.conversation_session_id ||
      listBefore.latest_session_id ||
      (listBefore.sessions.length ? listBefore.sessions[listBefore.sessions.length - 1].session_id : '');
    // Only a session the caller explicitly asked for may claim this conversation. The
    // latest/last-session fallback below lets a fresh conversation's pane *show* the most recent
    // video, but a conversation must not adopt another conversation's video: the hook would hand
    // that video's open annotations to this conversation's agent, which SKILL.md tells to edit it
    // and mark its items resolved. The first save or 发送给 AI in this conversation binds it.
    const explicit = Boolean(wantedSid) && chosenSid === wantedSid;
    if (chosenSid) {
      if (explicit && !forCompare && convId && listBefore.conversation_session_id !== chosenSid) {
        await registry.bindConversation(convId, chosenSid);
      }
      targetEntry = registry.getSessionSync(chosenSid);
      // A meta written by an older build has neither the probed MSE MIME nor the timeline origin
      // (start_offset), and a frame number derived without the origin names a different picture.
      const needsMetaUpgrade =
        targetEntry && (!targetEntry.meta || !('mse_mime' in targetEntry.meta) || !('start_offset' in targetEntry.meta));
      if (targetEntry && (forceReload || needsMetaUpgrade)) {
        targetEntry = await registry.registerVideo(targetEntry.video_path, {
          sessionId: chosenSid,
          conversationId: forCompare || !explicit ? null : convId || null,
          forCompare,
          forceProbe: true,
        });
        probedFresh = true;
      }
    }
  }

  // Only now that the new target is known to exist: stop the previous session's in-flight work.
  // A request that fails (bad path, unsupported extension) must leave the current video's
  // waveform/segment extraction running instead of killing it for a switch that never happens.
  //
  // And only the activation the client still cares about may stop anything. A request the client
  // aborted (the user picked another video while this one's ffprobe was still running on a slow
  // drive) closes its socket and nothing else: it keeps probing and reaches this block when its
  // probe finally finishes — by which time the pane is on the *new* video, whose cold waveform
  // extraction and segment fetches this would kill, leaving a blank track and a segment failure
  // the client counts against itself. `deferBind` (the native dialog) must not cancel at all: the
  // client may still decline that switch, so its follow-up /api/activate {sid} is what cancels.
  const isCurrent = mySeq === 0 || mySeq === latestActivationSeq;
  if (isCurrent && !deferBind) {
    if (!forCompare) {
      cancelActiveWaveform();
      cancelActiveSegments(null);
    } else {
      cancelActiveSegments('compare');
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
    !probedFresh && (!liveEntry.meta || !('mse_mime' in liveEntry.meta) || !('start_offset' in liveEntry.meta))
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

  const store = new AnnotationStore(liveEntry.video_path, meta.fps || 30, meta.start_offset);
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

app.api('/api/activate', async (data) => {
  const mySeq = ++latestActivationSeq;
  try {
    const convId = String(data.conversationId ?? app.config?.conversationId ?? '');
    return await buildActivatedState({
      sid: String(data.sid || ''),
      videoPath: String(data.video_path || data.videoPath || ''),
      conversationId: convId,
      forCompare: Boolean(data.forCompare),
      forceReload: Boolean(data.forceReload),
      mySeq,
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
  return await discoverVideos(workspaceUris, registry);
}, 'POST');

app.api('/api/browse-dir', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  try {
    // The async driver: a huge directory must never freeze the sidecar's event loop (the rev poll,
    // video-chunk/segment fetches and the picker all share this thread).
    const res = await browseDirectory(data.dir || '', workspaceUris, registry);
    if (res.error) return jsonError(res.error, res.status || 400);
    return res;
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 500);
  }
}, 'POST');

app.api('/api/pick-file', async (data) => {
  const mySeq = ++latestActivationSeq;
  const mine = pendingPicker;
  pendingPicker = null;
  // The client already went away before this body was even parsed: never open a dialog for it.
  if (mine && !mine.alive) return { cancelled: true };
  // A newer request supersedes the dialog that is still open.
  cancelActivePicker();
  const ctrl = mine ? mine.ctrl : new AbortController();
  activePickerAbort = ctrl;
  try {
    const picked = await pickNativeVideoFile(ctrl.signal);
    // An abandoned request (the client aborted its fetch while the dialog was open) must be a
    // no-op: registering the video the user eventually picks would move latest_session_id, rebind
    // the conversation and make the pane switch to a video the user believes they cancelled.
    if (ctrl.signal.aborted || picked.status === 'cancelled') return { cancelled: true };
    if (picked.status !== 'picked') return jsonError(picked.error || '系统文件弹窗不可用', 500);
    const chosen = picked.path;
    const forCompare = Boolean(data.forCompare);
    const convId = forCompare ? '' : String(data.conversationId || app.config?.conversationId || '');
    const state = await buildActivatedState({
      videoPath: chosen,
      conversationId: convId,
      forCompare,
      forceReload: false,
      // Register the picked video, but do not bind this conversation to it yet: the client only
      // learns what was picked when this response lands and may still decline the switch (an
      // unsaved draft in the composer). Binding here would leave sessions.json pointing at a video
      // the pane never shows — the PreInvocation hook would then inject *that* video's annotations
      // into this conversation, and the rev poll would switch the pane to it later. The client's
      // follow-up `POST /api/activate {sid}` binds it once the user really switched, and (with
      // `deferBind`) is also what stops the current session's waveform/segment work — a dialog the
      // user declines must leave the video on screen untouched.
      deferBind: true,
      mySeq,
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
      // The pass reads the whole file, so a fixed 45 s budget killed it for every large file on
      // slower storage and cached nothing — each later activation re-read the file for another
      // 45 s. Budget it by size (lib/waveform.mjs); the client's fetch waits longer than the cap.
      timeoutMs: waveformTimeoutMs(safeRegularFileStat(entry.video_path)?.size ?? entry.meta?.size_bytes),
    });
  } finally {
    if (activeWaveformAbort === ctrl) activeWaveformAbort = null;
  }
}, 'GET');

// The file's real frame boundaries on the timeline (every video packet's pts minus the container
// start), which the UI uses for frame stepping and overlay visibility on a variable-rate file.
// Cached per file identity: the list is the same for the same bytes and listing it reads the file.
const framePtsCache = new Map();
const MAX_FRAME_PTS = 200000;

app.api('/api/session-pts', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  const st = safeRegularFileStat(entry.video_path);
  const key = st ? `${entry.video_path}:${st.size}:${st.mtimeMs}` : null;
  if (key && framePtsCache.has(key)) return { pts: framePtsCache.get(key), cached: true };
  let pts = null;
  try {
    const info = await probeFramePts(entry.video_path);
    // Timeline seconds, the domain every annotation `time` and the player's playhead live in. A
    // file too long to list within the client's patience gets no list and keeps the fps grid.
    if (info && info.pts.length <= MAX_FRAME_PTS) {
      pts = info.pts.map((p) => Math.round((p - info.startTime) * 1e6) / 1e6);
    }
  } catch {}
  if (key) {
    if (framePtsCache.size >= 32) framePtsCache.delete(framePtsCache.keys().next().value);
    framePtsCache.set(key, pts);
  }
  return { pts };
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const sid = String(data.sid || '');
  const entry = registry.getSessionSync(sid);
  if (!entry) return jsonError('Session not found', 404);
  try {
    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30, entry.meta?.start_offset);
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

    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30, entry.meta?.start_offset);
    // A full-document save must not revert what the MCP process wrote in the meantime; the
    // client's deliberate status changes (重开 / 已改 / 追评) arrive as status_overrides, and the ids
    // its user deleted arrive as deleted_ids so an id it never had (another window's annotation,
    // added while this pane's list was stale) is kept instead of being deleted by omission.
    const doc = await store.replaceAll(data.annotations, {
      statusOverrides: data.status_overrides,
      deletedIds: Array.isArray(data.deleted_ids) ? data.deleted_ids : null,
    });
    if (convId) {
      const openItems = doc.annotations.filter((a) => a.status !== 'resolved');
      if (openItems.length === 0) {
        // The save is already on disk. Tidying the hook's "delivered" record is best effort: an
        // unwritable or full data directory used to turn a committed save into a failed one, and
        // the pane then kept the annotations as unsaved and retried a save that had succeeded.
        try { await clearHookDelivered(convId); } catch {}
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

    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30, entry.meta?.start_offset);
    const { submitInfo, document: doc } = await store.markSubmitted();
    // Deliberately NOT recording the "already delivered" fingerprint here: the client calls this
    // endpoint *before* it hands the message to the agent, and a send that then fails must
    // leave the state unrecorded so the PreInvocation hook still announces it. The client
    // records it through /api/session-delivered once the send really succeeded.
    const revState = registry.getRevStateSync(entry.session_id, convId);
    return { ok: true, last_submit: submitInfo, document: doc, rev: revState.rev };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

// Called by the client after it refused a switch the server already performed: /api/activate binds
// the conversation inside the request, so a pane that stays on its current video must put the
// binding back, or the hook would inject the declined video's annotations into this conversation.
app.api('/api/session-bind', async (data) => {
  try {
    const sid = String(data.sid || '').trim();
    const convId = String(data.conversationId || app.config?.conversationId || '').trim();
    if (!sid || !convId) return jsonError("'sid' and 'conversationId' are required", 400);
    const bound = await registry.bindConversation(convId, sid);
    return { ok: true, bound };
  } catch (err) {
    return jsonError(String(err?.message || err), err?.status || 400);
  }
}, 'POST');

// Called by the client only after the batch message really reached the agent: records the open
// state as delivered so the PreInvocation hook does not re-announce the very same annotations
// on the next turn. Nothing here runs for a send that failed.
app.api('/api/session-delivered', async (data) => {
  try {
    const sid = String(data.sid || '');
    const convId = String(data.conversationId || app.config?.conversationId || '').trim();
    const entry = registry.getSessionSync(sid);
    if (!entry) return jsonError('Session not found', 404);
    if (!convId) return { ok: true, recorded: false };

    const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30, entry.meta?.start_offset);
    const doc = store.loadDocumentSync();
    const openItems = doc.annotations.filter((a) => a.status !== 'resolved');
    // Record what was handed over, not whatever is on disk when this request lands: the pane stays
    // live for the whole send, so an annotation added after the message reached the agent is not
    // part of the batch and must stay unrecorded, or the hook would never announce it.
    const ids = Array.isArray(data.ids) ? new Set(data.ids.map((v) => String(v))) : null;
    const delivered = ids ? openItems.filter((a) => ids.has(String(a.id))) : openItems;
    if (delivered.length > 0) {
      await recordHookDeliveredItems(convId, entry.session_id, delivered);
    } else if (!ids) {
      await clearHookDelivered(convId);
    }
    return { ok: true, recorded: delivered.length > 0 };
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

    // The 「取消等待弹窗」 button only aborts the browser fetch; the native dialog belongs to the
    // OS, not to this request. Without observing the disconnect the abandoned handler would keep
    // its osascript/zenity child alive for PICKER_TIMEOUT_MS and still register whatever the user
    // eventually picks. Hand this request its own controller so a close can only ever abort the
    // picker of the request that actually went away.
    if (url.pathname === '/api/pick-file' && req.method === 'POST') {
      const rec = { ctrl: new AbortController(), alive: true };
      pendingPicker = rec;
      res.on('close', () => {
        if (res.writableEnded) return;
        rec.alive = false;
        try { rec.ctrl.abort(); } catch {}
      });
    }

    const videoMatch = /^\/api\/session\/([a-f0-9]{16,64})\/video$/.exec(url.pathname);
    if (videoMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: true })) return;
      serveFallbackVideoStream(req, res, videoMatch[1]);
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
        rejectOversizedBody(req, res);
        return;
      }
      // Decode UTF-8 cleanly across chunk boundaries before SDK's `body += chunk`
      req.setEncoding('utf8');
      let received = 0;
      let rejected = false;
      req.on('data', (chunk) => {
        if (rejected) return;
        received += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
        if (received > MAX_BODY_BYTES) {
          rejected = true;
          // The SDK's own body reader is already attached and would answer this request a second
          // time, with the headers already sent, once the body ends. Take the request away from it
          // first; rejectOversizedBody() then keeps the socket open only long enough for the 413.
          req.removeAllListeners('data');
          req.removeAllListeners('end');
          rejectOversizedBody(req, res);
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
