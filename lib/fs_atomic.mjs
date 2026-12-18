/**
 * Cross-platform filesystem, symlink confinement, PATH resolution, and atomic I/O helpers.
 * Zero external dependencies — runs on Node.js 20+ across macOS, Windows, and Linux.
 */
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IS_WIN = process.platform === 'win32';

function defaultStandaloneDataDir() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'video-annotator');
  }
  if (process.platform === 'win32') {
    const base = (process.env.LOCALAPPDATA || '').trim() || join(homedir(), 'AppData', 'Local');
    return join(resolve(base), 'video-annotator');
  }
  const xdg = (process.env.XDG_DATA_HOME || '').trim();
  return join(xdg ? resolve(expandTilde(xdg)) : join(homedir(), '.local', 'share'), 'video-annotator');
}

export function resolveBaseDataDir() {
  for (const key of ['VIDEO_ANNOTATOR_DATA_DIR', 'PLUGIN_DATA']) {
    const val = String(process.env[key] || '').trim();
    if (val) return resolve(expandTilde(val));
  }
  const appData = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appData) return join(resolve(expandTilde(appData)), 'plugin_data', 'video-annotator');

  const standaloneDir = defaultStandaloneDataDir();
  const legacyAgDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'video-annotator');
  if (existsSync(standaloneDir)) return standaloneDir;
  if (existsSync(legacyAgDir)) return legacyAgDir;

  const isStandalone = String(process.env.VIDEO_ANNOTATOR_MODE || '').trim().toLowerCase() === 'standalone';
  const hasAntigravityHome = existsSync(join(homedir(), '.gemini', 'antigravity'));
  if (isStandalone || !hasAntigravityHome) return standaloneDir;
  return legacyAgDir;
}

export function resolveManagedBinDir() {
  return join(resolveBaseDataDir(), 'bin');
}

export function buildAugmentedEnv() {
  const current = process.env.PATH || (IS_WIN ? '' : '/usr/bin:/bin:/usr/sbin:/sbin');
  const parts = current.split(delimiter).filter(Boolean);
  if (IS_WIN) {
    const winExtras = [
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links') : '',
      join(homedir(), 'scoop', 'shims'),
      'C:\\ProgramData\\chocolatey\\bin',
      'C:\\ffmpeg\\bin',
      process.env.ProgramFiles ? join(process.env.ProgramFiles, 'ffmpeg', 'bin') : '',
    ].filter(Boolean);
    for (const p of winExtras) {
      if (!parts.some((x) => x.toLowerCase() === p.toLowerCase())) parts.push(p);
    }
  } else {
    const posixExtras = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/miniconda3/bin', join(homedir(), '.local', 'bin')];
    for (const p of posixExtras) {
      if (!parts.includes(p)) parts.unshift(p);
    }
    for (const sysDir of ['/usr/bin', '/bin']) {
      if (!parts.includes(sysDir)) parts.push(sysDir);
    }
  }
  return { ...process.env, PATH: parts.join(delimiter) };
}

export const AUGMENTED_ENV = buildAugmentedEnv();

const BIN_CACHE = new Map();

export function clearBinCache() {
  BIN_CACHE.clear();
}

export function whichBin(name) {
  if (BIN_CACHE.has(name)) {
    const cached = BIN_CACHE.get(name);
    try {
      if (statSync(cached).isFile()) {
        if (!IS_WIN) accessSync(cached, fsConstants.X_OK);
        return cached;
      }
    } catch {}
    BIN_CACHE.delete(name);
  }
  const allowSystem = process.env.VIDEO_ANNOTATOR_IGNORE_SYSTEM_FFMPEG !== '1';
  const pathEnv = allowSystem ? (AUGMENTED_ENV.PATH || process.env.PATH || '') : '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  dirs.push(resolveManagedBinDir());
  const exts = IS_WIN
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const cand = join(d, IS_WIN && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
      try {
        const st = statSync(cand);
        if (st.isFile()) {
          if (!IS_WIN) accessSync(cand, fsConstants.X_OK);
          BIN_CACHE.set(name, cand);
          return cand;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function expandTilde(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return join(homedir(), s.slice(2));
  }
  return s;
}

export function canonicalRealpathSync(targetPath) {
  return realpathSync(targetPath);
}

export function uriToLocalPath(raw) {
  let s = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!s) return null;
  try {
    if (s.startsWith('file://')) {
      s = fileURLToPath(s);
    } else {
      s = expandTilde(s);
    }
    const abs = resolve(s);
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) return null;
    return canonicalRealpathSync(abs);
  } catch {
    return null;
  }
}

export function safeRegularFileStat(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return st;
  } catch {
    return null;
  }
}

export function safeNonSymlinkDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return null;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return canonicalRealpathSync(dirPath);
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function atomicReplaceSync(src, dst, retries = 10) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!IS_WIN || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY')) {
        throw err;
      }
      sleepSync(Math.min(50, 4 * 2 ** i));
    }
  }
  throw lastErr;
}

export function atomicWriteBuffer(targetPath, data, { mode = 0o600 } = {}) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp_${process.pid}_${randomBytes(6).toString('hex')}`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'w', mode);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    if (!IS_WIN && mode !== 0o600) {
      try { chmodSync(tmpPath, mode); } catch {}
    }
    atomicReplaceSync(tmpPath, targetPath);
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch {}
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
  }
}

export function atomicWriteText(targetPath, content) {
  atomicWriteBuffer(targetPath, Buffer.from(content, 'utf-8'));
}

export function atomicWriteJson(targetPath, obj) {
  atomicWriteText(targetPath, `${JSON.stringify(obj, null, 2)}\n`);
}

const INPROC_QUEUES = new Map();

export function getInprocLockQueueSize() {
  return INPROC_QUEUES.size;
}

/**
 * Serialize mutations both across async callers in-process AND across OS processes
 * (e.g. Sidecar + MCP server + PreInvocation hook) using an atomic O_EXCL lockfile
 * with automatic stale-lock eviction.
 */
export async function withFileLock(lockPath, fn, timeoutMs = 8000) {
  const absLock = resolve(lockPath);
  const prev = INPROC_QUEUES.get(absLock) || Promise.resolve();
  let releaseInproc;
  const current = new Promise((r) => {
    releaseInproc = r;
  });
  const tail = prev.then(() => current);
  INPROC_QUEUES.set(absLock, tail);

  await prev;
  try {
    mkdirSync(dirname(absLock), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const staleMs = Math.min(6000, Math.max(2000, Math.floor(timeoutMs * 0.75)));
    let lockFd = -1;
    while (true) {
      try {
        lockFd = openSync(absLock, 'wx', 0o600);
        try {
          const stamp = Buffer.from(`${process.pid}:${Date.now()}\n`, 'utf-8');
          writeSync(lockFd, stamp, 0, stamp.length, 0);
        } catch (writeErr) {
          try { closeSync(lockFd); } catch {}
          lockFd = -1;
          try { unlinkSync(absLock); } catch {}
          throw writeErr;
        }
        break;
      } catch (err) {
        if (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM') {
          // Read-only parent directory fallback
          return await fn();
        }
        if (err.code !== 'EEXIST') throw err;
        // Evict stale lock belonging to a dead PID immediately; NEVER steal a lock held by a live PID
        // (e.g. during a 30-90s FFmpeg download or plugin update). Only fall back to mtime eviction
        // when the lockfile is corrupt/unreadable or has no live external owner.
        try {
          const st = statSync(absLock);
          const raw = readFileSync(absLock, 'utf-8').trim();
          const pid = parseInt(raw.split(':')[0], 10);
          let ownerAlive = false;
          if (Number.isFinite(pid) && pid > 0) {
            if (pid === process.pid) {
              ownerAlive = Date.now() - st.mtimeMs <= staleMs;
            } else {
              try {
                process.kill(pid, 0);
                ownerAlive = true;
              } catch (killErr) {
                if (killErr.code === 'EPERM') {
                  ownerAlive = true;
                } else if (killErr.code === 'ESRCH') {
                  unlinkSync(absLock);
                  continue;
                }
              }
            }
          }
          if (!ownerAlive && Date.now() - st.mtimeMs > staleMs) {
            unlinkSync(absLock);
            continue;
          }
        } catch {}
        if (Date.now() > deadline) {
          throw new Error(`Timed out acquiring lock: ${absLock}`);
        }
        await new Promise((r) => setTimeout(r, 12));
      }
    }
    try {
      return await fn();
    } finally {
      if (lockFd !== -1) {
        try { closeSync(lockFd); } catch {}
      }
      try { unlinkSync(absLock); } catch {}
    }
  } finally {
    releaseInproc();
    if (INPROC_QUEUES.get(absLock) === tail) {
      INPROC_QUEUES.delete(absLock);
    }
  }
}
