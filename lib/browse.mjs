/**
 * Confined directory browser, bounded (non-blocking) video discovery, and native OS file picker.
 */
import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  AUGMENTED_ENV,
  canonicalRealpathSync,
  IS_WIN,
  safeNonSymlinkDir,
  safeRegularFileStat,
  uriToLocalPath,
  whichBin,
} from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi']);
export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', 'Library', 'AppData', 'Application Data',
  'Applications', 'System', 'Windows', 'Program Files', 'Program Files (x86)', '$RECYCLE.BIN',
  'Trash', '.Trash', 'proc', 'sys', 'dev', 'etc', 'sbin', 'bin', 'usr', 'boot', 'root',
]);
const SKIP_DIRS_LOWER = new Set([...SKIP_DIRS].map((d) => d.toLowerCase()));

export function isSkippedDirName(name, caseInsensitive = IS_WIN) {
  if (!name) return true;
  if (name.startsWith('.')) return true;
  return caseInsensitive ? SKIP_DIRS_LOWER.has(name.toLowerCase()) : SKIP_DIRS.has(name);
}

function homeRealPath() {
  try {
    return canonicalRealpathSync(homedir());
  } catch {
    return resolve(homedir());
  }
}

function tmpRealPath() {
  try {
    return canonicalRealpathSync(tmpdir());
  } catch {
    return resolve(tmpdir());
  }
}

function hasForbiddenSegments(absPath, homeReal, { allowWinTmpPrefix = false } = {}) {
  let rel = absPath;
  if (allowWinTmpPrefix && IS_WIN) {
    const tmpReal = tmpRealPath();
    const absLow = absPath.toLowerCase();
    const tmpLow = tmpReal.toLowerCase();
    if (absLow.startsWith(`${tmpLow}${sep}`)) {
      rel = absPath.slice(tmpReal.length);
    }
  }
  if (rel === absPath && homeReal) {
    const matchesHome = IS_WIN
      ? absPath.toLowerCase() === homeReal.toLowerCase() || absPath.toLowerCase().startsWith(`${homeReal.toLowerCase()}${sep}`)
      : absPath === homeReal || absPath.startsWith(`${homeReal}${sep}`);
    if (matchesHome) {
      rel = absPath.slice(homeReal.length);
    }
  }
  const parts = rel.split(sep).filter(Boolean);
  return parts.some((p) => isSkippedDirName(p));
}

/**
 * Shared root builder: workspace roots, registry session parent dirs and
 * home media folders (all segment-checked). Never the filesystem root or the bare home dir.
 */
function collectRoots(workspaceUris, registry, { mediaDirs, mediaOnlyIfEmpty }) {
  const roots = [];
  const seen = new Set();
  const homeReal = homeRealPath();
  const add = (label, rawDir, checkSegments, opts = undefined) => {
    const realDir = safeNonSymlinkDir(rawDir);
    if (!realDir || seen.has(realDir)) return;
    if (realDir === parsePath(realDir).root || realDir === homeReal) return;
    if (checkSegments && hasForbiddenSegments(realDir, homeReal, opts)) return;
    seen.add(realDir);
    roots.push({ label, path: realDir });
  };
  for (const uri of workspaceUris || []) {
    const p = uriToLocalPath(uri);
    if (p) add(`Workspace (${basename(p)})`, p, true, { allowWinTmpPrefix: true });
  }
  if (registry) {
    for (const s of registry.listSessionsSync().sessions) {
      if (s.video_path) add(basename(dirname(s.video_path)), dirname(s.video_path), true);
    }
  }
  const extraRaw = String(process.env.VIDEO_ANNOTATOR_BROWSE_ROOTS || '').trim();
  if (extraRaw) {
    for (const rawEntry of extraRaw.split(delimiter)) {
      const p = uriToLocalPath(rawEntry.trim());
      if (p) add(basename(p) || p, p, true);
    }
  }
  if (!mediaOnlyIfEmpty || roots.length === 0) {
    for (const sub of mediaDirs) add(sub, join(homedir(), sub), true);
  }
  return roots;
}

export function resolveAllowedRoots(workspaceUris = [], registry = null) {
  return collectRoots(workspaceUris, registry, {
    mediaDirs: ['Desktop', 'Movies', 'Videos', 'Downloads'],
    mediaOnlyIfEmpty: false,
  });
}

function matchAllowedRoot(targetDirOrFile, allowed) {
  let realTarget;
  try {
    if (lstatSync(targetDirOrFile).isSymbolicLink()) return null;
    realTarget = canonicalRealpathSync(targetDirOrFile);
  } catch {
    return null;
  }
  let best = null;
  for (const { path: root } of allowed) {
    const rel = relative(root, realTarget);
    if (rel.startsWith('..') || rel.includes(`${sep}..`) || isAbsolute(rel)) continue;
    const parts = rel ? rel.split(sep).filter(Boolean) : [];
    if (parts.some((p) => isSkippedDirName(p))) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best;
}

function isBrowseableDir(realDir, allowed) {
  if (!realDir) return false;
  if (IS_WIN && (realDir.startsWith('\\\\') || realDir.startsWith('//'))) return false;
  if (!IS_WIN && realDir === sep) return false;
  // Strict allowlist: only permit directories confined within resolved workspace,
  // registered session parent folders, user media folders, mounted volumes, or
  // explicitly opted-in VIDEO_ANNOTATOR_BROWSE_ROOTS.
  return Boolean(matchAllowedRoot(realDir, allowed));
}

export function browseDirectorySync(rawDir, workspaceUris = [], registry = null) {
  const allowed = resolveAllowedRoots(workspaceUris, registry);
  const homeReal = homeRealPath();
  let target;
  if (!rawDir || !String(rawDir).trim()) {
    target = allowed.length > 0 ? allowed[0].path : homeReal;
  } else {
    const resolved = uriToLocalPath(rawDir);
    if (!resolved || !safeNonSymlinkDir(resolved)) {
      return { error: `Directory not found: ${rawDir}`, status: 404 };
    }
    target = resolved;
  }

  if (!isBrowseableDir(target, allowed)) {
    return {
      error: 'Directory is outside allowed workspace and media roots. Use System Dialog to pick files elsewhere.',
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
    if (!d.name || isSkippedDirName(d.name) || d.isSymbolicLink()) continue;
    const childPath = join(target, d.name);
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
  if (parentCand !== target && safeNonSymlinkDir(parentCand) && isBrowseableDir(parentCand, allowed)) {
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

const DISCOVER_DEADLINE_MS = 1000;
const DISCOVER_MAX_ENTRIES = 4000;
const PRIORITY_VIDEO_DIRS = new Set([
  'out', 'renders', 'render', 'output', 'media', 'videos',
  'test-results', 'playwright-report', 'recordings',
]);

/**
 * Bounded discovery walk shared by the sync and async variants.
 * Prioritizes common video/QA output folders (Remotion `out/`, Manim `media/videos/`,
 * Playwright `test-results/`, Blender `renders/`) and allows depth 4 inside them.
 */
function* discoverWalk(workspaceUris, registry, limit) {
  const roots = collectRoots(workspaceUris, registry, {
    mediaDirs: ['Desktop', 'Movies', 'Videos'],
    mediaOnlyIfEmpty: true,
  });
  const found = new Map();
  const deadline = Date.now() + DISCOVER_DEADLINE_MS;
  let scanned = 0;
  const expired = () => scanned > DISCOVER_MAX_ENTRIES || Date.now() > deadline;

  function* walk(rootDir, curDir, depth, inPriorityBranch = false) {
    if (expired()) return;
    let dirents;
    try {
      dirents = yield ['readdir', curDir];
    } catch {
      return;
    }
    if (dirents.length > 1) {
      dirents = [...dirents].sort((a, b) => {
        const aPrio = a.isDirectory() && PRIORITY_VIDEO_DIRS.has(a.name.toLowerCase()) ? 0 : 1;
        const bPrio = b.isDirectory() && PRIORITY_VIDEO_DIRS.has(b.name.toLowerCase()) ? 0 : 1;
        return aPrio - bPrio;
      });
    }
    for (const d of dirents) {
      scanned += 1;
      if (expired()) return;
      if (!d.name || d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = join(curDir, d.name);
      if (d.isDirectory()) {
        const nextPriority = inPriorityBranch || PRIORITY_VIDEO_DIRS.has(d.name.toLowerCase());
        const maxDepth = nextPriority ? 4 : 3;
        if (depth < maxDepth && !d.name.startsWith('_') && !isSkippedDirName(d.name)) {
          yield* walk(rootDir, full, depth + 1, nextPriority);
        }
      } else if (d.isFile() && VIDEO_EXTS.has(extname(d.name).toLowerCase())) {
        try {
          const realFile = yield ['realpath', full];
          const rel = relative(rootDir, realFile);
          if (!rel || rel.startsWith('..') || rel.includes(`${sep}..`)) continue;
          const st = yield ['lstat', realFile];
          if (st.isSymbolicLink() || !st.isFile() || st.size < 4096) continue;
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
  }

  for (const { path: root } of roots) {
    let realRoot = root;
    try {
      realRoot = yield ['realpath', root];
    } catch {}
    yield* walk(realRoot, realRoot, 0);
  }
  const videos = Array.from(found.values())
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  return { videos };
}

const SYNC_IO = {
  readdir: (p) => readdirSync(p, { withFileTypes: true }),
  realpath: (p) => canonicalRealpathSync(p),
  lstat: (p) => lstatSync(p),
};
const ASYNC_IO = {
  readdir: (p) => readdir(p, { withFileTypes: true }),
  realpath: (p) => realpath(p),
  lstat: (p) => lstat(p),
};

/** Synchronous discovery (kept for scripts/tests). Blocks up to ~1s on huge trees. */
export function discoverVideosFast(workspaceUris = [], registry = null, limit = 25) {
  const gen = discoverWalk(workspaceUris, registry, limit);
  let step = gen.next();
  while (!step.done) {
    const [op, arg] = step.value;
    try {
      step = gen.next(SYNC_IO[op](arg));
    } catch (err) {
      step = gen.throw(err);
    }
  }
  return step.value;
}

/** Same output and limits as `discoverVideosFast`, but never blocks the event loop on directory I/O. */
export async function discoverVideos(workspaceUris = [], registry = null, limit = 25) {
  const gen = discoverWalk(workspaceUris, registry, limit);
  let step = gen.next();
  while (!step.done) {
    const [op, arg] = step.value;
    try {
      step = gen.next(await ASYNC_IO[op](arg));
    } catch (err) {
      step = gen.throw(err);
    }
  }
  return step.value;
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

/** Convert AppleScript `choose color` 16-bit RGB output ("r, g, b" in 0..65535) to `#RRGGBB`. */
export function parseAppleRgb16ToHex(raw) {
  const parts = String(raw || '')
    .trim()
    .split(',')
    .map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 65535)) return null;
  const toByte = (v) =>
    Math.max(0, Math.min(255, Math.round((v / 65535) * 255)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${toByte(parts[0])}${toByte(parts[1])}${toByte(parts[2])}`;
}

/**
 * Fallback native OS screen color picker when browser `window.EyeDropper` is unavailable or blocked.
 * On macOS, opens Apple's Color Panel (which includes the system-wide magnifying eyedropper).
 */
export async function pickNativeScreenColor(signal = undefined) {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', 'choose color'], {
        env: AUGMENTED_ENV,
        timeout: 90000,
        signal,
      });
      const hex = parseAppleRgb16ToHex(stdout);
      return hex ? { ok: true, hex } : { ok: true, cancelled: true };
    } catch (err) {
      if (err?.name === 'AbortError' || String(err?.stderr || err?.message || '').includes('-128')) {
        return { ok: true, cancelled: true };
      }
      return { ok: false, unsupported: true };
    }
  }
  return { ok: false, unsupported: true };
}
