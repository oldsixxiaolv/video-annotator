/**
 * Shared session registry and hook deduplication state — pure Node.js ESM.
 * Directory browsing / discovery / native picker live in ./browse.mjs (re-exported here).
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { VIDEO_EXTS } from './browse.mjs';
import {
  atomicWriteJson,
  expandTilde,
  resolveBaseDataDir,
  safeRegularFileStat,
  uriToLocalPath,
  withFileLock,
} from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { annotationsPathFor, peekAnnotationRevMetaSync } from './store.mjs';

export { browseDirectorySync, discoverVideos, discoverVideosFast, pickNativeScreenColor, pickNativeVideoFile } from './browse.mjs';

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
  return ensureDir(resolveBaseDataDir());
}

function mintSessionId() {
  return randomBytes(16).toString('hex');
}

function nowIsoSecond() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function computeOpenFingerprint(sid, openItems) {
  const canonical = openItems.map((a) => ({
    arrow: a.arrow ?? null,
    box: a.box ?? null,
    color_sample: a.color_sample ?? null,
    end_frame: a.end_frame ?? null,
    end_time: a.end_time ?? null,
    frame: a.frame ?? 0,
    id: a.id ?? '',
    ref_image: a.ref_image ?? null,
    strokes: a.strokes ?? null,
    tag: a.tag ?? '',
    target_box: a.target_box ?? null,
    text: a.text ?? '',
    time: a.time ?? 0,
  }));
  const digest = createHash('sha256').update(JSON.stringify(canonical), 'utf-8').digest('hex').slice(0, 16);
  return `${sid}:${digest}`;
}

export function readHookDelivered(dataDir = null) {
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  const st = safeRegularFileStat(stateFile);
  if (!st) return {};
  try {
    const loaded = JSON.parse(readFileSync(stateFile, 'utf-8'));
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      const out = {};
      for (const [k, v] of Object.entries(loaded)) out[String(k)] = String(v);
      return out;
    }
  } catch {}
  return {};
}

/** Lock → read → mutate → write (only when `mutate` returns true) for hook_delivered.json. */
async function mutateHookDelivered(dataDir, mutate, { skipIfMissing = true } = {}) {
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  if (skipIfMissing && !existsSync(stateFile)) return;
  await withFileLock(`${stateFile}.lock`, async () => {
    const cur = readHookDelivered(ddir);
    if (mutate(cur)) atomicWriteJson(stateFile, cur);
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
      if (String(v).startsWith(prefix)) {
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
const MAX_REG_MEM_CACHE = 32;
const REV_VALID_CACHE_TTL_MS = 2000;

function regCachePut(pathKey, entry) {
  if (REG_MEM_CACHE.has(pathKey)) {
    REG_MEM_CACHE.delete(pathKey);
  } else if (REG_MEM_CACHE.size >= MAX_REG_MEM_CACHE) {
    REG_MEM_CACHE.delete(REG_MEM_CACHE.keys().next().value);
  }
  REG_MEM_CACHE.set(pathKey, entry);
}

const MAX_SNAPSHOT_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_STORED_SNAPSHOTS = 6;

export function videoFileStampSync(videoPath) {
  const st = safeRegularFileStat(videoPath);
  return st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '';
}

export async function capturePreRenderSnapshot(videoPath, store, { forceRefresh = false, dataDir = null } = {}) {
  try {
    const st = safeRegularFileStat(videoPath);
    if (!st || st.size <= 0 || st.size > MAX_SNAPSHOT_VIDEO_BYTES) return null;
    const real = realpathSync(resolve(expandTilde(videoPath)));
    const stamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
    const doc = store.loadDocumentSync();
    if (!doc.annotations.some((a) => a.status === 'open')) return doc.last_snapshot || null;

    const prev = doc.last_snapshot;
    if (prev?.path && safeRegularFileStat(prev.path)) {
      if (prev.source_stamp === stamp || !forceRefresh) return prev;
    }

    const revDir = ensureDir(join(dataDir ? resolve(dataDir) : resolveDataDir(), 'revisions'));
    const ext = extname(real) || '.mp4';
    const stem = basename(real, ext).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'clip';
    const hash = createHash('sha256').update(`${real}:${stamp}`).digest('hex').slice(0, 10);
    const snapPath = join(revDir, `${stem}_snap_${hash}${ext}`);
    if (!safeRegularFileStat(snapPath)) {
      copyFileSync(real, snapPath, fsConstants.COPYFILE_FICLONE);
    }

    // Bounded GC: keep at most MAX_STORED_SNAPSHOTS files in revisions/
    try {
      const files = readdirSync(revDir)
        .map((n) => {
          const fp = join(revDir, n);
          const fst = safeRegularFileStat(fp);
          return fst ? { fp, mtime: fst.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
      for (let i = MAX_STORED_SNAPSHOTS; i < files.length; i++) {
        if (files[i].fp !== snapPath) {
          try { unlinkSync(files[i].fp); } catch {}
        }
      }
    } catch {}

    const info = { path: snapPath, source_stamp: stamp, created_at: new Date().toISOString() };
    await store.recordSnapshot(info);
    return info;
  } catch {
    return null;
  }
}

export class SharedSessionRegistry {
  constructor(registryPath = null) {
    this.path = registryPath ? resolve(expandTilde(registryPath)) : join(resolveDataDir(), 'sessions.json');
    mkdirSync(dirname(this.path), { recursive: true });
    this.lockPath = `${this.path}.lock`;
  }

  #readCachedEntrySync({ bypassCache = false } = {}) {
    const st = safeRegularFileStat(this.path);
    if (!st) {
      REG_MEM_CACHE.delete(this.path);
      return {
        st: null,
        stamp: '',
        doc: { latest_session_id: null, conversations: {}, sessions: {}, updated_at: null },
        validSummary: null,
      };
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!bypassCache) {
      const hit = REG_MEM_CACHE.get(this.path);
      if (hit && hit.stamp === stamp) {
        return { ...hit, st };
      }
    }
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf-8'));
      if (raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object') {
        const doc = {
          latest_session_id: raw.latest_session_id || null,
          conversations: raw.conversations && typeof raw.conversations === 'object' ? raw.conversations : {},
          updated_at: raw.updated_at || null,
          sessions: raw.sessions,
        };
        const entry = { stamp, doc, validSummary: null };
        regCachePut(this.path, entry);
        return { ...entry, st };
      }
    } catch {}
    return {
      st,
      stamp: '',
      doc: { latest_session_id: null, conversations: {}, sessions: {}, updated_at: null },
      validSummary: null,
    };
  }

  readSync({ bypassCache = false } = {}) {
    return structuredClone(this.#readCachedEntrySync({ bypassCache }).doc);
  }

  writeSync(doc) {
    atomicWriteJson(this.path, doc);
    const st = safeRegularFileStat(this.path);
    if (st) {
      regCachePut(this.path, {
        stamp: `${st.size}:${st.mtimeMs}`,
        doc: structuredClone(doc),
        validSummary: null,
      });
    }
  }

  async registerVideo(videoPath, { sessionId = null, conversationId = null, forCompare = false, forceProbe = false } = {}) {
    const resolvedStr = validateVideoFileInput(videoPath);
    const meta = await probeVideo(resolvedStr, { force: forceProbe });
    const now = nowIsoSecond();

    return await withFileLock(this.lockPath, async () => {
      const doc = this.readSync({ bypassCache: true });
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
      // Prune dead sessions whose video files no longer exist on disk to keep sessions.json bounded
      for (const [k, existingEntry] of Object.entries(sessionsMap)) {
        if (k === sid) continue;
        if (!existingEntry || typeof existingEntry !== 'object' || !safeRegularFileStat(existingEntry.video_path)) {
          delete sessionsMap[k];
        }
      }
      if (doc.conversations && typeof doc.conversations === 'object') {
        for (const [ck, csid] of Object.entries(doc.conversations)) {
          if (!sessionsMap[csid]) delete doc.conversations[ck];
        }
      }
      if (!forCompare) {
        doc.latest_session_id = sid;
        const cleanConv = String(conversationId || '').trim();
        if (cleanConv) {
          doc.conversations[cleanConv] = sid;
        }
      }
      doc.updated_at = now;
      this.writeSync(doc);
      return structuredClone(entry);
    });
  }

  async bindConversation(conversationId, sessionId) {
    const cleanConv = String(conversationId || '').trim();
    const cleanSid = String(sessionId || '').trim();
    if (!cleanConv || !SESSION_TOKEN_RE.test(cleanSid)) return false;
    return await withFileLock(this.lockPath, async () => {
      const doc = this.readSync({ bypassCache: true });
      if (!doc.sessions?.[cleanSid]) return false;
      if (doc.conversations?.[cleanConv] === cleanSid) return true;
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
    const { doc } = this.#readCachedEntrySync();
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
    const { doc } = this.#readCachedEntrySync();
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
    const cached = this.#readCachedEntrySync();
    const regStat = cached.st;
    const doc = cached.doc;
    const now = Date.now();

    // Reuse validated session summary keyed by sessions.json stamp (+ short TTL) so hot /api/rev
    // polling avoids O(N_sessions) lstatSync and repeated full-document structuredClone.
    let summary = cached.validSummary;
    if (!summary || now - summary.at > REV_VALID_CACHE_TTL_MS) {
      const validIds = new Set();
      let lastSid = null;
      let lastOpenedAt = '';
      for (const [esid, entry] of Object.entries(doc.sessions || {})) {
        if (!entry || typeof entry !== 'object') continue;
        if (!safeRegularFileStat(entry.video_path)) continue;
        validIds.add(esid);
        const opened = String(entry.opened_at || '');
        if (lastSid === null || opened.localeCompare(lastOpenedAt) >= 0) {
          lastSid = esid;
          lastOpenedAt = opened;
        }
      }
      let latest = doc.latest_session_id;
      if (latest && !validIds.has(latest)) {
        latest = lastSid;
      }
      summary = { at: now, validIds, count: validIds.size, latest };
      const cacheRecord = REG_MEM_CACHE.get(this.path);
      if (cacheRecord && cacheRecord.stamp === cached.stamp) {
        cacheRecord.validSummary = summary;
      }
    }

    const convKey = String(convId || '').trim();
    let convSid = convKey ? doc.conversations?.[convKey] || null : null;
    if (convSid && !summary.validIds.has(convSid)) {
      convSid = null;
    }

    const targetSid = sid || convSid || summary.latest || '';
    let annMtime = 0;
    let annSize = 0;
    let parentAnnMtime = 0;
    let parentAnnSize = 0;
    let videoStamp = '';
    if (targetSid) {
      const entry = doc.sessions?.[targetSid];
      if (entry && typeof entry === 'object' && entry.video_path) {
        const vst = safeRegularFileStat(entry.video_path);
        if (vst) {
          videoStamp = `${vst.size}:${Math.trunc(vst.mtimeMs)}`;
          const annMeta = peekAnnotationRevMetaSync(entry.video_path, entry.meta?.fps || 30);
          annMtime = annMeta.mtimeMs;
          annSize = annMeta.size;
          if (annMeta.parentVideo) {
            const pst = safeRegularFileStat(annotationsPathFor(annMeta.parentVideo));
            if (pst) {
              parentAnnMtime = pst.mtimeMs;
              parentAnnSize = pst.size;
            }
          }
        }
      }
    }
    const rev = `${regStat ? regStat.mtimeMs : 0}:${summary.count}:${convSid || ''}:${annMtime}:${annSize}:${parentAnnMtime}:${parentAnnSize}:${videoStamp}`;
    return {
      ok: true,
      rev,
      video_stamp: videoStamp,
      conversation_session_id: convSid,
      latest_session_id: summary.latest,
      session_count: summary.count,
      ann_mtime: annMtime,
      ann_size: annSize,
    };
  }
}
