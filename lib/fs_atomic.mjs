/**
 * Cross-platform filesystem, symlink confinement, PATH resolution, and atomic I/O helpers.
 * Zero external dependencies — runs on Node.js 20+ across macOS, Windows, and Linux.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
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
const SHIM_ONLY = new Map();

// libuv refuses to spawn a .bat/.cmd file without a shell (EINVAL since the CVE-2024-27980 fix),
// and every caller of whichBin() runs its result through execFile/spawn with shell:false. A
// Windows shim (scoop's ffmpeg.cmd, a hand-written .bat wrapper) must therefore never be returned
// as "found": the scan keeps looking for a real executable further down PATH instead.
const WIN_SPAWNABLE_EXTS = new Set(['.exe', '.com']);

/**
 * Resolve `name` to an executable file on PATH.
 * Inputs are explicit so the Windows rules — extension filtering and quoted PATH entries — can be
 * exercised on any platform. Returns `{ path, shim }`: `path` is the executable (null when none
 * exists) and `shim` the first .cmd/.bat file that had to be skipped (Windows only, else null).
 */
export function resolveBin(name, { pathEnv, pathext, win = IS_WIN } = {}) {
  const pathString = String(pathEnv ?? AUGMENTED_ENV.PATH ?? process.env.PATH ?? '');
  const dirs = pathString.split(win ? ';' : delimiter);
  const pathextList = win
    ? String(pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const exts = win ? pathextList.filter((e) => WIN_SPAWNABLE_EXTS.has(e.toLowerCase())) : [''];
  const shimExts = win ? pathextList.filter((e) => !WIN_SPAWNABLE_EXTS.has(e.toLowerCase())) : [];
  const isFile = (cand) => {
    try {
      return statSync(cand).isFile();
    } catch {
      return false;
    }
  };
  let shim = null;
  for (const rawDir of dirs) {
    // A legacy quoted PATH entry ("C:\Program Files\ffmpeg\bin") is one directory whose name ends
    // in a quote character, which statSync would never find.
    const d = win ? rawDir.replace(/^"+|"+$/g, '').trim() : rawDir;
    if (!d) continue;
    for (const ext of exts) {
      const cand = join(d, win && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
      if (isFile(cand)) return { path: cand, shim: null };
    }
    if (!shim) {
      for (const ext of shimExts) {
        const cand = join(d, !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
        if (isFile(cand)) {
          shim = cand;
          break;
        }
      }
    }
  }
  return { path: null, shim };
}

export function whichBin(name) {
  if (BIN_CACHE.has(name)) return BIN_CACHE.get(name);
  const { path: bin, shim } = resolveBin(name);
  if (bin) {
    BIN_CACHE.set(name, bin);
    SHIM_ONLY.delete(name);
  } else if (shim) {
    SHIM_ONLY.set(name, shim); // not cached as a miss: a later call may find a real executable
  }
  return bin;
}

/**
 * What to add to a "not found in PATH" message when the binary is in fact installed as a Windows
 * shim that Node cannot execute without a shell. '' when there is nothing to explain.
 */
export function binaryShimHint(name) {
  const shim = SHIM_ONLY.get(name);
  return shim
    ? ` (${shim} is a .cmd/.bat shim, which cannot be run without a shell: put the directory of the real ${name}.exe on PATH, or install the native build.)`
    : '';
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

/**
 * Remove a private file that a child process may still have open — the output of an ffmpeg that
 * was just killed. POSIX unlinks an open file at once; Windows refuses (ERROR_SHARING_VIOLATION,
 * surfaced as EPERM) until the dying process has let go of its handle, which takes a few
 * milliseconds after the kill, so a single unlink there leaks a file that can be gigabytes.
 * Retries briefly on Windows, never throws, never blocks the event loop, and reports whether the
 * file is gone.
 */
export async function unlinkWhenReleased(target, { attempts = 8, baseMs = 4 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      unlinkSync(target);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      if (!IS_WIN || (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'EBUSY')) return false;
    }
    await new Promise((r) => setTimeout(r, Math.min(500, baseMs * 2 ** i)));
  }
  return false;
}

/**
 * Atomically replace `targetPath` with `content`.
 *
 * The temp file is created 0600 so partially written text is never group/world
 * readable, then widened to the final mode right before the rename:
 *   - explicit `mode` when the caller asks for one (app-data state keeps 0600),
 *   - otherwise the existing target's permission bits (so a 0644 sidecar or an
 *     exported .srt handed to another user is not silently downgraded),
 *   - otherwise the process umask default (what plain writeFileSync would give).
 * fchmod (not openSync's mode argument) is used because openSync is umask-masked.
 */
export function atomicWriteText(targetPath, content, { mode = null } = {}) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  let finalMode = mode;
  if (finalMode === null) {
    try {
      finalMode = statSync(targetPath).mode & 0o777;
    } catch {
      finalMode = 0o666 & ~process.umask();
    }
  }
  const tmpPath = join(dir, `.tmp_${process.pid}_${randomBytes(6).toString('hex')}`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    const buf = Buffer.from(content, 'utf-8');
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    if (finalMode !== 0o600) {
      try { fchmodSync(fd, finalMode); } catch {}
    }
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

export function atomicWriteJson(targetPath, obj, options = undefined) {
  atomicWriteText(targetPath, `${JSON.stringify(obj, null, 2)}\n`, options);
}

const INPROC_QUEUES = new Map();

// A lock whose owner PID is provably alive is never evicted on age alone. The hard
// cap exists only so a recycled PID can never wedge a lock file forever.
const LIVE_OWNER_HARD_CAP_MS = 300000;
// The eviction mutex is held for a few syscalls; anything older is a crashed evicter.
const EVICT_MUTEX_STALE_MS = 2000;

function readLockStamp(absLock) {
  try {
    return readFileSync(absLock, 'utf-8').trim();
  } catch {
    return null;
  }
}

/** true = alive, false = dead (ESRCH), null = unknown (own PID recycled / unparseable). */
function ownerLiveness(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  if (pid === process.pid) return null; // an orphan from a previous incarnation of this PID
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM (Windows / foreign uid) means the process exists; only ESRCH means dead.
    return err.code === 'ESRCH' ? false : true;
  }
}

function parseStampPid(raw) {
  const m = /^(\d+):/.exec(raw || '');
  return m ? parseInt(m[1], 10) : NaN;
}

/**
 * Age in ms of a lock/mutex file, measured against the `pid:ms` stamp its holder wrote rather than
 * against mtime. mtime is stamped by whatever file server the video — and with it the lock — lives
 * on: a NAS/SMB share whose clock runs minutes behind this machine makes a lock taken a moment ago
 * look hours old, which would evict a provably live holder and let two writers race the sidecar.
 * Every process that contends for one lock runs on this machine (the PID liveness check is local),
 * so the stamp's clock is ours. Falls back to mtime when the stamp carries no usable time, and
 * never reports a negative age as "old".
 */
function stampAgeMs(raw, mtimeMs) {
  const m = /^\d+:(\d+)/.exec(raw || '');
  const fromStamp = m ? Date.now() - Number(m[1]) : null;
  return fromStamp !== null && fromStamp >= 0 ? fromStamp : Date.now() - mtimeMs;
}

/**
 * Decide whether the lock file currently at `absLock` may be removed.
 * Liveness is checked BEFORE age, so a live holder is never evicted merely for
 * being slow (stalled fsync, laptop sleep, large document).
 */
function isLockEvictable(absLock, staleMs) {
  let st;
  try {
    st = statSync(absLock);
  } catch {
    return false; // already gone; the caller simply retries
  }
  const raw = readLockStamp(absLock);
  if (!raw) return Date.now() - st.mtimeMs > staleMs; // holder may be between create and stamp: wait out the grace
  const liveness = ownerLiveness(parseStampPid(raw));
  if (liveness === false) return true; // owner process is gone
  const age = stampAgeMs(raw, st.mtimeMs);
  if (liveness === true) return age > LIVE_OWNER_HARD_CAP_MS;
  return age > staleMs; // unparseable stamp or recycled own PID: fall back to the age rule
}

function acquireEvictMutex(evictLock) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(evictLock, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } catch {}
      try { closeSync(fd); } catch {}
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return false;
      if (attempt === 1) return false;
      try {
        const st = statSync(evictLock);
        if (stampAgeMs(readLockStamp(evictLock), st.mtimeMs) <= EVICT_MUTEX_STALE_MS) return false; // someone else is evicting
        unlinkSync(evictLock); // reclaim an abandoned mutex, then try once more
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * Evict the lock at `absLock` under a dedicated O_EXCL mutex so that only one
 * process at a time can decide-and-remove, and so the decision is re-taken
 * against whatever file is at that path at removal time (a plain unlink/rename
 * race lets the loser delete the winner's freshly created lock).
 */
function evictLockIfStale(absLock, staleMs) {
  const evictLock = `${absLock}.evict`;
  if (!acquireEvictMutex(evictLock)) return false;
  try {
    if (!isLockEvictable(absLock, staleMs)) return false;
    unlinkSync(absLock);
    return true;
  } catch {
    return false;
  } finally {
    try { unlinkSync(evictLock); } catch {}
  }
}

/**
 * Serialize mutations both across async callers in-process AND across OS processes
 * (e.g. Sidecar + MCP server + PreInvocation hook) using an atomic O_EXCL lockfile
 * with owner-aware stale-lock eviction.
 *
 * Mutual exclusion rules:
 *   - a lock is only evicted when its owner PID is provably dead (ESRCH), or when the
 *     stamp cannot be read/parsed and the mtime grace has expired; a live owner is
 *     never evicted on age alone, so waiters fail loudly ("Timed out acquiring lock")
 *     instead of silently overlapping and losing each other's writes;
 *   - eviction is serialized behind its own O_EXCL mutex and re-verified at removal;
 *   - release only unlinks the lock file when it still holds this call's unique token,
 *     so an evicted holder can never delete its successor's lock.
 */
export async function withFileLock(lockPath, fn, timeoutMs = 8000) {
  const absLock = resolve(lockPath);
  const prev = INPROC_QUEUES.get(absLock) || Promise.resolve();
  let releaseInproc;
  const current = new Promise((r) => {
    releaseInproc = r;
  });
  // The map holds the chained promise itself, and the finally below compares against that same
  // object: comparing against `current` could never match (prev.then(...) is a different promise),
  // so the eviction never ran and the map kept one entry per lock path for the life of the process.
  const chained = prev.then(() => current);
  INPROC_QUEUES.set(absLock, chained);

  await prev;
  try {
    mkdirSync(dirname(absLock), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const staleMs = Math.min(6000, Math.max(2000, Math.floor(timeoutMs * 0.75)));
    let lockFd = -1;
    let myStamp = '';
    while (true) {
      try {
        lockFd = openSync(absLock, 'wx', 0o600);
        const token = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}\n`;
        const stamp = Buffer.from(token, 'utf-8');
        try {
          const written = writeSync(lockFd, stamp, 0, stamp.length, 0);
          if (written !== stamp.length) {
            const shortErr = new Error(`Short write while stamping lock file: ${absLock}`);
            shortErr.code = 'EIO';
            throw shortErr;
          }
        } catch (stampErr) {
          // We created the file but could not stamp it (ENOSPC/EDQUOT/EIO/EFBIG/short write):
          // close the descriptor and remove OUR file, otherwise an empty lock with a fresh
          // mtime stalls every later attempt for staleMs and leaks one fd per attempt.
          try { closeSync(lockFd); } catch {}
          lockFd = -1;
          try { unlinkSync(absLock); } catch {}
          throw stampErr;
        }
        myStamp = token.trim();
        break;
      } catch (err) {
        if (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM') {
          // Read-only parent directory fallback
          return await fn();
        }
        if (err.code !== 'EEXIST') throw err;
        // Evict only a lock whose owner is dead (or an unreadable stamp past the grace).
        try {
          if (isLockEvictable(absLock, staleMs)) evictLockIfStale(absLock, staleMs);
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
      // Ownership-checked release: only remove the lock if it is still the one we created.
      try {
        if (readLockStamp(absLock) === myStamp) unlinkSync(absLock);
      } catch {}
    }
  } finally {
    releaseInproc();
    if (INPROC_QUEUES.get(absLock) === chained) {
      INPROC_QUEUES.delete(absLock);
    }
  }
}
