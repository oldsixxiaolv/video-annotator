/**
 * Shared session registry and hook deduplication state — pure Node.js ESM.
 * Directory browsing / discovery / native picker live in ./browse.mjs (re-exported here).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { VIDEO_EXTS } from './browse.mjs';
import {
  atomicWriteJson,
  expandTilde,
  safeRegularFileStat,
  uriToLocalPath,
  withFileLock,
} from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { annotationsPathFor } from './store.mjs';

export {
  browseDirectory,
  browseDirectorySync,
  discoverVideos,
  discoverVideosFast,
  pickNativeVideoFile,
} from './browse.mjs';

const SESSION_TOKEN_RE = /^[a-f0-9]{16,64}$/;
const MADE_DIRS = new Set();

function ensureDir(dir) {
  if (!MADE_DIRS.has(dir)) {
    mkdirSync(dir, { recursive: true });
    MADE_DIRS.add(dir);
  }
  return dir;
}

export function resolveDataDir() {
  for (const key of ['VIDEO_ANNOTATOR_DATA_DIR', 'PLUGIN_DATA']) {
    const val = (process.env[key] || '').trim();
    if (val) return ensureDir(resolve(expandTilde(val)));
  }
  const appData = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  return ensureDir(
    appData
      ? join(resolve(expandTilde(appData)), 'plugin_data', 'video-annotator')
      : join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'video-annotator')
  );
}

function mintSessionId() {
  return randomBytes(16).toString('hex');
}

function nowIsoSecond() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Fingerprint of "what the agent has already been told about" for one session.
 *
 * `updated_at` is part of the identity on purpose: a 重开 (reopen) flips `status` without
 * touching any content field, so with two or more annotations the open set — and therefore a
 * content-only digest — comes back byte-identical to the one already delivered and the hook
 * would silently suppress the user's reopen forever. Both writers bump `updated_at` on a
 * status transition (AnnotationStore.updateStatus, and the workbench's 重开 handler), so an
 * unchanged state still deduplicates while any deliberate transition re-announces itself.
 */
export function computeOpenFingerprint(sid, openItems) {
  const canonical = openItems.map((a) => canonicalOpenItem(a));
  const digest = createHash('sha256').update(JSON.stringify(canonical), 'utf-8').digest('hex').slice(0, 16);
  return `${sid}:${digest}`;
}

/** The exact fields that make up one annotation's "already told the agent" identity. */
function canonicalOpenItem(a) {
  return {
    arrow: a.arrow ?? null,
    box: a.box ?? null,
    end_frame: a.end_frame ?? null,
    end_time: a.end_time ?? null,
    frame: a.frame ?? 0,
    id: a.id ?? '',
    tag: a.tag ?? '',
    text: a.text ?? '',
    time: a.time ?? 0,
    updated_at: a.updated_at ?? '',
  };
}

/**
 * The same identity as computeOpenFingerprint, for one annotation. A whole-set fingerprint cannot
 * say *which* items the agent has already been told about: when the agent resolves part of a
 * delivered batch the open set shrinks, the fingerprint changes, and the hook would announce the
 * remaining items again on every later turn although SKILL.md promises no duplication of items
 * already submitted. Recording one digest per annotation lets the hook announce exactly the items
 * that are new or that changed (重开 bumps `updated_at`, so a deliberate reopen still re-announces).
 */
export function computeItemDigest(item) {
  return createHash('sha256').update(JSON.stringify(canonicalOpenItem(item)), 'utf-8').digest('hex').slice(0, 16);
}

/** `{ sid, items: { [annotationId]: digest } }` — the per-annotation form of a delivered record. */
export function isHookDeliveredRecord(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof value.sid === 'string'
    && Boolean(value.items)
    && typeof value.items === 'object'
    && !Array.isArray(value.items);
}

/**
 * A hook_delivered.json that exists but cannot be read must never be overwritten with an "empty"
 * document: that would silently drop every other conversation's delivered record, and those agents
 * would be handed their whole open set again as if nothing had ever been announced. Same rule as
 * RegistryCorruptError (./registry.mjs) and CorruptAnnotationsError (./store.mjs). Unlike those,
 * this file only caches deduplication state — losing it merely re-announces a block once — so the
 * writer moves the unreadable file aside and carries on instead of refusing to work.
 */
export class HookStateCorruptError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HookStateCorruptError';
    this.status = 409;
  }
}

/**
 * The delivered records in hook_delivered.json. A missing file is an empty document; an existing
 * file that cannot be parsed is an empty document too for a reader (announcing again is the safe
 * direction) but throws with `strict` so a writer can keep it from being overwritten.
 */
export function readHookDelivered(dataDir = null, { strict = false } = {}) {
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  const st = safeRegularFileStat(stateFile);
  if (!st) return {};
  let loaded;
  try {
    loaded = JSON.parse(readFileSync(stateFile, 'utf-8'));
  } catch (err) {
    if (strict) {
      throw new HookStateCorruptError(`Unreadable hook state ${stateFile}: ${err?.message || err}`);
    }
    return {};
  }
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
    if (strict) {
      throw new HookStateCorruptError(
        `Malformed hook state ${stateFile} (expected a JSON object of conversation records).`
      );
    }
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(loaded)) {
    out[String(k)] = isHookDeliveredRecord(v)
      ? { sid: v.sid, items: Object.fromEntries(Object.entries(v.items).map(([id, d]) => [String(id), String(d)])) }
      : String(v);
  }
  return out;
}

/** Lock → read → mutate → write (only when `mutate` returns true) for hook_delivered.json. */
async function mutateHookDelivered(dataDir, mutate, { skipIfMissing = true } = {}) {
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  if (skipIfMissing && !existsSync(stateFile)) return;
  await withFileLock(`${stateFile}.lock`, async () => {
    let cur;
    try {
      cur = readHookDelivered(ddir, { strict: true });
    } catch (err) {
      if (!(err instanceof HookStateCorruptError)) throw err;
      // Keep the unreadable file for repair instead of overwriting it, then start over: the
      // conversations it recorded are announced again once, which is the safe direction.
      const quarantine = `${stateFile}.corrupt-${Date.now()}`;
      try {
        renameSync(stateFile, quarantine);
      } catch {
        throw err;
      }
      process.stderr.write(`video-annotator: moved unreadable ${stateFile} to ${quarantine}\n`);
      cur = {};
    }
    if (mutate(cur)) atomicWriteJson(stateFile, cur, { mode: 0o600 });
  });
}

export async function recordHookDelivered(convId, fingerprint, dataDir = null) {
  const cleanConv = String(convId || '').trim();
  if (!cleanConv) return;
  await mutateHookDelivered(
    dataDir,
    (cur) => {
      if (cur[cleanConv] === fingerprint) return false;
      cur[cleanConv] = fingerprint;
      return true;
    },
    { skipIfMissing: false }
  );
}

/**
 * Record, per annotation, that the agent has been handed these items for session `sid`.
 *
 * The record is merged with what is already there for the same session, so an announcement of a
 * subset never makes the hook repeat the rest of an earlier batch, and a record written for a
 * different session starts over (this conversation has switched videos). `items` must be the
 * annotations exactly as the message carried them — an annotation added after the hand-off is
 * never part of a batch and must stay unrecorded so the hook still announces it.
 */
export async function recordHookDeliveredItems(convId, sid, items, dataDir = null) {
  const cleanConv = String(convId || '').trim();
  const cleanSid = String(sid || '').trim();
  if (!cleanConv || !cleanSid || !Array.isArray(items) || items.length === 0) return;
  const digests = {};
  for (const item of items) digests[String(item?.id ?? '')] = computeItemDigest(item || {});
  await mutateHookDelivered(
    dataDir,
    (cur) => {
      const prev = cur[cleanConv];
      const base = isHookDeliveredRecord(prev) && prev.sid === cleanSid ? prev.items : {};
      const merged = { ...base, ...digests };
      if (isHookDeliveredRecord(prev) && prev.sid === cleanSid) {
        const ids = Object.keys(merged);
        if (ids.length === Object.keys(prev.items).length && ids.every((id) => prev.items[id] === merged[id])) return false;
      }
      cur[cleanConv] = { sid: cleanSid, items: merged };
      return true;
    },
    { skipIfMissing: false }
  );
}

export async function clearHookDelivered(convId, dataDir = null) {
  const cleanConv = String(convId || '').trim();
  if (!cleanConv) return;
  await mutateHookDelivered(dataDir, (cur) => {
    if (!(cleanConv in cur)) return false;
    delete cur[cleanConv];
    return true;
  });
}

export async function clearHookDeliveredForSession(sid, dataDir = null) {
  const cleanSid = String(sid || '').trim();
  if (!cleanSid) return;
  const prefix = `${cleanSid}:`;
  await mutateHookDelivered(dataDir, (cur) => {
    let changed = false;
    for (const [k, v] of Object.entries(cur)) {
      // Both record shapes: the legacy whole-set fingerprint string and the per-annotation record.
      if (isHookDeliveredRecord(v) ? v.sid === cleanSid : String(v).startsWith(prefix)) {
        delete cur[k];
        changed = true;
      }
    }
    return changed;
  });
}

function validateVideoFileInput(rawInput) {
  const s = String(rawInput || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!s) throw new Error('Please enter or select a local video file path');
  const resolved = uriToLocalPath(s);
  if (!resolved) {
    const expanded = resolve(expandTilde(s));
    try {
      if (lstatSync(expanded).isSymbolicLink()) {
        throw new Error('Refusing to open symbolic link as video file');
      }
    } catch (e) {
      if (e.message.includes('symbolic link')) throw e;
    }
    throw new Error(`Video file not found: ${expanded}`);
  }
  if (!safeRegularFileStat(resolved)) {
    throw new Error(`Video file not found: ${resolved}`);
  }
  const ext = extname(resolved).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) {
    throw new Error(`Unsupported video extension '${ext}'. Expected one of ${Array.from(VIDEO_EXTS).join(', ')}.`);
  }
  return resolved;
}

const REG_MEM_CACHE = new Map();

// Monotonic in-process request counter plus the highest sequence that already claimed the
// conversation pointers, keyed by registry path + conversation. Module-level so every
// SharedSessionRegistry instance in one process (the MCP server builds a new one per call)
// shares the same ordering.
let CLAIM_SEQ = 0;
const LAST_CLAIM_SEQ = new Map();

/**
 * A registry that exists on disk but cannot be read (readFileSync failed, JSON is truncated,
 * or the document is not shaped like a registry) must never be overwritten: the writer would
 * otherwise persist an "empty" registry and silently delete every other session and every
 * conversation→session binding. Mirrors CorruptAnnotationsError in ./store.mjs (file left
 * untouched) so /api/activate surfaces the problem instead of destroying state.
 */
export class RegistryCorruptError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryCorruptError';
    this.status = 409;
  }
}

function emptyRegistryDoc() {
  return { latest_session_id: null, conversations: {}, sessions: {}, updated_at: null };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A parsed document we can represent losslessly; anything else is treated as unreadable. */
function hasRegistryShape(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.sessions)) return false;
  const conv = raw.conversations;
  return conv === undefined || conv === null || isPlainObject(conv);
}

export class SharedSessionRegistry {
  constructor(registryPath = null) {
    this.path = registryPath ? resolve(expandTilde(registryPath)) : join(resolveDataDir(), 'sessions.json');
    mkdirSync(dirname(this.path), { recursive: true });
    this.lockPath = `${this.path}.lock`;
  }

  /**
   * `forWrite` is for the mutating callers only: an existing-but-unreadable registry then
   * throws instead of degrading to an empty document. Read-only callers (every /api/rev poll,
   * the hook, the session list) keep the non-fatal empty document.
   */
  readSync({ bypassCache = false, forWrite = false } = {}) {
    const st = safeRegularFileStat(this.path);
    if (!st) {
      REG_MEM_CACHE.delete(this.path);
      return emptyRegistryDoc();
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!bypassCache && !forWrite) {
      const hit = REG_MEM_CACHE.get(this.path);
      if (hit && hit.stamp === stamp) {
        return structuredClone(hit.doc);
      }
    }
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf-8'));
    } catch (err) {
      if (forWrite) {
        throw new RegistryCorruptError(
          `Refusing to overwrite unreadable session registry ${this.path}: ${err?.message || err}. ` +
            'Repair or delete this file to continue.'
        );
      }
      return emptyRegistryDoc();
    }
    if (!hasRegistryShape(raw)) {
      if (forWrite) {
        throw new RegistryCorruptError(
          `Refusing to overwrite malformed session registry ${this.path} ` +
            '(expected a JSON object with a "sessions" map). Repair or delete this file to continue.'
        );
      }
      return emptyRegistryDoc();
    }
    const doc = {
      latest_session_id: raw.latest_session_id || null,
      conversations: isPlainObject(raw.conversations) ? raw.conversations : {},
      updated_at: raw.updated_at || null,
      sessions: raw.sessions,
    };
    REG_MEM_CACHE.set(this.path, { stamp, doc });
    return structuredClone(doc);
  }

  writeSync(doc) {
    // App-data state keeps its 0600 posture (session ids are validated tokens).
    atomicWriteJson(this.path, doc, { mode: 0o600 });
    const st = safeRegularFileStat(this.path);
    if (st) {
      REG_MEM_CACHE.set(this.path, { stamp: `${st.size}:${st.mtimeMs}`, doc: structuredClone(doc) });
    }
  }

  async registerVideo(videoPath, { sessionId = null, conversationId = null, forCompare = false, forceProbe = false, deferClaim = false } = {}) {
    const resolvedStr = validateVideoFileInput(videoPath);
    // Request order, captured before the (possibly slow) probe: see claimSession below.
    const claimSeq = ++CLAIM_SEQ;
    const meta = await probeVideo(resolvedStr, { force: forceProbe });
    const now = nowIsoSecond();

    return await withFileLock(this.lockPath, async () => {
      const doc = this.readSync({ bypassCache: true, forWrite: true });
      const sessionsMap = doc.sessions || (doc.sessions = {});
      let sid = sessionId && SESSION_TOKEN_RE.test(sessionId) ? sessionId : null;
      if (!sid) {
        for (const [existingSid, existingEntry] of Object.entries(sessionsMap)) {
          if (
            existingEntry &&
            typeof existingEntry === 'object' &&
            existingEntry.video_path === resolvedStr &&
            SESSION_TOKEN_RE.test(existingSid)
          ) {
            sid = existingSid;
            break;
          }
        }
      }
      if (!sid) {
        do {
          sid = mintSessionId();
        } while (sid in sessionsMap);
      }

      const entry = {
        session_id: sid,
        video_path: resolvedStr,
        meta,
        opened_at: sessionsMap[sid]?.opened_at || now,
      };
      sessionsMap[sid] = entry;
      // `deferClaim` registers the session without moving `latest_session_id` or the conversation
      // binding: the caller (the workbench's native file dialog) only *offered* this video and the
      // client may still decline it, so nothing here may claim that the user ended up on it. The
      // session entry is enough for the follow-up request to activate it by sid.
      if (!forCompare && !deferClaim) {
        const cleanConv = String(conversationId || '').trim();
        if (this.claimSession(cleanConv, claimSeq)) {
          doc.latest_session_id = sid;
          if (cleanConv) {
            doc.conversations[cleanConv] = sid;
          }
        }
      }
      doc.updated_at = now;
      this.writeSync(doc);
      return structuredClone(entry);
    });
  }

  /**
   * Decide whether this request may still claim `latest_session_id` and the conversation
   * binding. Probing happens outside the file lock, so two overlapping requests commit in
   * probe-completion order: without this guard the request the user issued *first* (a big or
   * headerless video whose ffprobe is slow) lands last and steals both pointers from the one
   * they actually ended on — the workbench rev poll then yanks the pane back and the hook
   * injects the abandoned video's annotations. Only a strictly newer request for the same
   * conversation may take the pointers; the superseded one still gets its session entry.
   * Ordering is per process (each sidecar / MCP server is its own process), and a claim by a
   * different conversation never blocks this one.
   */
  claimSession(cleanConv, claimSeq) {
    const key = `${this.path}\u0000${cleanConv}`;
    if (claimSeq < (LAST_CLAIM_SEQ.get(key) || 0)) return false;
    LAST_CLAIM_SEQ.set(key, claimSeq);
    return true;
  }

  async bindConversation(conversationId, sessionId) {
    const cleanConv = String(conversationId || '').trim();
    const cleanSid = String(sessionId || '').trim();
    if (!cleanConv || !SESSION_TOKEN_RE.test(cleanSid)) return false;
    const claimSeq = ++CLAIM_SEQ;
    return await withFileLock(this.lockPath, async () => {
      // Non-strict on purpose: an unreadable registry yields an empty document, so the session
      // is not found and this returns false without ever writing over the file.
      const doc = this.readSync({ bypassCache: true });
      if (!doc.sessions?.[cleanSid]) return false;
      if (doc.conversations?.[cleanConv] === cleanSid) return true;
      // Same ordering rule as registerVideo: a bind that was issued before a newer request for
      // this conversation already claimed it must not take the binding back.
      if (!this.claimSession(cleanConv, claimSeq)) return false;
      doc.conversations[cleanConv] = cleanSid;
      doc.updated_at = nowIsoSecond();
      this.writeSync(doc);
      return true;
    });
  }

  getConversationSessionSync(conversationId) {
    const cleanConv = String(conversationId || '').trim();
    if (!cleanConv) return null;
    const doc = this.readSync();
    const sid = doc.conversations?.[cleanConv];
    if (!sid) return null;
    return this.getSessionSync(sid);
  }

  getSessionSync(sessionId = null) {
    const doc = this.readSync();
    const sid = sessionId || doc.latest_session_id;
    if (!sid) return null;
    const entry = doc.sessions?.[sid];
    if (!entry || typeof entry !== 'object') return null;
    const st = safeRegularFileStat(entry.video_path);
    if (!st) return null;
    const meta = { ...(entry.meta || {}), path: entry.video_path, size_bytes: st.size };
    if (!meta.name) meta.name = basename(entry.video_path);
    return { ...entry, session_id: sid, meta, mtime_ms: st.mtimeMs };
  }

  listSessionsSync(conversationId = null) {
    const doc = this.readSync();
    const valid = [];
    const validIds = new Set();
    for (const [sid, entry] of Object.entries(doc.sessions || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const vpath = String(entry.video_path || '');
      const st = safeRegularFileStat(vpath);
      if (!st) continue;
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
        size_bytes: st.size,
        opened_at: entry.opened_at || '',
      });
    }
    valid.sort((a, b) => String(a.opened_at).localeCompare(String(b.opened_at)));
    let latest = doc.latest_session_id;
    if (latest && !validIds.has(latest)) {
      latest = valid.length ? valid[valid.length - 1].session_id : null;
    }
    const convKey = String(conversationId || '').trim();
    let convSid = convKey ? doc.conversations?.[convKey] || null : null;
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

  getRevStateSync(sid = '', convId = '') {
    const regStat = safeRegularFileStat(this.path);
    const info = this.listSessionsSync(convId);
    const targetSid = sid || info.conversation_session_id || info.latest_session_id || '';
    let annMtime = 0;
    let annSize = 0;
    if (targetSid) {
      const entry = this.getSessionSync(targetSid);
      if (entry?.video_path) {
        const ast = safeRegularFileStat(annotationsPathFor(entry.video_path));
        if (ast) {
          annMtime = ast.mtimeMs;
          annSize = ast.size;
        }
      }
    }
    const rev = `${regStat ? regStat.mtimeMs : 0}:${info.sessions.length}:${info.conversation_session_id || ''}:${annMtime}:${annSize}`;
    return {
      ok: true,
      rev,
      conversation_session_id: info.conversation_session_id,
      latest_session_id: info.latest_session_id,
      session_count: info.sessions.length,
      ann_mtime: annMtime,
      ann_size: annSize,
    };
  }
}
