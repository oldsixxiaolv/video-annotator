/**
 * Direct 1-click Send-to-AI bridge between the standalone browser workbench and
 * MCP clients (Codex Desktop/CLI, Claude Desktop/Code, Cursor, etc.).
 * - Instant 0ms wakeup via in-process EventEmitter when workbench and MCP share a process.
 * - Cross-process wakeup (<250ms) via atomic JSON signal files in `<dataDir>` when the user
 *   launched `video-annotator open` separately.
 * - Automatic PID liveness & staleness pruning so crashed hosts never leave ghost indicators.
 */
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteJson, safeRegularFileStat, withFileLock } from './fs_atomic.mjs';
import { resolveDataDir } from './registry.mjs';

const STALE_WAITER_MS = 35_000;
const HEARTBEAT_MS = 5_000;
const CROSS_PROCESS_POLL_MS = 250;

const localEvents = new EventEmitter();
localEvents.setMaxListeners(64);

function waitersFile(dataDir = null) {
  return join(dataDir || resolveDataDir(), 'ai_waiters.json');
}

function signalsFile(dataDir = null) {
  return join(dataDir || resolveDataDir(), 'ai_submit_signals.json');
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonSafe(filePath, fallback) {
  const st = safeRegularFileStat(filePath);
  if (!st) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function pruneLiveWaiters(list, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  return list.filter((w) => {
    if (!w || typeof w !== 'object' || !w.id) return false;
    const updated = Number(w.updated_at || w.started_at || 0);
    if (!Number.isFinite(updated) || now - updated > STALE_WAITER_MS) return false;
    return isPidAlive(w.pid);
  });
}

export function detectHostLabel(clientInfo = null) {
  const raw = String(clientInfo?.name || '').toLowerCase();
  if (raw.includes('codex')) return 'Codex';
  if (raw.includes('claude')) return 'Claude';
  if (raw.includes('cursor')) return 'Cursor';
  if (raw.includes('windsurf')) return 'Windsurf';
  if (raw.includes('vscode') || raw.includes('visual studio code') || raw.includes('copilot')) return 'VS Code';
  if (raw.includes('opencode')) return 'OpenCode';
  if (raw.includes('cline')) return 'Cline';
  if (raw.includes('zed')) return 'Zed';
  return 'AI';
}

export function getActiveWaiterSync(sid = '', dataDir = null) {
  const doc = readJsonSafe(waitersFile(dataDir), { waiters: [] });
  const live = pruneLiveWaiters(doc.waiters);
  const targetSid = String(sid || '').trim();
  const matchRank = (w) => {
    if (targetSid && w.session_id === targetSid) return 2;
    if (targetSid && Array.isArray(w.related_session_ids) && w.related_session_ids.includes(targetSid)) return 1;
    if (w.session_id === '*') return 0;
    return -1;
  };
  const matching = live.filter((w) => matchRank(w) >= 0);
  if (!matching.length) {
    return { active: false, host: '', count: 0 };
  }
  // Prefer an exact session waiter over a related-session waiter over a wildcard waiter, then most recent
  matching.sort((a, b) => {
    const rankDiff = matchRank(b) - matchRank(a);
    if (rankDiff !== 0) return rankDiff;
    return Number(b.started_at || 0) - Number(a.started_at || 0);
  });
  return {
    active: true,
    host: String(matching[0].host || 'AI'),
    waiter_id: matching[0].id,
    count: matching.length,
  };
}

async function upsertWaiter(entry, dataDir = null) {
  const fp = waitersFile(dataDir);
  await withFileLock(`${fp}.lock`, async () => {
    const now = Date.now();
    const doc = readJsonSafe(fp, { waiters: [] });
    const live = pruneLiveWaiters(doc.waiters, now).filter((w) => w.id !== entry.id);
    live.push({ ...entry, updated_at: now });
    atomicWriteJson(fp, { waiters: live });
  });
}

async function removeWaiter(waiterId, dataDir = null) {
  const fp = waitersFile(dataDir);
  try {
    await withFileLock(`${fp}.lock`, async () => {
      const now = Date.now();
      const doc = readJsonSafe(fp, { waiters: [] });
      const live = pruneLiveWaiters(doc.waiters, now).filter((w) => w.id !== waiterId);
      atomicWriteJson(fp, { waiters: live });
    });
  } catch {}
}

export async function notifySubmit({
  sid,
  videoPath,
  openCount = 0,
  submittedAt = new Date().toISOString(),
  dataDir = null,
}) {
  const resolvedDir = dataDir || resolveDataDir();
  const waiter = getActiveWaiterSync(sid, resolvedDir);
  const sp = signalsFile(resolvedDir);
  let signalPayload = null;
  try {
    await withFileLock(`${sp}.lock`, async () => {
      const cur = readJsonSafe(sp, { seq: 0, latest: null });
      const nextSeq = (Number(cur.seq) || 0) + 1;
      signalPayload = {
        seq: nextSeq,
        sid: String(sid || ''),
        video_path: String(videoPath || ''),
        open_count: Number(openCount) || 0,
        submitted_at: String(submittedAt || new Date().toISOString()),
        emitted_at: Date.now(),
        data_dir: resolvedDir,
      };
      atomicWriteJson(sp, { seq: nextSeq, latest: signalPayload });
    });
  } catch {
    signalPayload = {
      seq: Date.now(),
      sid: String(sid || ''),
      video_path: String(videoPath || ''),
      open_count: Number(openCount) || 0,
      submitted_at: String(submittedAt || new Date().toISOString()),
      emitted_at: Date.now(),
      data_dir: resolvedDir,
    };
  }
  localEvents.emit('submit', signalPayload);
  return {
    delivered: waiter.active,
    host: waiter.host || '',
    seq: signalPayload.seq,
  };
}

export function waitForSubmit({
  sid = '*',
  relatedSids = [],
  host = 'AI',
  timeoutMs = 600_000,
  signal = null,
  onProgress = null,
  dataDir = null,
} = {}) {
  const resolvedDir = dataDir || resolveDataDir();
  const targetSid = String(sid || '*').trim() || '*';
  const cleanRelated = Array.isArray(relatedSids)
    ? Array.from(
        new Set(
          relatedSids
            .map((s) => String(s || '').trim())
            .filter((s) => s && s !== '*' && s !== targetSid)
        )
      )
    : [];
  const waiterId = `w-${process.pid}-${randomBytes(6).toString('hex')}`;
  const startedAt = Date.now();
  const initialSig = readJsonSafe(signalsFile(resolvedDir), { seq: 0, latest: null });
  const baseSeq = Number(initialSig.seq) || 0;
  const baseEmittedAt = Number(initialSig.latest?.emitted_at || 0);

  if (signal?.aborted) {
    return Promise.resolve({ submitted: false, cancelled: true });
  }

  const waiterEntry = {
    id: waiterId,
    session_id: targetSid,
    ...(cleanRelated.length ? { related_session_ids: cleanRelated } : {}),
    host: String(host || 'AI'),
    pid: process.pid,
    started_at: startedAt,
    updated_at: startedAt,
  };

  return new Promise((resolveWait, rejectWait) => {
    let settled = false;
    let tick = 0;
    let hbTimer = null;
    let pollTimer = null;
    let timeoutTimer = null;
    let upsertPromise = Promise.resolve();

    const cleanupTimers = () => {
      if (hbTimer) clearInterval(hbTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      localEvents.off('submit', onLocalSubmit);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      upsertPromise
        .catch(() => {})
        .then(() => removeWaiter(waiterId, resolvedDir))
        .finally(() => resolveWait(result));
    };

    const isFreshSignal = (seq, emittedAt) =>
      seq > baseSeq || (emittedAt >= startedAt && (seq !== baseSeq || emittedAt > baseEmittedAt));

    const matches = (payload) => {
      if (!payload || typeof payload !== 'object') return false;
      if (payload.data_dir && payload.data_dir !== resolvedDir) return false;
      const seq = Number(payload.seq || 0);
      const emittedAt = Number(payload.emitted_at || 0);
      if (!isFreshSignal(seq, emittedAt)) return false;
      return targetSid === '*' || payload.sid === targetSid;
    };

    const onLocalSubmit = (payload) => {
      if (!matches(payload)) return;
      finish({
        submitted: true,
        sid: payload.sid,
        video_path: payload.video_path,
        open_count: payload.open_count,
        submitted_at: payload.submitted_at,
      });
    };

    const onAbort = () => finish({ submitted: false, cancelled: true });

    // Register local listener BEFORE async upsertWaiter so in-process submits cannot be missed.
    localEvents.on('submit', onLocalSubmit);
    if (signal) {
      if (signal.aborted) {
        finish({ submitted: false, cancelled: true });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    pollTimer = setInterval(() => {
      if (settled) return;
      const doc = readJsonSafe(signalsFile(resolvedDir), { seq: 0, latest: null });
      if (
        doc.latest &&
        isFreshSignal(Number(doc.seq || 0), Number(doc.latest.emitted_at || 0)) &&
        matches(doc.latest)
      ) {
        finish({
          submitted: true,
          sid: doc.latest.sid,
          video_path: doc.latest.video_path,
          open_count: doc.latest.open_count,
          submitted_at: doc.latest.submitted_at,
        });
      }
    }, CROSS_PROCESS_POLL_MS);
    pollTimer.unref?.();

    const safeTimeout = Math.max(1000, Math.min(3_500_000, Number(timeoutMs) || 600_000));
    timeoutTimer = setTimeout(() => {
      finish({ submitted: false, timed_out: true });
    }, safeTimeout);

    upsertPromise = upsertWaiter(waiterEntry, resolvedDir);
    upsertPromise.then(
      () => {
        if (settled) return;
        hbTimer = setInterval(() => {
          if (settled) return;
          tick += 1;
          upsertWaiter(waiterEntry, resolvedDir).catch(() => {});
          try {
            onProgress?.(tick);
          } catch {}
        }, HEARTBEAT_MS);
        hbTimer.unref?.();
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        rejectWait(err);
      }
    );
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const ALLOWED_LOOPBACK_HOSTS_BRIDGE = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_DEEPLINK_PROMPT_CHARS = 1800;
const SESSION_SCAN_FRESH_MS = 6 * 60 * 60 * 1000; // 6 hours

function hostContextFile(dataDir = null) {
  return join(dataDir || resolveDataDir(), 'host_context.json');
}

export function isValidUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

export function detectCodexEnv(env = process.env) {
  const threadRaw = String(env?.CODEX_THREAD_ID || env?.CODEX_SESSION_ID || '').trim();
  const threadId = isValidUuid(threadRaw) ? threadRaw : '';
  const originator = String(env?.CODEX_INTERNAL_ORIGINATOR_OVERRIDE || '').trim();
  const isCodexDesktop =
    /codex\s*desktop/i.test(originator) ||
    Boolean(env?.CODEX_APP_TOOLS_PIPE_PATH || env?.CODEX_APP_RUNTIME_CLI_PATH);
  const isCodex = Boolean(threadId || isCodexDesktop || /codex/i.test(originator));
  return {
    isCodex,
    isCodexDesktop,
    threadId,
    originator,
    host: isCodex ? 'Codex' : '',
  };
}

function sanitizeTerminalApp(raw) {
  return String(raw || '').replace(/[\r\n\0]/g, '').trim().slice(0, 80);
}

export function detectClaudeEnv(env = process.env) {
  const bundleId = sanitizeTerminalApp(env?.__CFBundleIdentifier || '');
  const isClaudeDesktop =
    bundleId === 'com.anthropic.claudefordesktop' ||
    String(env?.CLAUDE_DESKTOP || '').trim() === '1';
  const isClaudeCode = Boolean(
    String(env?.CLAUDECODE || '').trim() ||
      String(env?.CLAUDE_CODE_ENTRYPOINT || '').trim() ||
      String(env?.CLAUDE_CODE_SSE_PORT || '').trim() ||
      String(env?.CLAUDE_SESSION_ID || '').trim()
  );
  const isClaude = isClaudeDesktop || isClaudeCode;
  const rawTerm = sanitizeTerminalApp(env?.TERM_PROGRAM || env?.LC_TERMINAL || '');
  const terminalApp =
    rawTerm && rawTerm.toLowerCase() !== 'tmux' && rawTerm.toLowerCase() !== 'screen'
      ? rawTerm
      : bundleId && bundleId !== 'com.anthropic.claudefordesktop'
        ? bundleId
        : rawTerm;
  return {
    isClaude,
    isClaudeDesktop,
    isClaudeCode,
    terminalApp,
    host: isClaude ? 'Claude' : '',
  };
}

export function detectCursorEnv(env = process.env) {
  const bundleId = sanitizeTerminalApp(env?.__CFBundleIdentifier || '');
  const termProg = String(env?.TERM_PROGRAM || '').trim().toLowerCase();
  const isCursor = Boolean(
    bundleId === 'com.todesktop.230313mzl4w4u92' ||
      termProg === 'cursor' ||
      String(env?.CURSOR_TRACE_ID || '').trim() ||
      String(env?.CURSOR_AGENT || '').trim() ||
      String(env?.CURSOR_CLI || '').trim() ||
      String(env?.CURSOR_EXTENSION_HOST_ROLE || '').trim() ||
      /cursor/i.test(String(env?.VSCODE_GIT_ASKPASS_NODE || ''))
  );
  return {
    isCursor,
    isCursorDesktop: isCursor,
    host: isCursor ? 'Cursor' : '',
  };
}

export function detectIdeEnv(env = process.env) {
  const bundleId = sanitizeTerminalApp(env?.__CFBundleIdentifier || '');
  const termProg = String(env?.TERM_PROGRAM || '').trim().toLowerCase();
  const isWindsurf = Boolean(
    bundleId === 'com.exafunction.windsurf' ||
      termProg === 'windsurf' ||
      /windsurf/i.test(String(env?.VSCODE_GIT_ASKPASS_NODE || ''))
  );
  if (isWindsurf) {
    return { isIde: true, host: 'Windsurf', mode: 'windsurf_composer' };
  }
  const isVsCode = Boolean(
    bundleId === 'com.microsoft.VSCode' ||
      bundleId === 'com.microsoft.VSCodeInsiders' ||
      termProg === 'vscode' ||
      String(env?.VSCODE_IPC_HOOK_CLI || '').trim()
  );
  if (isVsCode) {
    return { isIde: true, host: 'VS Code', mode: 'vscode_composer' };
  }
  return { isIde: false, host: '', mode: 'none' };
}

const SESSION_SCAN_CACHE = new Map();
const SESSION_SCAN_CACHE_TTL_MS = 5_000;

export function findLatestCodexSessionThreadId({
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
  maxAgeMs = SESSION_SCAN_FRESH_MS,
} = {}) {
  const cacheKey = `${codexHome}|${maxAgeMs}`;
  const cached = SESSION_SCAN_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < SESSION_SCAN_CACHE_TTL_MS) {
    return cached.threadId;
  }
  let result = '';
  try {
    const sessionsRoot = join(codexHome, 'sessions');
    const years = readdirSync(sessionsRoot).filter((d) => /^\d{4}$/.test(d)).sort().reverse();
    let best = null;
    const now = Date.now();
    let dayDirsChecked = 0;
    outer: for (const y of years) {
      const yDir = join(sessionsRoot, y);
      let months;
      try { months = readdirSync(yDir).filter((d) => /^\d{2}$/.test(d)).sort().reverse(); } catch { continue; }
      for (const m of months) {
        const mDir = join(yDir, m);
        let days;
        try { days = readdirSync(mDir).filter((d) => /^\d{2}$/.test(d)).sort().reverse(); } catch { continue; }
        for (const d of days) {
          dayDirsChecked += 1;
          const dDir = join(mDir, d);
          let files;
          try { files = readdirSync(dDir); } catch { continue; }
          for (const f of files) {
            const match = ROLLOUT_UUID_RE.exec(f);
            if (!match) continue;
            try {
              const st = statSync(join(dDir, f));
              if (!st.isFile()) continue;
              if (maxAgeMs > 0 && now - st.mtimeMs > maxAgeMs) continue;
              if (!best || st.mtimeMs > best.mtimeMs) {
                best = { threadId: match[1], mtimeMs: st.mtimeMs };
              }
            } catch {}
          }
          if (dayDirsChecked >= 3) break outer;
        }
      }
    }
    result = best ? best.threadId : '';
  } catch {
    result = '';
  }
  SESSION_SCAN_CACHE.set(cacheKey, { at: Date.now(), threadId: result });
  return result;
}

export async function saveHostContext({
  host = '',
  threadId = '',
  isDesktop = false,
  terminalApp = '',
  dataDir = null,
} = {}) {
  const cleanHost = String(host || '').trim();
  const cleanThread = isValidUuid(threadId) ? String(threadId).trim() : '';
  const cleanTerminal = sanitizeTerminalApp(terminalApp);
  if (!cleanHost && !cleanThread) return null;
  const fp = hostContextFile(dataDir);
  const payload = {
    host: cleanHost || (cleanThread ? 'Codex' : ''),
    thread_id: cleanThread,
    is_desktop: Boolean(isDesktop),
    terminal_app: cleanTerminal,
    pid: process.pid,
    updated_at: Date.now(),
  };
  await withFileLock(`${fp}.lock`, async () => {
    atomicWriteJson(fp, payload);
  });
  return payload;
}

export function getHostContextSync(dataDir = null) {
  const doc = readJsonSafe(hostContextFile(dataDir), null);
  if (!doc || typeof doc !== 'object') return null;
  const threadId = isValidUuid(doc.thread_id) ? String(doc.thread_id).trim() : '';
  const host = String(doc.host || '').trim();
  if (!host && !threadId) return null;
  return {
    host: host || (threadId ? 'Codex' : ''),
    thread_id: threadId,
    is_desktop: Boolean(doc.is_desktop),
    terminal_app: sanitizeTerminalApp(doc.terminal_app),
    updated_at: Number(doc.updated_at || 0),
  };
}

export function resolveHostTargetSync({
  env = process.env,
  dataDir = null,
  allowSessionScan = true,
  codexHome = null,
} = {}) {
  const envInfo = detectCodexEnv(env);
  if (envInfo.threadId) {
    return {
      host: 'Codex',
      thread_id: envInfo.threadId,
      is_desktop: envInfo.isCodexDesktop,
      terminal_app: '',
      mode: 'codex_deeplink',
    };
  }
  const claudeEnv = detectClaudeEnv(env);
  const cursorEnv = detectCursorEnv(env);
  const ideEnv = detectIdeEnv(env);
  const saved = getHostContextSync(dataDir);
  if (claudeEnv.isClaude) {
    return {
      host: 'Claude',
      thread_id: '',
      is_desktop: saved?.host === 'Claude' ? saved.is_desktop : claudeEnv.isClaudeDesktop,
      terminal_app: (saved?.host === 'Claude' ? saved.terminal_app : '') || claudeEnv.terminalApp,
      mode: 'claude_composer',
    };
  }
  if (cursorEnv.isCursor) {
    return {
      host: 'Cursor',
      thread_id: '',
      is_desktop: true,
      terminal_app: '',
      mode: 'cursor_composer',
    };
  }
  if (ideEnv.isIde) {
    return {
      host: ideEnv.host,
      thread_id: '',
      is_desktop: true,
      terminal_app: '',
      mode: ideEnv.mode,
    };
  }
  if (saved && saved.host === 'Claude') {
    return {
      host: 'Claude',
      thread_id: '',
      is_desktop: saved.is_desktop,
      terminal_app: saved.terminal_app || claudeEnv.terminalApp,
      mode: 'claude_composer',
    };
  }
  if (saved && saved.host === 'Cursor') {
    return {
      host: 'Cursor',
      thread_id: '',
      is_desktop: true,
      terminal_app: '',
      mode: 'cursor_composer',
    };
  }
  if (saved && (saved.host === 'VS Code' || saved.host === 'Windsurf')) {
    return {
      host: saved.host,
      thread_id: '',
      is_desktop: true,
      terminal_app: '',
      mode: saved.host === 'Windsurf' ? 'windsurf_composer' : 'vscode_composer',
    };
  }
  if (saved && saved.thread_id) {
    return {
      host: saved.host || 'Codex',
      thread_id: saved.thread_id,
      is_desktop: saved.is_desktop,
      terminal_app: '',
      mode: 'codex_deeplink',
    };
  }
  if (saved && saved.host && saved.host !== 'Codex') {
    return {
      host: saved.host,
      thread_id: '',
      is_desktop: saved.is_desktop,
      terminal_app: saved.terminal_app || '',
      mode: 'none',
    };
  }
  if (allowSessionScan && env?.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN !== '1') {
    const home = codexHome || env?.CODEX_HOME || join(homedir(), '.codex');
    const scanned = findLatestCodexSessionThreadId({ codexHome: home });
    if (scanned) {
      return {
        host: 'Codex',
        thread_id: scanned,
        is_desktop: true,
        terminal_app: '',
        mode: 'codex_deeplink',
      };
    }
  }
  return { host: '', thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' };
}

export function buildCodexBrowserUrl(loopbackUrl, { threadId = '' } = {}) {
  let parsed;
  try {
    parsed = new URL(String(loopbackUrl || ''));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' || !ALLOWED_LOOPBACK_HOSTS_BRIDGE.has(parsed.hostname.toLowerCase())) {
    return '';
  }
  const safeHref = parsed.href;
  if (/[\r\n\0]/.test(safeHref)) return '';
  const cleanThread = isValidUuid(threadId) ? String(threadId).trim() : '';
  if (cleanThread) {
    return `codex://threads/${cleanThread}?browserUrl=${encodeURIComponent(safeHref)}`;
  }
  return `codex://browser?url=${encodeURIComponent(safeHref)}`;
}

export function buildCodexThreadPromptUrl(threadId, promptText) {
  const cleanThread = isValidUuid(threadId) ? String(threadId).trim() : '';
  if (!cleanThread) return '';
  let cleanPrompt = String(promptText || '').replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
  if (!cleanPrompt) return '';
  if (cleanPrompt.length > MAX_DEEPLINK_PROMPT_CHARS) {
    cleanPrompt =
      cleanPrompt.slice(0, MAX_DEEPLINK_PROMPT_CHARS - 80).trimEnd() +
      '\n... (truncated; call list_annotations / video-annotator list for full details)';
  }
  return `codex://threads/${cleanThread}?prompt=${encodeURIComponent(cleanPrompt)}`;
}
