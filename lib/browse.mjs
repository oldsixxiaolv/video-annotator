/**
 * Confined directory browser, bounded (non-blocking) video discovery, and native OS file picker.
 */
import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { AUGMENTED_ENV, IS_WIN, safeNonSymlinkDir, uriToLocalPath, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);
export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', 'Library', 'AppData', 'Application Data',
  'Applications', 'System', 'Windows', 'Program Files', 'Program Files (x86)', '$RECYCLE.BIN',
  'Trash', '.Trash', 'proc', 'sys', 'dev',
]);

// macOS (APFS/HFS+) and Windows (NTFS) resolve paths case-insensitively, so a re-cased
// segment ("~/library", "C:\\windows") reaches the very directory the blocklist hides while
// the string test would see a different name. Compare lower-cased there. Case-sensitive
// filesystems keep exact matching, so a real folder named "library" stays browsable.
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const SKIP_DIRS_LOWER = new Set([...SKIP_DIRS].map((s) => s.toLowerCase()));

// A folder browser that lists an unbounded directory blocks the sidecar (and every other request
// it serves) for seconds and answers with a multi-megabyte payload the UI has already timed out on.
// Same idea as DISCOVER_MAX_ENTRIES: stat at most this many listable entries — per kind, so a
// folder full of sub-directories can never push every video out of the listing — and say so.
const BROWSE_MAX_ENTRIES = 2000;

/** Hidden dot-entries and OS system directories are never browsable, walked or listed. */
function isForbiddenSegment(name) {
  if (!name || name.startsWith('.')) return true;
  return CASE_INSENSITIVE_FS ? SKIP_DIRS_LOWER.has(name.toLowerCase()) : SKIP_DIRS.has(name);
}

function homeRealPath() {
  try {
    return realpathSync(homedir());
  } catch {
    return resolve(homedir());
  }
}

function hasForbiddenSegments(absPath, homeReal) {
  let rel = absPath;
  if (homeReal && (absPath === homeReal || absPath.startsWith(`${homeReal}${sep}`))) {
    rel = absPath.slice(homeReal.length);
  }
  const parts = rel.split(sep).filter(Boolean);
  return parts.some(isForbiddenSegment);
}

/**
 * Shared root builder: workspace roots (unchecked), registry session parent dirs and
 * home media folders (segment-checked). Never the filesystem root or the bare home dir.
 */
function collectRoots(workspaceUris, registry, { mediaDirs, mediaOnlyIfEmpty }) {
  const roots = [];
  const seen = new Set();
  const homeReal = homeRealPath();
  const add = (label, rawDir, checkSegments) => {
    const realDir = safeNonSymlinkDir(rawDir);
    if (!realDir || seen.has(realDir)) return;
    if (realDir === parsePath(realDir).root || realDir === homeReal) return;
    if (checkSegments && hasForbiddenSegments(realDir, homeReal)) return;
    seen.add(realDir);
    roots.push({ label, path: realDir });
  };
  for (const uri of workspaceUris || []) {
    const p = uriToLocalPath(uri);
    if (p) add(`Workspace (${basename(p)})`, p, false);
  }
  if (registry) {
    for (const s of registry.listSessionsSync().sessions) {
      if (s.video_path) add(basename(dirname(s.video_path)), dirname(s.video_path), true);
    }
  }
  if (!mediaOnlyIfEmpty || roots.length === 0) {
    for (const sub of mediaDirs) add(sub, join(homedir(), sub), true);
  }
  return roots;
}

export function resolveAllowedRoots(workspaceUris = [], registry = null) {
  const roots = collectRoots(workspaceUris, registry, {
    mediaDirs: ['Desktop', 'Movies', 'Videos', 'Downloads'],
    mediaOnlyIfEmpty: false,
  });
  if (process.platform === 'darwin') {
    const seen = new Set(roots.map((r) => r.path));
    try {
      for (const d of readdirSync('/Volumes', { withFileTypes: true })) {
        if (!d.name || d.name.startsWith('.') || d.isSymbolicLink() || !d.isDirectory()) continue;
        const volPath = safeNonSymlinkDir(join('/Volumes', d.name));
        if (volPath && !seen.has(volPath)) {
          seen.add(volPath);
          roots.push({ label: `💾 ${d.name}`, path: volPath });
        }
      }
    } catch {}
  }
  return roots;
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
    if (parts.some(isForbiddenSegment)) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best;
}

// Outside $HOME the name-based list cannot express the OS's own roots: /usr, /bin, /etc … exist only
// as the first segment of an absolute path (and the filesystem root has no segment at all), so the
// blocklist never sees them and the browser could walk into /usr, /private/etc or another account's
// home directory although both the comment above and the 403 message promise that OS system
// directories are not browsable. These names are deliberately NOT added to SKIP_DIRS: that list also
// filters what a listing shows and what discovery walks, and a folder called `bin` or `opt` on an
// external drive must still appear there.
const SYSTEM_ROOT_SEGMENTS = new Set(['usr', 'bin', 'sbin', 'etc', 'opt', 'cores', 'Users', 'home', 'root']);
const SYSTEM_ROOT_SEGMENTS_LOWER = new Set([...SYSTEM_ROOT_SEGMENTS].map((s) => s.toLowerCase()));
// macOS resolves /etc to /private/etc, whose first segment is `private` — the directory that also
// holds the per-user temp folders — so that one path is matched by prefix instead.
const SYSTEM_ROOT_PREFIXES = process.platform === 'darwin' ? ['/private/etc'] : [];

function isOutsideHome(absPath, homeReal) {
  return !(homeReal && (absPath === homeReal || absPath.startsWith(`${homeReal}${sep}`)));
}

/** True when `realDir` is the OS's own system root or below it, and not inside the user's home. */
function isSystemRootDir(realDir, homeReal) {
  if (!isOutsideHome(realDir, homeReal)) return false;
  const { root } = parsePath(realDir);
  if (realDir === root) {
    // An external drive's own root is the only way into it, so on Windows only the system drive's
    // root is refused; on POSIX the single root is the OS's own.
    if (!IS_WIN) return true;
    const sysDrive = String(process.env.SystemDrive || 'C:').toUpperCase();
    return root.toUpperCase() === `${sysDrive}${sep}`;
  }
  const first = relative(root, realDir).split(sep)[0];
  const names = CASE_INSENSITIVE_FS ? SYSTEM_ROOT_SEGMENTS_LOWER : SYSTEM_ROOT_SEGMENTS;
  if (names.has(CASE_INSENSITIVE_FS ? first.toLowerCase() : first)) return true;
  return SYSTEM_ROOT_PREFIXES.some((prefix) => realDir === prefix || realDir.startsWith(`${prefix}${sep}`));
}

function isBrowseableDir(realDir, allowed, homeReal) {
  if (!realDir) return false;
  // Always permit the active workspace and the children it may list (hidden dot-entries and the
  // SKIP_DIRS names are filtered out of the listing itself, so they are refused here too).
  if (matchAllowedRoot(realDir, allowed)) return true;
  // Permit any other local directory (e.g. external SSDs, other drives/folders)
  // except hidden dot-directories (e.g. .ssh/.aws) and OS system directories.
  if (isSystemRootDir(realDir, homeReal)) return false;
  return !hasForbiddenSegments(realDir, homeReal);
}

/** Shared target resolution for both browse drivers: shortcut roots + the directory to list. */
function resolveBrowseTarget(rawDir, workspaceUris, registry) {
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

  if (!isBrowseableDir(target, allowed, homeReal)) {
    return {
      error: 'Hidden or system directories cannot be browsed here. Use System Dialog if needed.',
      status: 403,
    };
  }
  return { target, allowed, homeReal };
}

/**
 * One directory listing as a generator of `[op, path]` I/O requests (readdir / lstat / realpath),
 * answered by a sync or async driver — same pattern as `discoverWalk`, so the folder browser
 * never has to block the sidecar's event loop.
 *
 * Two bounds keep a huge directory (a frame export, a photo dataset) from stalling every other
 * request or blowing up the response:
 * - only entries that can appear in the listing (sub-directories, video files) are sorted, and the
 *   sort uses a precomputed lower-cased key instead of `localeCompare(..., {sensitivity:'base'})`,
 *   which ran the full ICU collation on every comparison;
 * - at most BROWSE_MAX_ENTRIES entries of each kind are stat'ed; `truncated` then tells the caller
 *   the listing is incomplete instead of silently hiding the rest.
 */
function* browseWalk(target) {
  const dirents = yield ['readdir', target];
  const candidates = [];
  for (const d of dirents) {
    if (isForbiddenSegment(d.name) || d.isSymbolicLink()) continue;
    if (d.isDirectory()) {
      candidates.push({ d, key: d.name.toLowerCase() });
    } else if (d.isFile() && VIDEO_EXTS.has(extname(d.name).toLowerCase())) {
      candidates.push({ d, key: d.name.toLowerCase() });
    }
  }
  candidates.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const dirs = [];
  const videos = [];
  let dirBudget = BROWSE_MAX_ENTRIES;
  let videoBudget = BROWSE_MAX_ENTRIES;
  let truncated = false;
  for (const { d } of candidates) {
    const isDir = d.isDirectory();
    if (isDir) {
      if (dirBudget <= 0) { truncated = true; continue; }
      dirBudget -= 1;
    } else {
      if (videoBudget <= 0) { truncated = true; continue; }
      videoBudget -= 1;
    }
    const childPath = join(target, d.name);
    // The child can vanish between readdir/lstat and here (Finder delete, export rename); one
    // gone entry must never fail the listing of the whole directory.
    let st;
    try {
      st = yield ['lstat', childPath];
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (isDir) {
      if (!st.isDirectory()) continue;
      let realChild;
      try {
        realChild = yield ['realpath', childPath];
      } catch {
        continue;
      }
      dirs.push({ name: d.name, path: realChild });
    } else {
      if (!st.isFile()) continue;
      let realChild;
      try {
        realChild = yield ['realpath', childPath];
      } catch {
        continue;
      }
      videos.push({ name: d.name, path: realChild, size_bytes: st.size });
    }
  }
  return { dirs, videos, truncated, total_entries: dirents.length };
}

function finishBrowse({ target, allowed, homeReal }, listing) {
  let parentDir = null;
  const parentCand = dirname(target);
  if (parentCand !== target && safeNonSymlinkDir(parentCand) && isBrowseableDir(parentCand, allowed, homeReal)) {
    parentDir = parentCand;
  }

  return {
    current_dir: target,
    parent_dir: parentDir,
    shortcuts: allowed.map((a) => ({ key: a.label.toLowerCase(), label: a.label, path: a.path })),
    dirs: listing.dirs,
    videos: listing.videos,
    truncated: listing.truncated,
    total_entries: listing.total_entries,
  };
}

/** Synchronous listing (kept for scripts/tests). Blocks the loop for the duration of the walk. */
export function browseDirectorySync(rawDir, workspaceUris = [], registry = null) {
  const resolved = resolveBrowseTarget(rawDir, workspaceUris, registry);
  if (resolved.error) return resolved;
  let listing;
  try {
    listing = runSyncIo(browseWalk(resolved.target));
  } catch (err) {
    return { error: `Permission denied: ${err.message}`, status: 403 };
  }
  return finishBrowse(resolved, listing);
}

/** Same output and limits as `browseDirectorySync`, but never blocks the event loop on directory I/O. */
export async function browseDirectory(rawDir, workspaceUris = [], registry = null) {
  const resolved = resolveBrowseTarget(rawDir, workspaceUris, registry);
  if (resolved.error) return resolved;
  let listing;
  try {
    listing = await runAsyncIo(browseWalk(resolved.target));
  } catch (err) {
    return { error: `Permission denied: ${err.message}`, status: 403 };
  }
  return finishBrowse(resolved, listing);
}

const DISCOVER_DEADLINE_MS = 1000;
const DISCOVER_MAX_ENTRIES = 4000;

/**
 * Bounded depth-3 discovery walk shared by the sync and async variants.
 * Yields `[op, path]` I/O requests (readdir / realpath / lstat); the driver answers them sync or async.
 * `truncated` is true when the entry budget or the deadline cut the walk short, so the caller
 * can tell "no videos here" from "did not finish looking".
 */
function* discoverWalk(workspaceUris, registry, limit) {
  const roots = collectRoots(workspaceUris, registry, {
    mediaDirs: ['Desktop', 'Movies', 'Videos'],
    mediaOnlyIfEmpty: true,
  });
  const found = new Map();
  const deadline = Date.now() + DISCOVER_DEADLINE_MS;
  let scanned = 0;
  let truncated = false;
  // Only work that costs a syscall is charged: one per directory read and one per video
  // candidate (realpath + lstat). Everything else is already in memory from readdir, so
  // charging it let a folder of exported frames burn the whole budget and hide the clips
  // sitting next to them.
  const expired = () => {
    if (scanned > DISCOVER_MAX_ENTRIES || Date.now() > deadline) {
      truncated = true;
      return true;
    }
    return false;
  };

  function* walk(rootDir, curDir, depth) {
    if (expired()) return;
    scanned += 1;
    let dirents;
    try {
      dirents = yield ['readdir', curDir];
    } catch {
      return;
    }
    for (const d of dirents) {
      if (!d.name || d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = join(curDir, d.name);
      if (d.isDirectory()) {
        if (depth < 3 && !d.name.startsWith('_') && !isForbiddenSegment(d.name)) {
          yield* walk(rootDir, full, depth + 1);
        }
      } else if (d.isFile() && VIDEO_EXTS.has(extname(d.name).toLowerCase())) {
        if (expired()) return;
        scanned += 1;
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

  for (const { path: root } of roots) yield* walk(root, root, 0);
  const videos = Array.from(found.values())
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  return { videos, truncated };
}

const SYNC_IO = {
  readdir: (p) => readdirSync(p, { withFileTypes: true }),
  realpath: (p) => realpathSync(p),
  lstat: (p) => lstatSync(p),
};
const ASYNC_IO = {
  readdir: (p) => readdir(p, { withFileTypes: true }),
  realpath: (p) => realpath(p),
  lstat: (p) => lstat(p),
};

/** Drive a `[op, path]`-yielding walk with blocking fs calls. */
function runSyncIo(gen) {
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

/** Drive a `[op, path]`-yielding walk with `fs/promises`, so the event loop stays free. */
async function runAsyncIo(gen) {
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

/** Synchronous discovery (kept for scripts/tests). Blocks up to ~1s on huge trees. */
export function discoverVideosFast(workspaceUris = [], registry = null, limit = 25) {
  return runSyncIo(discoverWalk(workspaceUris, registry, limit));
}

/** Same output and limits as `discoverVideosFast`, but never blocks the event loop on directory I/O. */
export async function discoverVideos(workspaceUris = [], registry = null, limit = 25) {
  return runAsyncIo(discoverWalk(workspaceUris, registry, limit));
}

// A user-driven modal must not be killed on a short timer: browsing folders inside the
// native dialog can easily take longer than a minute.
const PICKER_TIMEOUT_MS = 600000;

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/, 1)[0].trim().slice(0, 200);
}

/**
 * Run one native picker binary and classify the outcome.
 *   { status: 'picked', path }   — the user chose a file
 *   { status: 'cancelled' }      — the user dismissed the dialog, or the caller aborted the request
 *   { status: 'failed', error }  — the picker could not be used (missing binary, denied
 *                                  automation permission, timeout, script error); never a cancel
 * `isCancelStderr(stderr)` decides whether a non-zero exit was a dismissal (macOS reports
 * "User canceled. (-128)") or a real error (a denied Automation prompt reports "-1743").
 */
async function runPicker(bin, args, signal, isCancelStderr) {
  try {
    const { stdout } = await execFileAsync(bin, args, { env: AUGMENTED_ENV, timeout: PICKER_TIMEOUT_MS, signal });
    const picked = String(stdout || '').trim();
    return picked ? { status: 'picked', path: picked } : { status: 'cancelled' };
  } catch (err) {
    // The caller aborted deliberately (button toggled, newer request arrived).
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return { status: 'cancelled' };
    if (err?.killed) return { status: 'failed', error: `${bin} 超时，弹窗已关闭` };
    if (typeof err?.code !== 'number') return { status: 'failed', error: `${bin} 不可用 (${err?.code || 'spawn failed'})` };
    const stderr = String(err?.stderr || '').trim();
    if (isCancelStderr(stderr)) return { status: 'cancelled' };
    return { status: 'failed', error: `${bin}: ${firstLine(stderr) || `exit ${err.code}`}` };
  }
}

// zenity and kdialog both exit 1 with no output when the user cancels — and on a real desktop they
// print GTK warnings on stderr all the time ("Failed to load module 'canberra-gtk-module'", dbus
// noise). Requiring an empty stderr to call that a cancel meant a cancel was classified as a
// failure, so a second (kdialog) dialog popped up or the warning itself was shown as the error.
// Only text that names a real failure keeps it a failure.
const LINUX_PICKER_FAILURE = /cannot open display|failed to open display|unable to init server|no protocol specified|unknown option|unrecognized option|usage:/i;

/**
 * Open the OS native file picker and resolve `{ status: 'picked', path }`,
 * `{ status: 'cancelled' }` or `{ status: 'failed', error }`. A picker that could not be
 * used (missing binary, denied Automation permission, timeout) is never reported as a cancel.
 */
export async function pickNativeVideoFile(signal = undefined) {
  if (process.platform === 'darwin') {
    const script = [
      'tell application "Finder"',
      '  activate',
      '  set chosenFile to choose file of type {"public.movie", "mp4", "mov", "webm", "m4v", "mkv"} with prompt "选择本地视频文件 / Select a local video file"',
      '  return POSIX path of chosenFile',
      'end tell',
    ].join('\n');
    // A dismissal exits 1 with "execution error: User canceled. (-128)" (locale-independent code).
    return runPicker('osascript', ['-e', script], signal, (stderr) => /\(-128\)|user cancel/i.test(stderr));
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
    // A dismissed dialog prints nothing and exits 0; any non-zero exit is a script failure.
    return runPicker(psBin, ['-NoProfile', '-STA', '-Command', psScript], signal, () => false);
  }

  let lastError = '';
  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--title=Select a local video file', '--file-filter=Videos | *.mp4 *.mov *.webm *.m4v *.mkv']],
    ['kdialog', ['--getopenfilename', homedir(), '*.mp4 *.mov *.webm *.m4v *.mkv | Video Files']],
  ]) {
    const resolvedBin = whichBin(bin);
    if (!resolvedBin) continue;
    // zenity/kdialog exit 1 with no output on cancel; a GTK/display failure writes to stderr.
    const outcome = await runPicker(resolvedBin, args, signal, (stderr) => !LINUX_PICKER_FAILURE.test(stderr));
    if (outcome.status !== 'failed') return outcome; // picked or cancelled: never open a second dialog
    lastError = outcome.error;
  }
  return { status: 'failed', error: lastError || '未找到系统文件弹窗（需要 zenity 或 kdialog）' };
}
