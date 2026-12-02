/**
 * Cross-platform filesystem, symlink confinement, PATH resolution, and atomic I/O helpers.
 * Zero external dependencies — runs on Node.js 20+ across macOS, Windows, and Linux.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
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

export function buildAugmentedEnv() {
  if (IS_WIN) return { ...process.env };
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/miniconda3/bin'];
  const current = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
  const parts = current.split(delimiter).filter(Boolean);
  for (const p of extra) {
    if (!parts.includes(p)) parts.unshift(p);
  }
  return { ...process.env, PATH: parts.join(delimiter) };
}

export const AUGMENTED_ENV = buildAugmentedEnv();

const BIN_CACHE = new Map();

export function whichBin(name) {
  if (BIN_CACHE.has(name)) return BIN_CACHE.get(name);
  const pathEnv = AUGMENTED_ENV.PATH || process.env.PATH || '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const exts = IS_WIN
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const cand = join(d, IS_WIN && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
      try {
        const st = statSync(cand);
        if (st.isFile()) {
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
    return realpathSync(abs);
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
    return realpathSync(dirPath);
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

export function atomicWriteText(targetPath, content) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp_${process.pid}_${randomBytes(6).toString('hex')}`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    const buf = Buffer.from(content, 'utf-8');
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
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

export function atomicWriteJson(targetPath, obj) {
  atomicWriteText(targetPath, `${JSON.stringify(obj, null, 2)}\n`);
}

const INPROC_QUEUES = new Map();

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
  INPROC_QUEUES.set(absLock, prev.then(() => current));

  await prev;
  try {
    mkdirSync(dirname(absLock), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let lockFd = -1;
    while (true) {
      try {
        lockFd = openSync(absLock, 'wx', 0o600);
        const stamp = Buffer.from(`${process.pid}:${Date.now()}\n`, 'utf-8');
        writeSync(lockFd, stamp, 0, stamp.length, 0);
        break;
      } catch (err) {
        if (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM') {
          if (err.code !== 'EEXIST') {
            // Read-only parent directory fallback
            return await fn();
          }
        }
        if (err.code !== 'EEXIST') throw err;
        // Evict stale lock older than 15s or belonging to a dead PID
        try {
          const st = statSync(absLock);
          if (Date.now() - st.mtimeMs > 15000) {
            unlinkSync(absLock);
            continue;
          }
          const raw = readFileSync(absLock, 'utf-8').trim();
          const pid = parseInt(raw.split(':')[0], 10);
          if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
            try {
              process.kill(pid, 0);
            } catch (killErr) {
              if (killErr.code === 'ESRCH') {
                unlinkSync(absLock);
                continue;
              }
            }
          }
        } catch {}
        if (Date.now() > deadline) {
          try { unlinkSync(absLock); } catch {}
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
    if (INPROC_QUEUES.get(absLock) === current) {
      INPROC_QUEUES.delete(absLock);
    }
  }
}
