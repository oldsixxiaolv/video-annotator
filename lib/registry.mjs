/**
 * Shared session registry, hook deduplication state, confined directory browser,
 * bounded video discovery, and native OS file picker — all in pure Node.js ESM.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  atomicWriteJson,
  AUGMENTED_ENV,
  expandTilde,
  IS_WIN,
  safeNonSymlinkDir,
  safeRegularFileStat,
  uriToLocalPath,
  whichBin,
  withFileLock,
} from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { annotationsPathFor } from './store.mjs';

const execFileAsync = promisify(execFile);

export const SESSION_TOKEN_RE = /^[a-f0-9]{16,64}$/;
export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);
export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  'Library',
  'AppData',
  'Application Data',
  'Applications',
  'System',
  'Windows',
  'Program Files',
  'Program Files (x86)',
  '$RECYCLE.BIN',
  'Trash',
  '.Trash',
  'proc',
  'sys',
  'dev',
]);

export function resolveDataDir() {
  for (const key of ['VIDEO_ANNOTATOR_DATA_DIR', 'PLUGIN_DATA']) {
    const val = (process.env[key] || '').trim();
    if (val) {
      const dir = resolve(expandTilde(val));
      mkdirSync(dir, { recursive: true });
      return dir;
    }
  }
  const appData = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const base = appData
    ? join(resolve(expandTilde(appData)), 'plugin_data', 'video-annotator')
    : join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'video-annotator');
  mkdirSync(base, { recursive: true });
  return base;
}

export function mintSessionId() {
  return randomBytes(16).toString('hex');
}

function nowIsoSecond() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function computeOpenFingerprint(sid, openItems) {
  const canonical = openItems.map((a) => ({
    arrow: a.arrow ?? null,
    box: a.box ?? null,
    end_frame: a.end_frame ?? null,
    end_time: a.end_time ?? null,
    frame: a.frame ?? 0,
    id: a.id ?? '',
    tag: a.tag ?? '',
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

export async function recordHookDelivered(convId, fingerprint, dataDir = null) {
  const cleanConv = String(convId || '').trim();
  if (!cleanConv) return;
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  const lockFile = join(ddir, 'hook_delivered.json.lock');
  await withFileLock(lockFile, async () => {
    const cur = readHookDelivered(ddir);
    if (cur[cleanConv] === fingerprint) return;
    cur[cleanConv] = fingerprint;
    atomicWriteJson(stateFile, cur);
  });
}

export async function clearHookDelivered(convId, dataDir = null) {
  const cleanConv = String(convId || '').trim();
  if (!cleanConv) return;
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  if (!existsSync(stateFile)) return;
  const lockFile = join(ddir, 'hook_delivered.json.lock');
  await withFileLock(lockFile, async () => {
    const cur = readHookDelivered(ddir);
    if (!(cleanConv in cur)) return;
    delete cur[cleanConv];
    atomicWriteJson(stateFile, cur);
  });
}

export async function clearHookDeliveredForSession(sid, dataDir = null) {
  const cleanSid = String(sid || '').trim();
  if (!cleanSid) return;
  const ddir = dataDir || resolveDataDir();
  const stateFile = join(ddir, 'hook_delivered.json');
  if (!existsSync(stateFile)) return;
  const prefix = `${cleanSid}:`;
  const lockFile = join(ddir, 'hook_delivered.json.lock');
  await withFileLock(lockFile, async () => {
    const cur = readHookDelivered(ddir);
    let changed = false;
    for (const [k, v] of Object.entries(cur)) {
      if (String(v).startsWith(prefix)) {
        delete cur[k];
        changed = true;
      }
    }
    if (changed) atomicWriteJson(stateFile, cur);
  });
}

export function validateVideoFileInput(rawInput) {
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

export class SharedSessionRegistry {
  constructor(registryPath = null) {
    this.path = registryPath ? resolve(expandTilde(registryPath)) : join(resolveDataDir(), 'sessions.json');
    mkdirSync(dirname(this.path), { recursive: true });
    this.lockPath = `${this.path}.lock`;
  }

  readSync({ bypassCache = false } = {}) {
    const st = safeRegularFileStat(this.path);
    if (!st) {
      REG_MEM_CACHE.delete(this.path);
      return { latest_session_id: null, conversations: {}, sessions: {}, updated_at: null };
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!bypassCache) {
      const hit = REG_MEM_CACHE.get(this.path);
      if (hit && hit.stamp === stamp) {
        return structuredClone(hit.doc);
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
        REG_MEM_CACHE.set(this.path, { stamp, doc });
        return structuredClone(doc);
      }
    } catch {}
    return { latest_session_id: null, conversations: {}, sessions: {}, updated_at: null };
  }

  writeSync(doc) {
    atomicWriteJson(this.path, doc);
    const st = safeRegularFileStat(this.path);
    if (st) {
      REG_MEM_CACHE.set(this.path, { stamp: `${st.size}:${st.mtimeMs}`, doc: structuredClone(doc) });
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

function hasForbiddenSegments(absPath, homeReal) {
  let rel = absPath;
  if (homeReal && (absPath === homeReal || absPath.startsWith(`${homeReal}${sep}`))) {
    rel = absPath.slice(homeReal.length);
  }
  const parts = rel.split(sep).filter(Boolean);
  return parts.some((p) => p.startsWith('.') || SKIP_DIRS.has(p));
}

export function resolveAllowedRoots(workspaceUris = [], registry = null) {
  const allowed = [];
  const seen = new Set();
  let homeReal = '';
  try {
    homeReal = realpathSync(homedir());
  } catch {
    homeReal = resolve(homedir());
  }

  const addRoot = (label, rawDir, checkSegments = false) => {
    const realDir = safeNonSymlinkDir(rawDir);
    if (!realDir) return;
    const parsed = parsePath(realDir);
    if (realDir === parsed.root || realDir === homeReal) return;
    if (checkSegments && hasForbiddenSegments(realDir, homeReal)) return;
    if (!seen.has(realDir)) {
      seen.add(realDir);
      allowed.push({ label, path: realDir });
    }
  };

  for (const uri of workspaceUris || []) {
    const p = uriToLocalPath(uri);
    if (p) addRoot(`Workspace (${basename(p)})`, p, false);
  }

  if (registry) {
    for (const s of registry.listSessionsSync().sessions) {
      if (s.video_path) addRoot(basename(dirname(s.video_path)), dirname(s.video_path), true);
    }
  }

  for (const sub of ['Desktop', 'Movies', 'Videos', 'Downloads']) {
    addRoot(sub, join(homedir(), sub), true);
  }
  return allowed;
}

function matchAllowedRoot(targetDirOrFile, allowed) {
  let realTarget;
  try {
    if (lstatSync(targetDirOrFile).isSymbolicLink()) return null;
    realTarget = realpathSync(targetDirOrFile);
  } catch {
    return null;
  }
  let best = null;
  for (const { path: root } of allowed) {
    const rel = relative(root, realTarget);
    if (rel.startsWith('..') || rel.includes(`${sep}..`)) continue;
    const parts = rel ? rel.split(sep).filter(Boolean) : [];
    if (parts.some((p) => p.startsWith('.') || SKIP_DIRS.has(p))) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best;
}

export function browseDirectorySync(rawDir, workspaceUris = [], registry = null) {
  const allowed = resolveAllowedRoots(workspaceUris, registry);
  if (allowed.length === 0) {
    return { error: 'No workspace or media folders available. Use System Dialog.', status: 403 };
  }
  let target;
  if (!rawDir || !String(rawDir).trim()) {
    target = allowed[0].path;
  } else {
    const resolved = uriToLocalPath(rawDir);
    if (!resolved || !safeNonSymlinkDir(resolved)) {
      return { error: `Directory not found: ${rawDir}`, status: 404 };
    }
    target = resolved;
  }

  const matchedRoot = matchAllowedRoot(target, allowed);
  if (!matchedRoot) {
    return {
      error: 'Access restricted to active workspace and media folders. Use System Dialog for external paths.',
      status: 403,
    };
  }

  const dirs = [];
  const videos = [];
  let dirents;
  try {
    dirents = readdirSync(target, { withFileTypes: true });
  } catch (err) {
    return { error: `Permission denied: ${err.message}`, status: 403 };
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  for (const d of dirents) {
    if (!d.name || d.name.startsWith('.') || SKIP_DIRS.has(d.name) || d.isSymbolicLink()) continue;
    const childPath = join(target, d.name);
    if (!matchAllowedRoot(childPath, allowed)) continue;
    if (d.isDirectory()) {
      const realChild = safeNonSymlinkDir(childPath);
      if (realChild) dirs.push({ name: d.name, path: realChild });
    } else if (d.isFile()) {
      const ext = extname(d.name).toLowerCase();
      if (!VIDEO_EXTS.has(ext)) continue;
      const st = safeRegularFileStat(childPath);
      if (st) {
        videos.push({ name: d.name, path: realpathSync(childPath), size_bytes: st.size });
      }
    }
  }

  let parentDir = null;
  const parentCand = dirname(target);
  if (target !== matchedRoot && parentCand !== target && matchAllowedRoot(parentCand, allowed)) {
    parentDir = parentCand;
  }

  return {
    current_dir: target,
    parent_dir: parentDir,
    shortcuts: allowed.map((a) => ({ key: a.label.toLowerCase(), label: a.label, path: a.path })),
    dirs,
    videos,
  };
}

export function discoverVideosFast(workspaceUris = [], registry = null, limit = 25) {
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
    if (checkSegments && hasForbiddenSegments(realDir, homeReal)) return;
    if (!seenRoots.has(realDir)) {
      seenRoots.add(realDir);
      candidates.push(realDir);
    }
  };

  for (const u of workspaceUris || []) {
    const p = uriToLocalPath(u);
    if (p) pushRoot(p, false);
  }
  if (registry) {
    for (const s of registry.listSessionsSync().sessions) {
      if (s.video_path) pushRoot(dirname(s.video_path), true);
    }
  }
  if (candidates.length === 0) {
    for (const sub of ['Desktop', 'Movies', 'Videos']) {
      pushRoot(join(homedir(), sub), true);
    }
  }

  const found = new Map();
  const deadline = Date.now() + 1000;
  let scanned = 0;
  const maxEntries = 4000;

  const walk = (rootDir, curDir, depth) => {
    if (Date.now() > deadline || scanned > maxEntries) return;
    let dirents;
    try {
      dirents = readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      scanned += 1;
      if (scanned > maxEntries || Date.now() > deadline) return;
      if (!d.name || d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = join(curDir, d.name);
      if (d.isDirectory()) {
        if (depth < 3 && !d.name.startsWith('_') && !SKIP_DIRS.has(d.name)) {
          walk(rootDir, full, depth + 1);
        }
      } else if (d.isFile() && VIDEO_EXTS.has(extname(d.name).toLowerCase())) {
        try {
          const realFile = realpathSync(full);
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
        } catch {}
      }
    }
  };

  for (const root of candidates) walk(root, root, 0);
  const videos = Array.from(found.values())
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  return { videos };
}

export async function pickNativeVideoFile(signal = undefined) {
  if (process.platform === 'darwin') {
    const script = [
      'tell application "Finder"',
      '  activate',
      '  set chosenFile to choose file of type {"public.movie", "mp4", "mov", "webm", "m4v", "mkv"} with prompt "选择本地视频文件 / Select a local video file"',
      '  return POSIX path of chosenFile',
      'end tell',
    ].join('\n');
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], {
        env: AUGMENTED_ENV,
        timeout: 90000,
        signal,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  if (IS_WIN) {
    const psScript =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$dlg = New-Object System.Windows.Forms.OpenFileDialog; " +
      "$dlg.Title = 'Select a local video file'; " +
      "$dlg.Filter = 'Video Files (*.mp4;*.mov;*.webm;*.m4v;*.mkv)|*.mp4;*.mov;*.webm;*.m4v;*.mkv|All Files (*.*)|*.*'; " +
      "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { " +
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dlg.FileName }";
    const psBin = whichBin('powershell') || whichBin('pwsh') || 'powershell';
    try {
      const { stdout } = await execFileAsync(psBin, ['-NoProfile', '-STA', '-Command', psScript], {
        env: AUGMENTED_ENV,
        timeout: 90000,
        signal,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--title=Select a local video file', '--file-filter=Videos | *.mp4 *.mov *.webm *.m4v *.mkv']],
    ['kdialog', ['--getopenfilename', homedir(), '*.mp4 *.mov *.webm *.m4v *.mkv | Video Files']],
  ]) {
    const resolvedBin = whichBin(bin);
    if (!resolvedBin) continue;
    try {
      const { stdout } = await execFileAsync(resolvedBin, args, { env: AUGMENTED_ENV, timeout: 90000, signal });
      if (stdout.trim()) return stdout.trim();
    } catch {}
  }
  return null;
}
