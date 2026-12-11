/**
 * Shared Workbench HTTP core & Standalone localhost server for Video Annotator.
 * - Pure Node.js ESM, zero external dependencies.
 * - Powers both the Antigravity Sidecar (`sidecars/workbench/main.mjs`) and the standalone
 *   browser workbench used by Claude Code, OpenAI Codex CLI, and `bin/video-annotator.mjs`.
 * - Preserves the zero-long-socket media architecture (`/api/video-chunk` + `/api/video-segment`).
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import http from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exportAnnotations } from './exporter.mjs';
import { ensureFfmpeg, getFfmpegStatusSync } from './ffmpeg_installer.mjs';
import { atomicWriteJson, safeRegularFileStat, withFileLock } from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { analyzeVideoQC } from './qc.mjs';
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
} from './registry.mjs';
import { extractMseSegment } from './segment.mjs';
import { AnnotationStore, CorruptAnnotationsError } from './store.mjs';
import {
  buildCodexBrowserUrl,
  buildCodexThreadPromptUrl,
  detectClaudeEnv,
  detectCodexEnv,
  detectCursorEnv,
  detectIdeEnv,
  findLatestCodexSessionThreadId,
  getActiveWaiterSync,
  getHostContextSync,
  notifySubmit,
  resolveHostTargetSync,
  saveHostContext,
} from './submit_bridge.mjs';
import { extractWaveformPeaks, getCachedWaveformSync, getWaveformDetail } from './waveform.mjs';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(__dirname, '..');
const WEB_INDEX = join(REPO_ROOT, 'web', 'index.html');
const PKG_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();
export const SERVER_BUILD_STAMP = (() => {
  const parts = [PKG_VERSION];
  for (const p of [fileURLToPath(import.meta.url), WEB_INDEX]) {
    try {
      const st = statSync(p);
      parts.push(`${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {}
  }
  return parts.join('|');
})();

export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB strictly < 4 MiB loopback kernel buffer
export const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function mimeForVideo(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  return 'application/octet-stream';
}

export function parseHostName(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    return endIdx !== -1 ? raw.slice(0, endIdx + 1) : raw;
  }
  return raw.split(':')[0];
}

export function isLocalOrigin(originHeader, allowNullOrigin = false) {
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

export function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function parseCookieValue(cookieHeader, name) {
  const raw = String(cookieHeader || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

function tokensEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sa, 'utf8'), Buffer.from(sb, 'utf8'));
  } catch {
    return false;
  }
}

export function validateLocalRequest(req, res, url, { allowCapabilityMedia = false, expectedToken = null } = {}) {
  if (!isLocalOrigin(req.headers.origin, allowCapabilityMedia)) {
    sendJson(res, 403, { error: 'Origin not allowed' });
    return false;
  }

  if (allowCapabilityMedia) {
    return true;
  }

  const token = expectedToken !== null ? expectedToken : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  const providedToken =
    req.headers['x-sidecar-token'] ||
    url.searchParams.get('token') ||
    parseCookieValue(req.headers.cookie, 'va_token') ||
    '';
  const hasValidToken = Boolean(token && tokensEqual(providedToken, token));

  if (!hasValidToken) {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
      sendJson(res, 403, { error: 'Cross-site requests are forbidden' });
      return false;
    }
    if (token) {
      sendJson(res, 401, { error: 'Unauthorized: missing or invalid access token' });
      return false;
    }
  } else if (token && !tokensEqual(parseCookieValue(req.headers.cookie, 'va_token'), token)) {
    try {
      res.setHeader('Set-Cookie', `va_token=${token}; Path=/; HttpOnly; SameSite=Strict`);
    } catch {}
  }

  return true;
}

function escapeInlineScriptJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function toWorkspaceUris(roots) {
  if (!Array.isArray(roots)) return [];
  const out = [];
  for (const r of roots) {
    const raw = String(r || '').trim();
    if (!raw) continue;
    if (raw.startsWith('file://')) {
      out.push(raw);
    } else {
      try {
        out.push(pathToFileURL(resolve(raw)).href);
      } catch {}
    }
  }
  return out;
}

/**
 * Create a self-contained Workbench controller shared by both Sidecar and Standalone HTTP modes.
 * API handlers return plain objects or `{ __httpError: true, status, payload }`.
 */
export function createWorkbenchCore({
  getDefaultConversationId = () => '',
  defaultWorkspaceRoots = [],
  injectPreload = false,
  standaloneMode = false,
  hostHint = '',
  hostIsDesktop = null,
  hostTerminalApp = '',
  codexThreadId = '',
  registryInstance = null,
} = {}) {
  const registry = registryInstance || new SharedSessionRegistry();
  const waveformCacheDir = () => join(resolveDataDir(), 'waveforms');
  const defaultWorkspaceUris = toWorkspaceUris(defaultWorkspaceRoots);
  let activeHostHint = String(hostHint || '').trim();
  let activeHostIsDesktop = hostIsDesktop;
  let activeHostTerminal = String(hostTerminalApp || '').trim();
  let activeCodexThreadId = String(codexThreadId || '').trim();
  const setHostHint = ({ host = '', isDesktop = null, terminalApp = '', threadId = '' } = {}) => {
    const clean = String(host || '').trim();
    if (!clean) return;
    activeHostHint = clean;
    activeHostIsDesktop = isDesktop === null || isDesktop === undefined ? null : Boolean(isDesktop);
    activeHostTerminal = String(terminalApp || '').trim();
    activeCodexThreadId = clean === 'Codex' ? String(threadId || '').trim() : '';
  };
  const resolveCoreHostTarget = () => {
    if (activeHostHint === 'Codex') {
      const saved = getHostContextSync();
      const envCodex = detectCodexEnv();
      const threadId =
        activeCodexThreadId ||
        envCodex.threadId ||
        (saved?.host === 'Codex' ? saved.thread_id : '') ||
        (process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN !== '1' ? findLatestCodexSessionThreadId() : '');
      if (threadId) {
        return {
          host: 'Codex',
          thread_id: threadId,
          is_desktop:
            activeHostIsDesktop !== null
              ? Boolean(activeHostIsDesktop)
              : saved?.host === 'Codex'
                ? saved.is_desktop
                : true,
          terminal_app: '',
          mode: 'codex_deeplink',
        };
      }
    }
    if (activeHostHint === 'Claude') {
      const saved = getHostContextSync();
      const claudeEnv = detectClaudeEnv();
      const isDesktop =
        activeHostIsDesktop !== null
          ? Boolean(activeHostIsDesktop)
          : saved?.host === 'Claude'
            ? saved.is_desktop
            : claudeEnv.isClaudeDesktop || !claudeEnv.isClaudeCode;
      const terminalApp =
        activeHostTerminal ||
        (saved?.host === 'Claude' ? saved.terminal_app : '') ||
        claudeEnv.terminalApp ||
        '';
      return {
        host: 'Claude',
        thread_id: '',
        is_desktop: isDesktop,
        terminal_app: terminalApp,
        mode: 'claude_composer',
      };
    }
    if (activeHostHint === 'Cursor') {
      return {
        host: 'Cursor',
        thread_id: '',
        is_desktop: true,
        terminal_app: '',
        mode: 'cursor_composer',
      };
    }
    if (activeHostHint === 'VS Code' || activeHostHint === 'Windsurf') {
      return {
        host: activeHostHint,
        thread_id: '',
        is_desktop: true,
        terminal_app: '',
        mode: activeHostHint === 'Windsurf' ? 'windsurf_composer' : 'vscode_composer',
      };
    }
    if (activeHostHint && activeHostHint !== 'Codex' && activeHostHint !== 'AI') {
      return { host: activeHostHint, thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' };
    }
    return resolveHostTargetSync();
  };

  let activeWaveformAbort = null;
  let activeWaveformDetailAbort = null;
  let activePickerAbort = null;
  const activeSegmentAborts = new Map();
  let lastBrowserSeenAt = 0;
  let targetSessionId = '';
  let targetSessionSeq = 0;

  function markBrowserSeen() {
    if (standaloneMode) lastBrowserSeenAt = Date.now();
  }

  function pushTargetSession(sid) {
    const clean = String(sid || '').trim();
    if (!clean) return;
    targetSessionId = clean;
    targetSessionSeq += 1;
  }

  function hasLiveBrowserClient(withinMs = 6000) {
    return lastBrowserSeenAt > 0 && Date.now() - lastBrowserSeenAt <= withinMs;
  }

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

  function apiError(message, status = 400, extra = null) {
    return {
      __httpError: true,
      status,
      payload: { error: message, status, ...(extra && typeof extra === 'object' ? extra : {}) },
    };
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

  let cachedHtmlMtime = -1;
  let cachedHtmlBody = '';
  function renderHtml() {
    const mtime = statSync(WEB_INDEX).mtimeMs;
    if (mtime !== cachedHtmlMtime || !cachedHtmlBody) {
      const raw = readFileSync(WEB_INDEX, 'utf-8');
      const injections = [];
      if (injectPreload) {
        injections.push('<script src="/preload.js"></script>');
      }
      if (standaloneMode) {
        injections.push(
          `<script>window.__VA_STANDALONE__=true;window.__VA_WORKSPACES__=${escapeInlineScriptJson(defaultWorkspaceUris)};</script>`
        );
      }
      cachedHtmlBody = injections.length
        ? raw.replace('<script>', () => `${injections.join('\n')}\n<script>`)
        : raw;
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
        ai_waiter: standaloneMode ? getActiveWaiterSync('') : null,
        host_target: standaloneMode ? resolveCoreHostTarget() : null,
        target_session_id: standaloneMode ? targetSessionId : '',
        target_session_seq: standaloneMode ? targetSessionSeq : 0,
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
      ai_waiter: standaloneMode ? getActiveWaiterSync(liveEntry.session_id) : null,
      host_target: standaloneMode ? resolveCoreHostTarget() : null,
      target_session_id: standaloneMode ? targetSessionId : '',
      target_session_seq: standaloneMode ? targetSessionSeq : 0,
    };
  }

  function resolveWorkspaces(data) {
    const incoming = Array.isArray(data?.workspaceUris) ? data.workspaceUris : [];
    return incoming.length > 0 ? incoming : defaultWorkspaceUris;
  }

  const handlers = {
    health: async () => ({
      ok: true,
      app: 'video-annotator',
      mode: standaloneMode ? 'standalone' : 'sidecar',
      pid: process.pid,
    }),

    activate: async (data = {}) => {
      try {
        markBrowserSeen();
        const convId = String(data.conversationId ?? getDefaultConversationId() ?? '');
        return await buildActivatedState({
          sid: String(data.sid || ''),
          videoPath: String(data.video_path || data.videoPath || ''),
          conversationId: convId,
          forCompare: Boolean(data.forCompare),
          forceReload: Boolean(data.forceReload),
        });
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 400, {
          code: err?.code || '',
          ffmpeg_status: getFfmpegStatusSync(),
        });
      }
    },

    rev: async (data = {}) => {
      markBrowserSeen();
      const convId = String(data.conversationId || getDefaultConversationId() || '');
      const sid = String(data.sid || '');
      const st = registry.getRevStateSync(sid, convId);
      if (standaloneMode) {
        return {
          ...st,
          ai_waiter: getActiveWaiterSync(sid),
          host_target: resolveCoreHostTarget(),
          target_session_id: targetSessionId,
          target_session_seq: targetSessionSeq,
        };
      }
      return st;
    },

    sessions: async (data = {}) => {
      const convId = String(data.conversationId || getDefaultConversationId() || '');
      return registry.listSessionsSync(convId);
    },

    discover: async (data = {}) => await discoverVideos(resolveWorkspaces(data), registry),

    browseDir: async (data = {}) => {
      const res = browseDirectorySync(data.dir || '', resolveWorkspaces(data), registry);
      if (res.error) return apiError(res.error, res.status || 400);
      return res;
    },

    pickFile: async (data = {}) => {
      if (activePickerAbort) {
        activePickerAbort.abort();
      }
      const ctrl = new AbortController();
      activePickerAbort = ctrl;
      try {
        const chosen = await pickNativeVideoFile(ctrl.signal);
        if (!chosen) return { cancelled: true };
        const forCompare = Boolean(data.forCompare);
        const convId = forCompare ? '' : String(data.conversationId || getDefaultConversationId() || '');
        const state = await buildActivatedState({
          videoPath: chosen,
          conversationId: convId,
          forCompare,
          forceReload: false,
        });
        return { cancelled: false, ...state };
      } catch (err) {
        return apiError(String(err?.message || err), 400);
      } finally {
        if (activePickerAbort === ctrl) activePickerAbort = null;
      }
    },

    sessionWaveform: async (data = {}) => {
      const sid = String(data.sid || '');
      const entry = registry.getSessionSync(sid);
      if (!entry) return apiError('Session not found', 404);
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
    },

    sessionWaveformDetail: async (data = {}) => {
      const sid = String(data.sid || '');
      const entry = registry.getSessionSync(sid);
      if (!entry) return apiError('Session not found', 404);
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
    },

    getSessionAnnotations: async (data = {}) => {
      const sid = String(data.sid || '');
      const entry = registry.getSessionSync(sid);
      if (!entry) return apiError('Session not found', 404);
      try {
        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        const doc = store.loadDocumentSync();
        const parentReview = doc?.parent_video ? await buildParentReviewInfo(doc.parent_video) : null;
        const prevSnapshot = !parentReview ? await buildSnapshotCompareInfo(entry.video_path, doc) : null;
        return { ...doc, parent_review: parentReview, prev_snapshot: prevSnapshot };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 422);
      }
    },

    saveSessionAnnotations: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const convId = String(data.conversationId || getDefaultConversationId() || '').trim();
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        if (!Array.isArray(data.annotations)) return apiError("'annotations' must be a JSON array", 400);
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
        return apiError(String(err?.message || err), err?.status || 400);
      }
    },

    sessionSubmit: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const convId = String(data.conversationId || getDefaultConversationId() || '').trim();
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        if (convId) await registry.bindConversation(convId, entry.session_id);

        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        await capturePreRenderSnapshot(entry.video_path, store, { forceRefresh: true });
        const { submitInfo, document: doc } = await store.markSubmitted();
        const openItems = doc.annotations.filter((a) => a.status === 'open');
        if (convId) {
          if (openItems.length > 0) {
            const fp = computeOpenFingerprint(entry.session_id, openItems);
            await recordHookDelivered(convId, fp);
          } else {
            await clearHookDelivered(convId);
          }
        }
        const delivery = standaloneMode
          ? await notifySubmit({
              sid: entry.session_id,
              videoPath: entry.video_path,
              openCount: openItems.length,
              submittedAt: submitInfo.submitted_at,
            })
          : { delivered: false, host: '' };
        let delivered = Boolean(delivery.delivered);
        let deliveryHost = delivery.host || '';
        let deliveryMode = delivered ? 'waiter' : 'clipboard';
        let codexThreadId = '';
        let deepLinkUrl = '';
        let claudeTargetHint = '';
        let cursorTargetHint = '';
        let ideTargetHint = '';
        let autoSendTriggered = false;
        let autoSendPermissionNeeded = false;
        let deliveryReason = '';
        let activatedHost = '';
        const requestedSendMode =
          (data.host_send_mode || data.codex_send_mode) === 'auto_send' ? 'auto_send' : 'prefill';

        const explicitMsg = typeof data.message === 'string' ? data.message.trim() : '';
        if (standaloneMode && !delivered && (openItems.length > 0 || explicitMsg) && data.skip_deeplink !== true) {
          const target = resolveCoreHostTarget();
          const buildFallbackPrompt = () => {
            const fallbackLines = openItems.map(
              (a, idx) => `${idx + 1}. [${Number(a.time || 0).toFixed(3)}s f${a.frame ?? 0}] ${a.text || '(annotated)'}`
            );
            return openItems.length > 0
              ? `请处理视频批注（${openItems.length} 条）：\n- 视频文件：\`${entry.video_path}\`\n` +
                  fallbackLines.join('\n') +
                  `\n\n请读取完整批注并导出对应帧截图后处理。`
              : `视频 \`${entry.video_path}\` 的批注已全部验收通过，无需继续修改。`;
          };
          const applyAppResult = (hostName, modePrefix, res, setHint) => {
            setHint(res.targetBundleId || res.targetHint || '');
            if (res.delivered) {
              delivered = true;
              deliveryHost = hostName;
              deliveryMode = res.autoSent ? `${modePrefix}_auto_send` : `${modePrefix}_composer`;
              if (res.autoSent) autoSendTriggered = true;
              if (res.permissionNeeded) autoSendPermissionNeeded = true;
            } else {
              if (res.reason) deliveryReason = String(res.reason);
              if (res.activated) activatedHost = hostName;
            }
          };
          if (target.host === 'Codex' && target.thread_id) {
            const promptText = explicitMsg || buildFallbackPrompt();
            const built = buildCodexThreadPromptUrl(target.thread_id, promptText);
            if (built) {
              deepLinkUrl = built;
              codexThreadId = target.thread_id;
              if (openCodexDeepLink(built)) {
                delivered = true;
                deliveryHost = 'Codex';
                deliveryMode = 'codex_deeplink';
                if (requestedSendMode === 'auto_send') {
                  const autoRes = triggerCodexComposerReturn();
                  if (autoRes.sent) {
                    deliveryMode = 'codex_auto_send';
                    autoSendTriggered = true;
                  } else if (autoRes.permissionNeeded) {
                    autoSendPermissionNeeded = true;
                  }
                }
              }
            }
          } else if (target.host === 'Claude' && target.mode === 'claude_composer') {
            applyAppResult(
              'Claude',
              'claude',
              deliverPromptToClaudeComposer(explicitMsg || buildFallbackPrompt(), {
                sendMode: requestedSendMode,
                isDesktop: target.is_desktop,
                terminalApp: target.terminal_app,
              }),
              (h) => { claudeTargetHint = h; }
            );
          } else if (target.host === 'Cursor' && target.mode === 'cursor_composer') {
            applyAppResult(
              'Cursor',
              'cursor',
              deliverPromptToCursorComposer(explicitMsg || buildFallbackPrompt(), { sendMode: requestedSendMode }),
              (h) => { cursorTargetHint = h; }
            );
          } else if (
            (target.host === 'VS Code' && target.mode === 'vscode_composer') ||
            (target.host === 'Windsurf' && target.mode === 'windsurf_composer')
          ) {
            applyAppResult(
              target.host,
              target.host === 'Windsurf' ? 'windsurf' : 'vscode',
              deliverPromptToIdeComposer(explicitMsg || buildFallbackPrompt(), {
                host: target.host,
                sendMode: requestedSendMode,
              }),
              (h) => { ideTargetHint = h; }
            );
          }
        }
        const revState = registry.getRevStateSync(entry.session_id, convId);
        return {
          ok: true,
          last_submit: submitInfo,
          document: doc,
          rev: revState.rev,
          delivered,
          delivery_host: deliveryHost,
          delivery_mode: deliveryMode,
          host_send_mode: requestedSendMode,
          codex_send_mode: requestedSendMode,
          ...(autoSendTriggered ? { auto_send_triggered: true } : {}),
          ...(autoSendPermissionNeeded ? { auto_send_permission_needed: true } : {}),
          ...(deliveryReason ? { delivery_reason: deliveryReason } : {}),
          ...(activatedHost ? { activated_host: activatedHost } : {}),
          ...(codexThreadId ? { codex_thread_id: codexThreadId } : {}),
          ...(deepLinkUrl && process.env.VIDEO_ANNOTATOR_NO_OPEN === '1' ? { deeplink_url: deepLinkUrl } : {}),
          ...(claudeTargetHint && process.env.VIDEO_ANNOTATOR_NO_OPEN === '1'
            ? { claude_target_hint: claudeTargetHint }
            : {}),
          ...(cursorTargetHint && process.env.VIDEO_ANNOTATOR_NO_OPEN === '1'
            ? { cursor_target_hint: cursorTargetHint }
            : {}),
          ...(ideTargetHint && process.env.VIDEO_ANNOTATOR_NO_OPEN === '1' ? { ide_target_hint: ideTargetHint } : {}),
        };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 400);
      }
    },

    openAccessibilitySettings: async () => {
      if (process.platform !== 'darwin') {
        return { ok: false, supported: false, trusted: true };
      }
      const res = requestMacAccessibilityPermission();
      return { ok: true, supported: true, ...res };
    },

    ensureFfmpeg: async (data = {}) => {
      try {
        if (data?.confirm !== true) {
          return apiError(
            'Explicit user confirmation (confirm: true) is required before downloading portable FFmpeg binaries.',
            400
          );
        }
        const status = await ensureFfmpeg({ userConfirmed: true });
        return { ok: true, ...status };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 500);
      }
    },

    exportAnnotations: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        const fmt = String(data.format || '').trim().toLowerCase();
        if (!['markdown', 'srt', 'edl', 'fcpxml', 'burned_mp4'].includes(fmt)) {
          return apiError('Invalid export format. Expected: markdown, srt, edl, fcpxml, burned_mp4', 400);
        }
        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        const items = store.listSync();
        if (!items.length) return apiError('No annotations to export', 400);
        const result = await exportAnnotations(entry.meta, items, fmt, { allowExternalOutput: false });
        return { ok: true, ...result };
      } catch (err) {
        const status = err instanceof CorruptAnnotationsError ? 409 : err?.status || 500;
        return apiError(String(err?.message || err), status);
      }
    },

    parentReviewAction: async (data = {}) => {
      try {
        const parentSid = String(data.parent_sid || '');
        const annId = String(data.annotation_id || '');
        const status = String(data.status || 'resolved');
        const note = String(data.resolution_note || '');
        const parentEntry = registry.getSessionSync(parentSid);
        if (!parentEntry) return apiError('Parent session not found', 404);
        if (!annId) return apiError('annotation_id is required', 400);

        const pStore = new AnnotationStore(parentEntry.video_path, parentEntry.meta?.fps || 30);
        await pStore.updateStatus(annId, status, note);
        const parentReview = await buildParentReviewInfo(parentEntry.video_path);
        return { ok: true, parent_review: parentReview };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 400);
      }
    },

    linkParent: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        const parentPath = data.parent_video_path ? String(data.parent_video_path).trim() : null;
        await store.setParentVideo(parentPath);
        const parentReview = parentPath ? await buildParentReviewInfo(parentPath) : null;
        return { ok: true, parent_review: parentReview };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 400);
      }
    },

    runQc: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        const report = await analyzeVideoQC(entry.video_path, {
          forceRefresh: Boolean(data.force),
        });
        return report;
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 500);
      }
    },

    uploadRefImage: async (data = {}) => {
      try {
        const sid = String(data.sid || '');
        const entry = registry.getSessionSync(sid);
        if (!entry) return apiError('Session not found', 404);
        const raw = String(data.data_url || '').trim();
        const match = raw.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!match) return apiError('Expected PNG, JPEG, or WebP data URL', 400);
        const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
        if (!buf.length || buf.length > 4 * 1024 * 1024) {
          return apiError('Reference image must be between 1 B and 4 MiB', 400);
        }
        // Magic-byte verification so mismatched/malicious payloads are rejected
        let ext = '';
        if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = '.png';
        else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = '.jpg';
        else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') ext = '.webp';
        else return apiError('Unsupported or corrupt image binary', 400);

        const videoDir = dirname(entry.video_path);
        const stem = basename(entry.video_path, extname(entry.video_path)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'clip';
        const refsDir = join(videoDir, '.va_refs');
        mkdirSync(refsDir, { recursive: true });
        const fileName = `${stem}_ref_${Date.now()}_${randomBytes(3).toString('hex')}${ext}`;
        const outPath = join(refsDir, fileName);
        writeFileSync(outPath, buf, { mode: 0o600 });
        return {
          ok: true,
          ref_image: outPath,
          file_name: fileName,
          preview_url: `/api/ref-image?sid=${encodeURIComponent(entry.session_id)}&file=${encodeURIComponent(fileName)}`,
        };
      } catch (err) {
        return apiError(String(err?.message || err), err?.status || 400);
      }
    },
  };

  async function serveRefImage(req, res, url) {
    const sid = url.searchParams.get('sid') || '';
    const file = basename(String(url.searchParams.get('file') || '').trim());
    if (!sid || !file || file.includes('..') || !/^[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/i.test(file)) {
      sendJson(res, 400, { error: 'Invalid reference image request' });
      return;
    }
    const entry = registry.getSessionSync(sid);
    if (!entry) {
      sendJson(res, 404, { error: 'Session not found' });
      return;
    }
    const target = join(dirname(entry.video_path), '.va_refs', file);
    const st = safeRegularFileStat(target);
    if (!st) {
      sendJson(res, 404, { error: 'Reference image not found' });
      return;
    }
    const lower = file.toLowerCase();
    const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    try {
      const data = readFileSync(target);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, max-age=3600',
      });
      res.end(data);
    } catch {
      sendJson(res, 500, { error: 'Failed to read reference image' });
    }
  }

  function cleanup() {
    cancelActiveWaveform();
    cancelActiveSegments(null);
    if (activePickerAbort) {
      try { activePickerAbort.abort(); } catch {}
      activePickerAbort = null;
    }
  }

  return {
    registry,
    handlers,
    renderHtml,
    serveVideoChunk,
    serveVideoSegment,
    serveRefImage,
    buildActivatedState,
    pushTargetSession,
    setHostHint,
    hasLiveBrowserClient,
    cleanup,
  };
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const contentLen = parseInt(String(req.headers['content-length'] || '0'), 10);
    if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.status = 413;
      req.destroy();
      rejectBody(err);
      return;
    }
    const chunks = [];
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.status = 413;
        req.destroy();
        rejectBody(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8').trim();
      if (!text) return resolveBody({});
      try {
        const parsed = JSON.parse(text);
        resolveBody(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

function standaloneStatePath() {
  return join(resolveDataDir(), 'standalone_server.json');
}

function formatWorkbenchUrl(baseUrl, sessionId = '', token = '') {
  const base = sessionId ? `${baseUrl}/?sid=${encodeURIComponent(sessionId)}` : `${baseUrl}/`;
  return token ? `${base}#token=${encodeURIComponent(token)}` : base;
}

function postLoopbackJson(baseUrl, pathName, bodyObj, { timeoutMs = 1200, token = '' } = {}) {
  return new Promise((resolvePost) => {
    try {
      const u = new URL(pathName, baseUrl);
      if (!ALLOWED_LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return resolvePost(null);
      const body = Buffer.from(JSON.stringify(bodyObj || {}), 'utf-8');
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      };
      if (token) headers['X-Sidecar-Token'] = token;
      const req = http.request(
        {
          method: 'POST',
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          timeout: timeoutMs,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) return resolvePost(null);
            try {
              resolvePost(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            } catch {
              resolvePost(null);
            }
          });
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolvePost(null);
      });
      req.on('error', () => resolvePost(null));
      req.end(body);
    } catch {
      resolvePost(null);
    }
  });
}

function probeHealth(baseUrl, timeoutMs = 1200) {
  return new Promise((resolveProbe) => {
    try {
      const u = new URL('/api/health', baseUrl);
      const req = http.get(
        { hostname: u.hostname, port: u.port, path: u.pathname, timeout: timeoutMs },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) return resolveProbe(false);
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
              resolveProbe(Boolean(parsed && parsed.ok && parsed.app === 'video-annotator'));
            } catch {
              resolveProbe(false);
            }
          });
        }
      );
      req.on('timeout', () => {
        req.destroy();
        resolveProbe(false);
      });
      req.on('error', () => resolveProbe(false));
    } catch {
      resolveProbe(false);
    }
  });
}

export async function findLiveStandaloneWorkbench({ allowMcpOwned = false, requireMatchingBuild = true } = {}) {
  const sp = standaloneStatePath();
  const st = safeRegularFileStat(sp);
  if (!st) return null;
  try {
    const info = JSON.parse(readFileSync(sp, 'utf-8'));
    if (!info || !info.url || !info.port) return null;
    if (!allowMcpOwned && info.owner_kind === 'mcp') return null;
    if (requireMatchingBuild && (!info.build_stamp || info.build_stamp !== SERVER_BUILD_STAMP)) return null;
    const u = new URL(info.url);
    if (!ALLOWED_LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    const alive = await probeHealth(info.url);
    if (alive) {
      return {
        baseUrl: info.url.replace(/\/$/, ''),
        port: Number(info.port),
        pid: Number(info.pid) || 0,
        ownerKind: info.owner_kind || 'cli',
        token: String(info.token || ''),
      };
    }
  } catch {}
  return null;
}

function spawnOsUrl(url) {
  let child;
  if (process.platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => {});
  child.unref();
  return true;
}

/**
 * Safely open a validated codex:// deep link (threads or browser only).
 * Uses argv-based spawn (no shell), and respects VIDEO_ANNOTATOR_NO_OPEN=1.
 */
export function openCodexDeepLink(rawDeepLink) {
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  const raw = String(rawDeepLink || '');
  if (!raw || /[\r\n\0]/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'codex:') return false;
  if (parsed.host !== 'threads' && parsed.host !== 'browser') return false;
  try {
    return spawnOsUrl(parsed.href);
  } catch {
    return false;
  }
}

/**
 * Check macOS Accessibility trust without triggering a modal prompt, then post a delayed
 * Return keypress to submit the prefilled Codex Desktop composer.
 * Never blocks indefinitely and gracefully reports permissionNeeded when untrusted.
 */
export function checkMacAccessibilityTrusted() {
  if (process.platform !== 'darwin') return true;
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  const check = spawnSync(
    'osascript',
    ['-l', 'JavaScript', '-e', 'ObjC.import("ApplicationServices"); $.AXIsProcessTrusted();'],
    { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return check.status === 0 && String(check.stdout || '').trim() === 'true';
}

export function requestMacAccessibilityPermission() {
  if (process.platform !== 'darwin') return { trusted: true, opened: false };
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return { trusted: false, opened: false, skipped: true };
  if (checkMacAccessibilityTrusted()) return { trusted: true, opened: false };
  // Prompt macOS TCC to register the responsible app (Codex.app / terminal) in the Accessibility list
  // and open Privacy & Security -> Accessibility directly.
  try {
    const promptJxa = [
      'ObjC.import("ApplicationServices");',
      'ObjC.import("Foundation");',
      'const opts = $.NSDictionary.dictionaryWithObjectForKey($(true), $("AXTrustedCheckOptionPrompt"));',
      '$.AXIsProcessTrustedWithOptions(opts);',
    ].join(' ');
    const p1 = spawn('osascript', ['-l', 'JavaScript', '-e', promptJxa], { detached: true, stdio: 'ignore' });
    p1.on('error', () => {});
    p1.unref();
  } catch {}
  try {
    const p2 = spawn(
      'open',
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
      { detached: true, stdio: 'ignore' }
    );
    p2.on('error', () => {});
    p2.unref();
  } catch {}
  return { trusted: false, opened: true };
}

export function triggerCodexComposerReturn({ delayMs = 360 } = {}) {
  if (process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION === '1') {
    return { sent: false, permissionNeeded: false, skipped: true, reason: 'os_automation_disabled' };
  }
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') {
    return { sent: false, permissionNeeded: false, skipped: true, reason: 'no_open' };
  }
  const safeDelaySec = Math.max(0.1, Math.min(2.0, (Number(delayMs) || 360) / 1000)).toFixed(3);
  if (process.platform === 'darwin') {
    const trusted = checkMacAccessibilityTrusted();
    if (!trusted) {
      return { sent: false, permissionNeeded: true };
    }
    // Note: /Applications/Codex.app reports bundleIdentifier "com.openai.codex" and localizedName "ChatGPT".
    const jxa = [
      'ObjC.import("AppKit");',
      'ObjC.import("CoreGraphics");',
      'ObjC.import("Foundation");',
      `$.NSThread.sleepForTimeInterval(${safeDelaySec});`,
      'const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;',
      'const bid = app && app.bundleIdentifier ? String(ObjC.unwrap(app.bundleIdentifier)) : "";',
      'const name = app && app.localizedName ? String(ObjC.unwrap(app.localizedName)) : "";',
      'if (bid === "com.openai.codex" || /codex/i.test(bid) || /codex/i.test(name)) {',
      '  const down = $.CGEventCreateKeyboardEvent(null, 36, true);',
      '  const up = $.CGEventCreateKeyboardEvent(null, 36, false);',
      '  $.CGEventPost($.kCGHIDEventTap, down);',
      '  $.CGEventPost($.kCGHIDEventTap, up);',
      '}',
    ].join(' ');
    try {
      const child = spawn('osascript', ['-l', 'JavaScript', '-e', jxa], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      return { sent: true, permissionNeeded: false };
    } catch {
      return { sent: false, permissionNeeded: false };
    }
  }
  if (process.platform === 'win32') {
    const safeDelayMs = Math.max(100, Math.min(2000, Math.round(Number(delayMs) || 360)));
    const ps = [
      `Start-Sleep -Milliseconds ${safeDelayMs};`,
      'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class VaFg { [DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); }";',
      '$h = [VaFg]::GetForegroundWindow(); [uint32]$pid = 0; [void][VaFg]::GetWindowThreadProcessId($h, [ref]$pid);',
      '$proc = Get-Process -Id $pid -ErrorAction SilentlyContinue;',
      'if ($proc -and ($proc.ProcessName -match "(?i)codex" -or $proc.MainWindowTitle -match "(?i)codex")) {',
      '  Add-Type -AssemblyName System.Windows.Forms;',
      '  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}");',
      '}',
    ].join(' ');
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return { sent: true, permissionNeeded: false };
    } catch {
      return { sent: false, permissionNeeded: false };
    }
  }
  return { sent: false, permissionNeeded: false };
}

const CLAUDE_DESKTOP_BUNDLE_ID = 'com.anthropic.claudefordesktop';
const CURSOR_DESKTOP_BUNDLE_ID = 'com.todesktop.230313mzl4w4u92';
const TERMINAL_MAC_BUNDLE_IDS = new Set([
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'com.mitchellh.ghostty',
  'dev.warp.Warp-Stable',
  'com.github.wez.wezterm',
  'org.alacritty',
  'net.kovidgoyal.kitty',
  'co.zeit.hyper',
]);
const TERMINAL_PROGRAM_BUNDLE_IDS = {
  apple_terminal: 'com.apple.Terminal',
  'iterm.app': 'com.googlecode.iterm2',
  iterm2: 'com.googlecode.iterm2',
  vscode: 'com.microsoft.VSCode',
  'vscode-insiders': 'com.microsoft.VSCodeInsiders',
  cursor: 'com.todesktop.230313mzl4w4u92',
  warpterminal: 'dev.warp.Warp-Stable',
  warp: 'dev.warp.Warp-Stable',
  ghostty: 'com.mitchellh.ghostty',
  wezterm: 'com.github.wez.wezterm',
  alacritty: 'org.alacritty',
  kitty: 'net.kovidgoyal.kitty',
  hyper: 'co.zeit.hyper',
  zed: 'dev.zed.Zed',
  windsurf: 'com.exafunction.windsurf',
  antigravity: 'com.google.antigravity',
};

export function resolveClaudeMacBundleIds({ isDesktop = true, terminalApp = '' } = {}) {
  const rawTerm = String(terminalApp || '').trim();
  const key = rawTerm.toLowerCase();
  const directBid = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+){2,}$/.test(rawTerm) ? rawTerm : '';
  const termBid = TERMINAL_PROGRAM_BUNDLE_IDS[key] || directBid;
  const list = [];
  const pushUnique = (bid) => {
    if (bid && !list.includes(bid)) list.push(bid);
  };
  if (isDesktop) {
    pushUnique(CLAUDE_DESKTOP_BUNDLE_ID);
    pushUnique(termBid);
  } else {
    pushUnique(termBid);
    pushUnique(CLAUDE_DESKTOP_BUNDLE_ID);
    if (!termBid) {
      pushUnique('com.googlecode.iterm2');
      pushUnique('com.apple.Terminal');
      pushUnique('com.mitchellh.ghostty');
      pushUnique('dev.warp.Warp-Stable');
      pushUnique('com.microsoft.VSCode');
      pushUnique('com.todesktop.230313mzl4w4u92');
    }
  }
  return list;
}

function writeSystemClipboard(text) {
  const clean = String(text || '');
  if (!clean) return false;
  if (process.platform === 'darwin') {
    const r = spawnSync('pbcopy', [], { input: clean, encoding: 'utf8', timeout: 1500, stdio: ['pipe', 'ignore', 'ignore'] });
    return r.status === 0;
  }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard'], {
      input: clean,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return r.status === 0;
  }
  for (const [cmd, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ]) {
    const r = spawnSync(cmd, args, { input: clean, encoding: 'utf8', timeout: 1500, stdio: ['pipe', 'ignore', 'ignore'] });
    if (r.status === 0) return true;
  }
  return false;
}

const MAC_FIND_RUNNING_JXA = [
  'ObjC.import("AppKit");',
  'ObjC.import("Foundation");',
  'const raw = String(ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey($("VA_TARGET_BUNDLES")) || $("")));',
  'let matched = "";',
  'for (const bid of raw.split(",").map((s) => s.trim()).filter(Boolean)) {',
  '  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(bid));',
  '  if (apps && apps.count > 0 && !apps.objectAtIndex(0).terminated) { matched = bid; break; }',
  '}',
  'matched;',
].join(' ');

function buildMacDeliverJxa(safeDelaySec) {
  return [
    'ObjC.import("AppKit");',
    'ObjC.import("ApplicationServices");',
    'ObjC.import("CoreGraphics");',
    'ObjC.import("Foundation");',
    'const env = $.NSProcessInfo.processInfo.environment;',
    'const targetBid = String(ObjC.unwrap(env.objectForKey($("VA_TARGET_BID")) || $("")));',
    'const autoSend = String(ObjC.unwrap(env.objectForKey($("VA_AUTO_SEND")) || $("0"))) === "1";',
    'const isTerminal = String(ObjC.unwrap(env.objectForKey($("VA_IS_TERMINAL")) || $("0"))) === "1";',
    'const getFrontApp = () => $.NSWorkspace.sharedWorkspace.frontmostApplication;',
    'const isFront = () => { const a = getFrontApp(); return a && a.bundleIdentifier ? String(ObjC.unwrap(a.bundleIdentifier)) === targetBid : false; };',
    'const postKey = (code, flags) => {',
    '  const d = $.CGEventCreateKeyboardEvent(null, code, true);',
    '  const u = $.CGEventCreateKeyboardEvent(null, code, false);',
    '  $.CGEventSetFlags(d, flags); $.CGEventSetFlags(u, flags);',
    '  $.CGEventPost($.kCGHIDEventTap, d); $.CGEventPost($.kCGHIDEventTap, u);',
    '};',
    'if (!isFront()) {',
    '  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(targetBid));',
    '  if (apps && apps.count > 0) apps.objectAtIndex(0).activateWithOptions($.NSApplicationActivateAllWindows | $.NSApplicationActivateIgnoringOtherApps);',
    '}',
    'let frontOk = false;',
    'for (let i = 0; i < 20; i++) { if (isFront()) { frontOk = true; break; } $.NSThread.sleepForTimeInterval(0.06); }',
    'if (!frontOk) {',
    '  JSON.stringify({ ok: false, activated: false, focused_input: false, pasted: false, auto_sent: false, reason: "activation_failed" });',
    '} else {',
    `  $.NSThread.sleepForTimeInterval(${safeDelaySec});`,
    '  const getAttr = (el, attr) => { const ref = Ref(); if ($.AXUIElementCopyAttributeValue(el, $(attr), ref) !== 0 || !ref[0]) return null; try { return ObjC.castRefToObject(ref[0]); } catch { return ref[0]; } };',
    '  const getStr = (el, attr) => { const v = getAttr(el, attr); return v ? String(ObjC.unwrap(v) || "") : ""; };',
    '  const parseRect = (el) => {',
    '    const p = getAttr(el, "AXPosition"), s = getAttr(el, "AXSize");',
    '    if (!p || !s) return null;',
    '    const pm = String(ObjC.unwrap(p.description) || "").match(/x:(-?[\\d.]+)\\s+y:(-?[\\d.]+)/);',
    '    const sm = String(ObjC.unwrap(s.description) || "").match(/w:(-?[\\d.]+)\\s+h:(-?[\\d.]+)/);',
    '    return pm && sm ? { x: Number(pm[1]), y: Number(pm[2]), w: Number(sm[1]), h: Number(sm[2]) } : null;',
    '  };',
    '  const isNonChatInput = (el, rect) => {',
    '    if (getStr(el, "AXSubrole") === "AXSearchField") return true;',
    '    const meta = (getStr(el, "AXDescription") + " " + getStr(el, "AXPlaceholderValue") + " " + getStr(el, "AXTitle")).toLowerCase();',
    '    return /\\b(search|find|filter|replace|go to|editor content|code editor|monaco|terminal|output|debug console|accessibility options)\\b|搜索|查找/.test(meta) || Boolean(rect && rect.h > 320);',
    '  };',
    '  const findEditableAncestor = (el) => {',
    '    for (let cur = el, d = 0; cur && d < 5; d++, cur = getAttr(cur, "AXParent")) {',
    '      const role = getStr(cur, "AXRole");',
    '      if (role === "AXTextArea" || role === "AXTextField" || role === "AXComboBox") return isNonChatInput(cur, parseRect(cur)) ? null : cur;',
    '    }',
    '    return null;',
    '  };',
    '  let focusedInput = isTerminal, composerEl = null, beforeValLen = null;',
    '  if (!isTerminal) {',
    '    const frontApp = getFrontApp(), pid = frontApp ? frontApp.processIdentifier : 0;',
    '    if (pid > 0) {',
    '      const appEl = $.AXUIElementCreateApplication(pid);',
    '      $.AXUIElementSetAttributeValue(appEl, $("AXManualAccessibility"), $(true));',
    '      $.NSThread.sleepForTimeInterval(0.08);',
    '      const existing = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement"));',
    '      if (existing) { composerEl = existing; focusedInput = true; } else {',
    '        let win = getAttr(appEl, "AXFocusedWindow");',
    '        if (!win) { const wins = getAttr(appEl, "AXWindows"); if (wins && wins.count > 0) win = wins.objectAtIndex(0); }',
    '        const winRect = win ? parseRect(win) : null, q = win ? [win] : [];',
    '        let best = null, bestScore = -1e9, visited = 0;',
    '        while (q.length && visited < 3500) {',
    '          const cur = q.shift(); visited++;',
    '          const role = getStr(cur, "AXRole");',
    '          if (role === "AXTextArea" || role === "AXTextField") {',
    '            const r = parseRect(cur);',
    '            if (r && r.w >= 120 && r.h >= 18 && !isNonChatInput(cur, r)) {',
    '              const inside = !winRect || (r.x >= winRect.x - 10 && r.y >= winRect.y - 10 && r.x + r.w <= winRect.x + winRect.w + 10 && r.y + r.h <= winRect.y + winRect.h + 10);',
    '              if (inside) {',
    '                const meta = (getStr(cur, "AXDescription") + " " + getStr(cur, "AXPlaceholderValue") + " " + getStr(cur, "AXTitle")).toLowerCase();',
    '                let score = (role === "AXTextArea" ? 1000 : 0) + (r.y + r.h) + Math.min(r.w, 800) * 0.25;',
    '                if (/message|reply|prompt|ask|chat|claude|agent|composer|follow.?up|输入|发送|回复/.test(meta)) score += 600;',
    '                if (score > bestScore) { bestScore = score; best = { el: cur, rect: r }; }',
    '              }',
    '            }',
    '          }',
    '          const kids = getAttr(cur, "AXChildren");',
    '          if (kids && kids.count) for (let k = 0; k < kids.count; k++) q.push(kids.objectAtIndex(k));',
    '        }',
    '        if (best) {',
    '          $.AXUIElementSetAttributeValue(best.el, $("AXFocused"), $(true));',
    '          $.NSThread.sleepForTimeInterval(0.06);',
    '          const afterAx = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement"));',
    '          if (afterAx) { composerEl = afterAx; focusedInput = true; } else if (best.rect) {',
    '            const pt = { x: best.rect.x + Math.min(48, best.rect.w * 0.25), y: best.rect.y + best.rect.h * 0.5 };',
    '            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft));',
    '            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft));',
    '            $.NSThread.sleepForTimeInterval(0.10);',
    '            composerEl = findEditableAncestor(getAttr(appEl, "AXFocusedUIElement")) || best.el;',
    '            focusedInput = true;',
    '          }',
    '        }',
    '      }',
    '      if (composerEl) { const v = getAttr(composerEl, "AXValue"); if (v !== null) beforeValLen = String(ObjC.unwrap(v) || "").length; }',
    '    }',
    '  }',
    '  if (!focusedInput || !isFront()) {',
    '    JSON.stringify({ ok: false, activated: isFront(), focused_input: false, pasted: false, auto_sent: false, reason: "composer_not_focused" });',
    '  } else {',
    '    postKey(9, $.kCGEventFlagMaskCommand);',
    '    $.NSThread.sleepForTimeInterval(0.20);',
    '    let pasteLikelyEmpty = false;',
    '    if (!isTerminal && composerEl && beforeValLen !== null) {',
    '      const vAfter = getAttr(composerEl, "AXValue");',
    '      if (vAfter !== null) { const n = String(ObjC.unwrap(vAfter) || "").length; if (n === beforeValLen && n === 0) pasteLikelyEmpty = true; }',
    '    }',
    '    if (pasteLikelyEmpty) {',
    '      JSON.stringify({ ok: false, activated: true, focused_input: true, pasted: false, auto_sent: false, reason: "paste_no_effect" });',
    '    } else {',
    '      let didAutoSend = false;',
    '      if (autoSend && isFront()) { postKey(36, 0); didAutoSend = true; }',
    '      JSON.stringify({ ok: true, activated: true, focused_input: true, pasted: true, auto_sent: didAutoSend, reason: "" });',
    '    }',
    '  }',
    '}',
  ].join(' ');
}

function deliverPromptToAppComposer(
  promptText,
  { sendMode = 'prefill', macBundleIds = [], winProcessRegex = '', delayMs = 280 } = {}
) {
  const cleanPrompt = String(promptText || '').replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
  const candidates = Array.isArray(macBundleIds) ? macBundleIds.filter(Boolean) : [];
  const targetHint = candidates[0] || '';
  if (!cleanPrompt || !candidates.length) {
    return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
  }
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1' || process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION === '1') {
    return { delivered: false, autoSent: false, permissionNeeded: false, skipped: true, targetHint };
  }

  const copied = writeSystemClipboard(cleanPrompt);
  const wantAutoSend = sendMode === 'auto_send';
  const safeDelaySec = Math.max(0.12, Math.min(2.0, (Number(delayMs) || 280) / 1000)).toFixed(3);

  if (process.platform === 'darwin') {
    if (!copied) {
      return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
    }
    const findRes = spawnSync('osascript', ['-l', 'JavaScript', '-e', MAC_FIND_RUNNING_JXA], {
      encoding: 'utf8',
      timeout: 1800,
      env: { ...process.env, VA_TARGET_BUNDLES: candidates.join(',') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const matchedBid = findRes.status === 0 ? String(findRes.stdout || '').trim() : '';
    if (!matchedBid) {
      return { delivered: false, autoSent: false, permissionNeeded: false, reason: 'target_not_running', targetHint };
    }

    spawnSync('open', ['-b', matchedBid], { timeout: 1800, stdio: 'ignore' });

    if (!checkMacAccessibilityTrusted()) {
      return {
        delivered: true,
        autoSent: false,
        permissionNeeded: true,
        targetBundleId: matchedBid,
        targetHint,
      };
    }

    const isTerminal = TERMINAL_MAC_BUNDLE_IDS.has(matchedBid);
    try {
      const delRes = spawnSync('osascript', ['-l', 'JavaScript', '-e', buildMacDeliverJxa(safeDelaySec)], {
        encoding: 'utf8',
        timeout: 4500,
        env: {
          ...process.env,
          VA_TARGET_BID: matchedBid,
          VA_AUTO_SEND: wantAutoSend ? '1' : '0',
          VA_IS_TERMINAL: isTerminal ? '1' : '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let parsed = null;
      if (delRes.status === 0) {
        try {
          parsed = JSON.parse(String(delRes.stdout || '').trim());
        } catch {}
      }
      if (parsed && parsed.ok) {
        return {
          delivered: true,
          autoSent: Boolean(parsed.auto_sent),
          permissionNeeded: false,
          activated: true,
          targetBundleId: matchedBid,
          targetHint,
        };
      }
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: false,
        activated: Boolean(parsed?.activated),
        reason: String(parsed?.reason || 'delivery_failed'),
        targetBundleId: matchedBid,
        targetHint,
      };
    } catch {
      return {
        delivered: false,
        autoSent: false,
        permissionNeeded: false,
        activated: false,
        reason: 'delivery_exception',
        targetBundleId: matchedBid,
        targetHint,
      };
    }
  }

  if (process.platform === 'win32') {
    if (!copied || !winProcessRegex) {
      return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
    }
    const safeDelayMs = Math.max(120, Math.min(2000, Math.round(Number(delayMs) || 280)));
    const ps = [
      'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class VaWin { [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\\"user32.dll\\")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\\"user32.dll\\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); }";',
      `$target = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -match "${winProcessRegex}" } | Select-Object -First 1;`,
      'if (-not $target) { exit 2 }',
      '[void][VaWin]::ShowWindow($target.MainWindowHandle, 9);',
      '[void][VaWin]::SetForegroundWindow($target.MainWindowHandle);',
      `Start-Sleep -Milliseconds ${safeDelayMs};`,
      '$h = [VaWin]::GetForegroundWindow(); [uint32]$fgPid = 0; [void][VaWin]::GetWindowThreadProcessId($h, [ref]$fgPid);',
      'if ($fgPid -eq $target.Id) {',
      '  Add-Type -AssemblyName System.Windows.Forms;',
      '  [System.Windows.Forms.SendKeys]::SendWait("^v");',
      ...(wantAutoSend
        ? [
            '  Start-Sleep -Milliseconds 180;',
            '  $h2 = [VaWin]::GetForegroundWindow(); [uint32]$fgPid2 = 0; [void][VaWin]::GetWindowThreadProcessId($h2, [ref]$fgPid2);',
            '  if ($fgPid2 -eq $target.Id) { [System.Windows.Forms.SendKeys]::SendWait("{ENTER}"); }',
          ]
        : []),
      '}',
    ].join(' ');
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      return { delivered: true, autoSent: wantAutoSend, permissionNeeded: false, targetHint };
    } catch {
      return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
    }
  }

  return { delivered: false, autoSent: false, permissionNeeded: false, targetHint };
}

/**
 * Deliver a prompt directly into the active Claude Desktop (`com.anthropic.claudefordesktop`)
 * or Claude Code terminal composer.
 */
export function deliverPromptToClaudeComposer(
  promptText,
  { sendMode = 'prefill', isDesktop = true, terminalApp = '', delayMs = 280 } = {}
) {
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: resolveClaudeMacBundleIds({ isDesktop, terminalApp }),
    winProcessRegex: isDesktop
      ? '(?i)^claude'
      : '(?i)^(claude|WindowsTerminal|Code|Cursor|wezterm-gui|alacritty|pwsh|powershell|cmd)',
    delayMs,
  });
}

/**
 * Deliver a prompt directly into the active Cursor IDE (`com.todesktop.230313mzl4w4u92`) composer.
 */
export function deliverPromptToCursorComposer(promptText, { sendMode = 'prefill', delayMs = 280 } = {}) {
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: [CURSOR_DESKTOP_BUNDLE_ID],
    winProcessRegex: '(?i)^cursor$',
    delayMs,
  });
}

/**
 * Deliver a prompt directly into the active VS Code or Windsurf IDE composer.
 */
export function deliverPromptToIdeComposer(
  promptText,
  { host = 'VS Code', sendMode = 'prefill', delayMs = 280 } = {}
) {
  const isWindsurf = host === 'Windsurf';
  return deliverPromptToAppComposer(promptText, {
    sendMode,
    macBundleIds: isWindsurf
      ? ['com.exafunction.windsurf']
      : ['com.microsoft.VSCode', 'com.microsoft.VSCodeInsiders'],
    winProcessRegex: isWindsurf ? '(?i)^windsurf$' : '(?i)^code$',
    delayMs,
  });
}

/**
 * Safely open a local loopback workbench URL.
 * When launched from Codex Desktop (or when preferCodexBrowser/codexThreadId is set),
 * opens directly inside Codex Desktop's built-in In-App Browser via codex:// deep link
 * instead of popping an external browser window.
 */
export function openSystemBrowser(rawUrl, { codexThreadId = '', preferCodexBrowser = null } = {}) {
  if (process.env.VIDEO_ANNOTATOR_NO_OPEN === '1') return false;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false;
  }
  const safeUrl = parsed.href;
  if (/[\r\n\0&|<>^%!"'`$;()]/.test(safeUrl)) {
    return false;
  }
  const envCodex = detectCodexEnv();
  const effectiveThreadId = codexThreadId || envCodex.threadId || '';
  const useCodexIab =
    preferCodexBrowser === true ||
    (preferCodexBrowser !== false && (envCodex.isCodexDesktop || Boolean(effectiveThreadId)));
  if (useCodexIab) {
    const deepLink = buildCodexBrowserUrl(safeUrl, { threadId: effectiveThreadId });
    if (deepLink && openCodexDeepLink(deepLink)) {
      return true;
    }
  }
  try {
    return spawnOsUrl(safeUrl);
  } catch {
    return false;
  }
}

/**
 * Start a pure Node.js loopback-only standalone HTTP Workbench server (no sidecar_sdk required).
 */
export async function startStandaloneWorkbench({
  port = 0,
  host = '127.0.0.1',
  workspaceRoots = [],
  videoPath = null,
  parentVideoPath = null,
  persistState = true,
  ownerKind = 'cli',
  hostHint = '',
  hostIsDesktop = null,
  hostTerminalApp = '',
  codexThreadId = '',
} = {}) {
  const bindHost = String(host || '127.0.0.1').trim().toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(bindHost)) {
    throw new Error(`Standalone workbench must bind to loopback only (got: ${host})`);
  }

  const core = createWorkbenchCore({
    getDefaultConversationId: () => '',
    defaultWorkspaceRoots: workspaceRoots,
    injectPreload: false,
    standaloneMode: true,
    hostHint,
    hostIsDesktop,
    hostTerminalApp,
    codexThreadId,
  });

  let sessionId = null;
  if (videoPath && String(videoPath).trim()) {
    const entry = await core.registry.registerVideo(String(videoPath).trim());
    sessionId = entry.session_id;
    if (parentVideoPath && String(parentVideoPath).trim()) {
      const parentEntry = await core.registry.registerVideo(String(parentVideoPath).trim(), { forCompare: true });
      if (parentEntry.video_path !== entry.video_path) {
        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        await store.setParentVideo(parentEntry.video_path);
      }
    }
  }

  const routeTable = new Map([
    ['GET:/api/health', core.handlers.health],
    ['POST:/api/activate', core.handlers.activate],
    ['GET:/api/rev', core.handlers.rev],
    ['GET:/api/sessions', core.handlers.sessions],
    ['POST:/api/discover', core.handlers.discover],
    ['POST:/api/browse-dir', core.handlers.browseDir],
    ['POST:/api/pick-file', core.handlers.pickFile],
    ['GET:/api/session-waveform', core.handlers.sessionWaveform],
    ['GET:/api/session-waveform-detail', core.handlers.sessionWaveformDetail],
    ['GET:/api/session-annotations', core.handlers.getSessionAnnotations],
    ['POST:/api/session-annotations', core.handlers.saveSessionAnnotations],
    ['POST:/api/session-submit', core.handlers.sessionSubmit],
    ['POST:/api/open-accessibility-settings', core.handlers.openAccessibilitySettings],
    ['POST:/api/ensure-ffmpeg', core.handlers.ensureFfmpeg],
    ['POST:/api/export', core.handlers.exportAnnotations],
    ['POST:/api/parent-review-action', core.handlers.parentReviewAction],
    ['POST:/api/link-parent', core.handlers.linkParent],
    ['POST:/api/qc', core.handlers.runQc],
    ['POST:/api/upload-ref-image', core.handlers.uploadRefImage],
    [
      'POST:/api/push-target',
      async (data = {}) => {
        const sid = String(data.sid || '').trim();
        const tabAlreadyOpen = core.hasLiveBrowserClient();
        if (sid) core.pushTargetSession(sid);
        if (data.host_context && typeof data.host_context === 'object') {
          const nextHost = String(data.host_context.host || '').trim();
          const nextIsDesktop =
            data.host_context.is_desktop === undefined ? null : Boolean(data.host_context.is_desktop);
          const nextTerminal = String(data.host_context.terminal_app || '').trim();
          const nextThread = String(data.host_context.thread_id || '').trim();
          if (nextHost) {
            core.setHostHint({
              host: nextHost,
              isDesktop: nextIsDesktop,
              terminalApp: nextTerminal,
              threadId: nextThread,
            });
          }
          await saveHostContext({
            host: nextHost,
            threadId: data.host_context.thread_id || '',
            isDesktop: Boolean(data.host_context.is_desktop),
            terminalApp: nextTerminal,
          }).catch(() => {});
        }
        return { ok: true, tab_already_open: tabAlreadyOpen, sid };
      },
    ],
  ]);

  const authToken = randomBytes(24).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      req.socket?.setNoDelay(true);
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const hostName = parseHostName(req.headers.host);
      if (!ALLOWED_LOOPBACK_HOSTS.has(hostName)) {
        sendJson(res, 400, { error: 'Invalid Host header' });
        return;
      }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: '' })) return;
        const html = core.renderHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: '' })) return;
        sendJson(res, 200, await core.handlers.health());
        return;
      }

      if (url.pathname === '/api/video-chunk' && req.method === 'GET') {
        if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: authToken })) return;
        await core.serveVideoChunk(req, res, url);
        return;
      }

      if (url.pathname === '/api/video-segment' && req.method === 'GET') {
        if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: authToken })) return;
        await core.serveVideoSegment(req, res, url);
        return;
      }

      if (url.pathname === '/api/ref-image' && req.method === 'GET') {
        if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: authToken })) return;
        await core.serveRefImage(req, res, url);
        return;
      }

      if (!validateLocalRequest(req, res, url, { allowCapabilityMedia: false, expectedToken: authToken })) return;

      const handler = routeTable.get(`${req.method}:${url.pathname}`);
      if (!handler) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      let data = {};
      if (req.method === 'GET' || req.method === 'HEAD') {
        data = Object.fromEntries(url.searchParams.entries());
      } else {
        data = await readJsonBody(req);
      }

      const result = await handler(data);
      if (result && result.__httpError) {
        sendJson(res, result.status || 400, result.payload);
      } else {
        sendJson(res, 200, result ?? {});
      }
    } catch (err) {
      sendJson(res, err?.status || 500, { error: String(err?.message || err) });
    }
  });

  server.timeout = 0;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(Number(port) || 0, bindHost, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : Number(port) || 0;
  const baseUrl = `http://${bindHost === '::1' ? '[::1]' : bindHost}:${actualPort}`;
  const url = formatWorkbenchUrl(baseUrl, sessionId, authToken);

  if (persistState) {
    try {
      atomicWriteJson(standaloneStatePath(), {
        pid: process.pid,
        owner_kind: ownerKind,
        version: PKG_VERSION,
        build_stamp: SERVER_BUILD_STAMP,
        host: bindHost,
        port: actualPort,
        url: baseUrl,
        token: authToken,
        started_at: new Date().toISOString(),
      });
    } catch {}
  }

  let closed = false;
  const isAlive = () => !closed && Boolean(server.listening);
  const close = () =>
    new Promise((resolveClose) => {
      if (closed) return resolveClose();
      closed = true;
      core.cleanup();
      if (persistState) {
        try {
          const sp = standaloneStatePath();
          const cur = safeRegularFileStat(sp) ? JSON.parse(readFileSync(sp, 'utf-8')) : null;
          if (cur && Number(cur.pid) === process.pid && Number(cur.port) === actualPort) unlinkSync(sp);
        } catch {}
      }
      try {
        server.closeAllConnections?.();
      } catch {}
      server.close(() => resolveClose());
    });

  return {
    server,
    port: actualPort,
    host: bindHost,
    baseUrl,
    url,
    token: authToken,
    sessionId,
    ownerKind,
    isAlive,
    pushTargetSession: core.pushTargetSession,
    hasLiveBrowserClient: core.hasLiveBrowserClient,
    setHostHint: core.setHostHint,
    close,
  };
}

let ensureStandaloneQueue = Promise.resolve();

function runSerialized(fn) {
  const next = ensureStandaloneQueue.then(fn, fn);
  ensureStandaloneQueue = next.catch(() => {});
  return next;
}

/**
 * Ensure a standalone workbench server is running:
 * 1. Reuse the caller's own live in-process server if provided (`ownedWorkbench`).
 * 2. Otherwise reuse a live user-launched CLI workbench (`owner_kind: 'cli'`).
 * 3. Otherwise start an isolated loopback server owned by this process (without
 *    cross-process sharing of ephemeral MCP servers, so one MCP client exiting
 *    never kills another host's active browser tab).
 */
export async function ensureStandaloneWorkbench({
  sessionId: existingSessionId = null,
  videoPath = null,
  parentVideoPath = null,
  workspaceRoots = [],
  openBrowser = true,
  port = 0,
  persistState = null,
  ownerKind = 'mcp',
  ownedWorkbench = null,
  codexThreadId = '',
  preferCodexBrowser = null,
  hostHint = '',
  hostIsDesktop = null,
  hostTerminalApp = '',
} = {}) {
  let sessionId = existingSessionId ? String(existingSessionId).trim() : null;
  if (!sessionId && videoPath && String(videoPath).trim()) {
    const reg = new SharedSessionRegistry();
    const entry = await reg.registerVideo(String(videoPath).trim());
    sessionId = entry.session_id;
    if (parentVideoPath && String(parentVideoPath).trim()) {
      const parentEntry = await reg.registerVideo(String(parentVideoPath).trim(), { forCompare: true });
      if (parentEntry.video_path !== entry.video_path) {
        const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
        await store.setParentVideo(parentEntry.video_path);
      }
    }
  }

  const envCodex = detectCodexEnv();
  const envClaude = detectClaudeEnv();
  const envCursor = detectCursorEnv();
  const envIde = detectIdeEnv();
  const cleanHint = String(hostHint || '').trim();
  const isClaudeHint = cleanHint === 'Claude' || (!cleanHint && envClaude.isClaude && !envCodex.threadId);
  const isCursorHint =
    cleanHint === 'Cursor' || (!cleanHint && !isClaudeHint && envCursor.isCursor && !envCodex.threadId);
  const isIdeHint =
    cleanHint === 'VS Code' ||
    cleanHint === 'Windsurf' ||
    (!cleanHint && !isClaudeHint && !isCursorHint && envIde.isIde && !envCodex.threadId);
  const effectiveHint =
    cleanHint || (isClaudeHint ? 'Claude' : isCursorHint ? 'Cursor' : isIdeHint ? envIde.host : '');
  const isNonCodexHint = Boolean(effectiveHint && effectiveHint !== 'Codex' && effectiveHint !== 'AI');
  const effectiveCodexThreadId = isNonCodexHint ? '' : codexThreadId || envCodex.threadId || '';
  const effectiveClaudeIsDesktop =
    hostIsDesktop !== null ? Boolean(hostIsDesktop) : envClaude.isClaudeDesktop || !envClaude.isClaudeCode;
  const effectiveClaudeTerminal = String(hostTerminalApp || envClaude.terminalApp || '').trim();
  const hostContextPayload = isClaudeHint
    ? {
        host: 'Claude',
        thread_id: '',
        is_desktop: effectiveClaudeIsDesktop,
        terminal_app: effectiveClaudeTerminal,
      }
    : isCursorHint || isIdeHint
      ? {
          host: effectiveHint,
          thread_id: '',
          is_desktop: true,
          terminal_app: '',
        }
      : isNonCodexHint
        ? { host: effectiveHint, thread_id: '', is_desktop: false, terminal_app: '' }
        : effectiveCodexThreadId || envCodex.isCodexDesktop
          ? {
              host: 'Codex',
              thread_id: effectiveCodexThreadId,
              is_desktop: envCodex.isCodexDesktop || Boolean(preferCodexBrowser),
              terminal_app: '',
            }
          : null;
  if (hostContextPayload && (hostContextPayload.thread_id || isNonCodexHint)) {
    await saveHostContext({
      host: hostContextPayload.host,
      threadId: hostContextPayload.thread_id,
      isDesktop: hostContextPayload.is_desktop,
      terminalApp: hostContextPayload.terminal_app || '',
    }).catch(() => {});
  }
  const shouldPersist = persistState !== null ? Boolean(persistState) : ownerKind === 'cli';

  const result = await runSerialized(async () => {
    if (ownedWorkbench && typeof ownedWorkbench.isAlive === 'function' && ownedWorkbench.isAlive()) {
      const url = formatWorkbenchUrl(ownedWorkbench.baseUrl, sessionId, ownedWorkbench.token || '');
      const tabAlreadyOpen =
        typeof ownedWorkbench.hasLiveBrowserClient === 'function' && ownedWorkbench.hasLiveBrowserClient();
      if (sessionId && typeof ownedWorkbench.pushTargetSession === 'function') {
        ownedWorkbench.pushTargetSession(sessionId);
      }
      if (hostContextPayload && typeof ownedWorkbench.setHostHint === 'function') {
        ownedWorkbench.setHostHint({
          host: hostContextPayload.host,
          isDesktop: hostContextPayload.is_desktop,
          terminalApp: hostContextPayload.terminal_app || '',
          threadId: hostContextPayload.thread_id || '',
        });
      }
      return {
        baseUrl: ownedWorkbench.baseUrl,
        url,
        token: ownedWorkbench.token || '',
        port: ownedWorkbench.port,
        sessionId,
        reused: true,
        tabAlreadyOpen,
        ownerKind: ownedWorkbench.ownerKind || ownerKind,
        isAlive: ownedWorkbench.isAlive,
        pushTargetSession: ownedWorkbench.pushTargetSession,
        hasLiveBrowserClient: ownedWorkbench.hasLiveBrowserClient,
        setHostHint: ownedWorkbench.setHostHint,
        close: async () => {},
      };
    }

    const acquire = async () => {
      const live = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
      if (live) {
        const pushed = await postLoopbackJson(
          live.baseUrl,
          '/api/push-target',
          {
            sid: sessionId || '',
            ...(hostContextPayload ? { host_context: hostContextPayload } : {}),
          },
          { token: live.token || '' }
        );
        const tabAlreadyOpen = Boolean(pushed && pushed.tab_already_open);
        const url = formatWorkbenchUrl(live.baseUrl, sessionId, live.token || '');
        return {
          baseUrl: live.baseUrl,
          url,
          token: live.token || '',
          port: live.port,
          sessionId,
          reused: true,
          tabAlreadyOpen,
          ownerKind: live.ownerKind,
          isAlive: () => true,
          close: async () => {},
        };
      }

      const started = await startStandaloneWorkbench({
        port,
        workspaceRoots,
        videoPath: null, // already registered above
        persistState: shouldPersist,
        ownerKind,
        hostHint: effectiveHint,
        hostIsDesktop: isClaudeHint ? effectiveClaudeIsDesktop : hostIsDesktop,
        hostTerminalApp: isClaudeHint ? effectiveClaudeTerminal : hostTerminalApp,
        codexThreadId: effectiveCodexThreadId,
      });
      const url = formatWorkbenchUrl(started.baseUrl, sessionId, started.token || '');
      return {
        baseUrl: started.baseUrl,
        url,
        token: started.token || '',
        port: started.port,
        sessionId,
        reused: false,
        tabAlreadyOpen: false,
        ownerKind: started.ownerKind,
        isAlive: started.isAlive,
        pushTargetSession: started.pushTargetSession,
        hasLiveBrowserClient: started.hasLiveBrowserClient,
        setHostHint: started.setHostHint,
        close: started.close,
      };
    };

    return shouldPersist ? withFileLock(`${standaloneStatePath()}.lock`, acquire) : acquire();
  });

  // Skip spawning a duplicate browser tab when the user's tab is already open and polling /api/rev
  const shouldLaunchTab = openBrowser && process.env.VIDEO_ANNOTATOR_NO_OPEN !== '1' && !result.tabAlreadyOpen;
  const browserOpened = shouldLaunchTab
    ? openSystemBrowser(result.url, {
        codexThreadId: effectiveCodexThreadId,
        preferCodexBrowser: isNonCodexHint ? false : preferCodexBrowser,
      })
    : false;
  return { ...result, browserOpened };
}
