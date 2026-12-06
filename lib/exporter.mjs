/**
 * Export video annotations to Markdown, SRT, annotated keyframe PNGs (red boxes + directional arrows),
 * and burned-in H.264 MP4 — pure Node.js + FFmpeg, zero external dependencies.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  atomicReplaceSync,
  atomicWriteJson,
  atomicWriteText,
  AUGMENTED_ENV,
  binaryShimHint,
  expandTilde,
  safeRegularFileStat,
  unlinkWhenReleased,
  whichBin,
  withFileLock,
} from './fs_atomic.mjs';
import { normalizeVideoMetadata } from './probe.mjs';
import { resolveDataDir } from './registry.mjs';
import { formatSrtTime, formatTimecode } from './timecode.mjs';

export { formatSrtTime, formatTimecode };

const execFileAsync = promisify(execFile);

/**
 * execFile whose promise settles only once the child process is really gone (bounded by a short
 * grace, so a child that ignores the kill can never hold an export up).
 *
 * Node's abort path kills the child and rejects in the same tick, while the process is still
 * alive. On Windows that ffmpeg still holds its output file open, so removing the file in the
 * `finally` right away fails with ERROR_SHARING_VIOLATION and the private file stays in the
 * user's video folder. Waiting for 'close' first keeps every such cleanup correct on every OS.
 */
export async function execFileClosed(bin, args, opts) {
  let child;
  const done = new Promise((resolve, reject) => {
    child = execFile(bin, args, opts, (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
  });
  done.catch(() => {}); // the rejection is delivered below, once the child is gone
  let grace = null;
  await Promise.race([
    new Promise((r) => child.once('close', r)),
    new Promise((r) => { grace = setTimeout(r, 1500); }),
  ]);
  clearTimeout(grace); // a pending timer would keep a short-lived process (the hook) alive
  return done;
}
const FILTER_FLAG_CACHE = new Map();

function collapseSrtText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/** [start, end] display window shared by SRT cues and burned-in overlays (default 2.5 s, min 0.5 s). */
function annotationSpan(a, duration) {
  const start = Number(a.time) || 0;
  let end = a.end_time ? Number(a.end_time) : Math.min(duration || start + 2.5, start + 2.5);
  if (end <= start) end = start + 0.5;
  return [start, end];
}

/** Resolve the source video's real path, parent dir, and stem. */
function videoLocation(meta) {
  const videoPath = realpathSync(resolve(expandTilde(meta.path)));
  return { videoPath, parentDir: dirname(videoPath), stem: basename(videoPath, extname(videoPath)) };
}

/** Explicit output path (confined to parentDir unless allowExternalOutput) or the default path. */
function resolveOutputPath(requested, parentDir, allowExternalOutput, defaultPath, kind = 'file') {
  if (!requested) return defaultPath;
  return allowExternalOutput ? resolve(expandTilde(requested)) : confineToParent(requested, parentDir, kind);
}

export function confineToParent(targetPath, baseDir, kind = 'file') {
  const rawTarget = resolve(expandTilde(targetPath));
  try {
    if (lstatSync(rawTarget).isSymbolicLink()) {
      throw new Error(`Output path must not be a symbolic link: ${rawTarget}`);
    }
  } catch (err) {
    if (err.message.includes('symbolic link')) throw err;
  }
  const resolvedBase = realpathSync(resolve(expandTilde(baseDir)));
  let resolvedParent = dirname(rawTarget);
  if (existsSync(resolvedParent)) {
    if (lstatSync(resolvedParent).isSymbolicLink()) {
      throw new Error(`Output parent directory must not be a symbolic link: ${resolvedParent}`);
    }
    resolvedParent = realpathSync(resolvedParent);
  } else {
    // The parent does not exist yet, so it cannot be canonicalised directly — but the directories
    // above it can, and they are what mkdirSync(..., {recursive:true}) follows when creating it.
    // Resolve the nearest existing ancestor and re-append the missing tail, otherwise a symlinked
    // ancestor (e.g. <videoDir>/exports -> /elsewhere) would slip past the string-only check below
    // and the file would be written outside the video directory.
    const missingTail = [];
    let ancestor = resolvedParent;
    while (!existsSync(ancestor)) {
      const up = dirname(ancestor);
      if (up === ancestor) break;
      missingTail.unshift(basename(ancestor));
      ancestor = up;
    }
    resolvedParent = existsSync(ancestor) ? join(realpathSync(ancestor), ...missingTail) : resolvedParent;
  }
  const resolvedTarget = existsSync(rawTarget)
    ? realpathSync(rawTarget)
    : join(resolvedParent, basename(rawTarget));

  if (resolvedTarget === resolvedBase) {
    // The same helper confines a file (output_path) and a folder (extract_annotation_frames'
    // output_dir); "must be a file" told the caller of the second one that a directory was wrong.
    throw new Error(`Output ${kind} must be inside ${resolvedBase}, not that folder itself.`);
  }
  const rel = relative(resolvedBase, resolvedTarget);
  if (!isInsideBase(rel)) {
    throw new Error(`Output path must stay inside the video directory (${resolvedBase}): ${resolvedTarget}`);
  }
  return resolvedTarget;
}

/**
 * True when `rel` — the result of relative(base, target) — stays inside base.
 *
 * relative() yields an *absolute* path when the two paths have different roots (another drive,
 * a UNC share or a `\\?\` device prefix on Windows), which no '..' test catches, so an absolute
 * result is never confined. `pathSep` defaults to this platform's separator; pass the matching
 * one when checking a relative() computed with path.win32 / path.posix.
 */
export function isInsideBase(rel, pathSep = sep) {
  if (!rel) return false;
  if ((pathSep === win32.sep ? win32 : posix).isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${pathSep}`) && !rel.includes(`${pathSep}..${pathSep}`);
}

/** True when both paths name the same file on disk (case-insensitive volumes, hardlink aliases). */
function isSameFile(a, b) {
  if (a === b) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

// ── Ownership of output paths ─────────────────────────────────────────────────
// An output_path the caller named may only ever be refreshed when the file already sitting there is
// an earlier export to that same path: the user's own render, subtitle or README next to the video
// must never be replaced by annotation output behind their back (the rule burnMp4 already applies
// to the sibling .srt), while a re-export after the user added annotations must still refresh. The
// bytes cannot prove ownership — an exported .srt and a hand-made subtitle are the same format, an
// exported .mp4 is just a video — so it is remembered in the plugin data dir, where it also survives
// an MCP server restart.
const EXPORT_LEDGER_MAX = 256;

function exportLedgerPath() {
  return join(resolveDataDir(), 'exported_paths.json');
}

/** { realPath: { size, mtime_ms, at } } for every path this exporter has written; {} when unreadable. */
function readExportLedger() {
  try {
    const doc = JSON.parse(readFileSync(exportLedgerPath(), 'utf-8'));
    const paths = doc && typeof doc === 'object' && doc.paths;
    return paths && typeof paths === 'object' && !Array.isArray(paths) ? paths : {};
  } catch {
    // Unknown state: every existing file is then treated as foreign, so a lost or corrupt ledger can
    // only cost a re-export to an explicit path, never a file the user owns.
    return {};
  }
}

/** True when the regular file `st` at `target` is exactly what an earlier export left there. */
function isEarlierExport(target, st) {
  return ledgerMatches(ledgerEntryFor(target), st);
}

/** The ledger's record for `target`, or null when this exporter never wrote that path. */
function ledgerEntryFor(target) {
  const entry = readExportLedger()[target];
  return entry && typeof entry === 'object' ? entry : null;
}

/** True when `st` is still the very file the ledger recorded (same size, same mtime). */
function ledgerMatches(entry, st) {
  return !!entry && Number(entry.size) === st.size && Number(entry.mtime_ms) === st.mtimeMs;
}

/** Remember that this exporter has just written `target`. Best effort: never fails the export. */
async function recordExport(target) {
  try {
    const file = exportLedgerPath();
    await withFileLock(`${file}.lock`, async () => {
      const st = safeRegularFileStat(target);
      if (!st) return;
      const paths = readExportLedger();
      paths[target] = { size: st.size, mtime_ms: st.mtimeMs, at: Date.now() };
      const keys = Object.keys(paths);
      if (keys.length > EXPORT_LEDGER_MAX) {
        keys.sort((a, b) => Number(paths[a].at || 0) - Number(paths[b].at || 0));
        for (const key of keys.slice(0, keys.length - EXPORT_LEDGER_MAX)) delete paths[key];
      }
      atomicWriteJson(file, { version: 1, paths }, { mode: 0o600 });
    });
  } catch {}
}

/**
 * Refuse an explicitly requested output path that already holds a file this exporter did not write.
 * The default stem-derived paths are not checked: they keep refreshing their own previous output.
 * `rendered` (markdown / SRT) lets an identical re-export through even when the ledger is gone.
 */
function assertExplicitTargetAvailable(target, explicit, rendered = null) {
  if (!explicit) return;
  const st = safeRegularFileStat(target);
  if (!st) return;
  if (isEarlierExport(target, st)) return;
  if (rendered !== null && st.size <= Buffer.byteLength(rendered) * 2 + 1024) {
    let existing = null;
    try { existing = readFileSync(target, 'utf-8'); } catch {}
    if (existing !== null) {
      // A subtitle written by an earlier version of this exporter (no BOM, LF line ends) holds the
      // same cues as the BOM + CRLF form rendered now, so it is still this export's own output and
      // not a file the user made. Markdown has no such variant: it must match byte for byte.
      if (extname(target).toLowerCase() === '.srt' ? sameSrtText(existing, rendered) : existing === rendered) return;
    }
  }
  // A destination this process may not write is refused for that reason, the way the writer's own
  // open would refuse it (burnMp4 does the same up front): report the real cause.
  try {
    accessSync(target, constants.W_OK);
  } catch {
    throw new Error(`permission denied writing ${target}`);
  }
  throw new Error(
    `Refusing to overwrite existing file ${target}: it is not an earlier export to this path. ` +
      `Choose another output_path or remove that file first.`
  );
}

function formatRegionLabel(a) {
  const parts = [];
  if (a.box && typeof a.box === 'object') {
    parts.push(
      `x=${Number(a.box.x).toFixed(2)}, y=${Number(a.box.y).toFixed(2)}, w=${Number(a.box.w).toFixed(2)}, h=${Number(a.box.h).toFixed(2)}`
    );
  }
  if (a.arrow && typeof a.arrow === 'object') {
    parts.push(
      `Arrow(${Number(a.arrow.x1).toFixed(2)},${Number(a.arrow.y1).toFixed(2)} → ${Number(a.arrow.x2).toFixed(2)},${Number(a.arrow.y2).toFixed(2)})`
    );
  }
  return parts.length ? parts.join(' ; ') : '—';
}

export function renderMarkdown(rawMeta, annotations) {
  const meta = normalizeVideoMetadata(rawMeta);
  const fpsStr = Number.isInteger(meta.fps) ? String(meta.fps) : String(Number(meta.fps.toPrecision(6)));
  const lines = [
    `# Video Annotations — ${meta.name}`,
    '',
    `- **Resolution**: ${meta.width}×${meta.height} @ ${fpsStr} fps`,
    `- **Duration**: ${formatTimecode(meta.duration)} (${meta.total_frames} frames)`,
    `- **Total Annotations**: ${annotations.length}`,
    '',
    '| # | Timecode | Frame | Status | Box / Arrow | Comment |',
    '|---:|---|---:|---|---|---|',
  ];
  annotations.forEach((a, i) => {
    let tc = formatTimecode(a.time);
    if (a.end_time) tc = `${tc} → ${formatTimecode(a.end_time)}`;
    let fr = String(a.frame);
    if (a.end_frame) fr = `${fr}–${a.end_frame}`;
    const regionStr = formatRegionLabel(a);
    let text = String(a.text || '').replace(/\n/g, '<br>').replace(/\|/g, '\\|');
    const note = String(a.resolution_note || '').replace(/\n/g, '<br>').replace(/\|/g, '\\|');
    if (note) text = `${text}<br>*(Resolved: ${note})*`;
    lines.push(`| ${i + 1} | \`${tc}\` | \`${fr}\` | \`${a.status || 'open'}\` | \`${regionStr}\` | ${text} |`);
  });
  lines.push('');
  return lines.join('\n');
}

export function renderSrt(rawMeta, annotations) {
  const meta = normalizeVideoMetadata(rawMeta);
  const blocks = annotations.map((a, i) => {
    const [start, end] = annotationSpan(a, meta.duration);
    const statusPrefix = a.status === 'resolved' ? '[已解决] ' : '';
    const tag = collapseSrtText(a.tag || '');
    const tagPrefix = tag ? `[${tag}] ` : '';
    const body = collapseSrtText(a.text || '');
    const text = `${statusPrefix}${tagPrefix}${body}`.trim() || '(empty)';
    return `${i + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}\n`;
  });
  // SubRip's de-facto on-disk form is UTF-8 with a BOM and CRLF line ends. Annotation text is
  // Chinese by default, and a BOM-less UTF-8 .srt is decoded as the ANSI code page (GBK on a
  // Chinese Windows) by players that do not sniff the encoding — PotPlayer in its default mode,
  // older MPC-HC, 暴风影音 — so every cue turns into mojibake; LF-only endings are not accepted by
  // every parser either. BOM-aware readers (ffmpeg, VLC, mpv) skip the marker and the CRs.
  return `\uFEFF${blocks.join('\n').replace(/\n/g, '\r\n')}`;
}

/** Whether two SRT texts are the same cues, ignoring the BOM and CRLF/LF differences between versions. */
function sameSrtText(a, b) {
  const norm = (s) => String(s ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return norm(a) === norm(b);
}

function requireFfmpeg() {
  const bin = whichBin('ffmpeg');
  if (!bin) throw new Error(`ffmpeg not found in PATH. Please install ffmpeg.${binaryShimHint('ffmpeg')}`);
  return bin;
}

async function resolveFilterFileFlag(ffmpegBin) {
  if (FILTER_FLAG_CACHE.has(ffmpegBin)) return FILTER_FLAG_CACHE.get(ffmpegBin);
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-v', 'quiet', '-h', 'long'], {
      env: AUGMENTED_ENV,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
    });
    const flag = String(stdout || '').includes('filter_script') ? '-filter_script:v' : '-/vf';
    FILTER_FLAG_CACHE.set(ffmpegBin, flag);
    return flag;
  } catch {
    return '-filter_script:v';
  }
}

export function clampBoxPixels(box, width, height) {
  if (width < 2 || height < 2) {
    throw new Error(`Invalid video dimensions: ${width}x${height}`);
  }
  const x = Math.min(width - 2, Math.max(0, Math.round(Number(box.x) * width)));
  const y = Math.min(height - 2, Math.max(0, Math.round(Number(box.y) * height)));
  let w = Math.max(2, Math.round(Number(box.w) * width));
  let h = Math.max(2, Math.round(Number(box.h) * height));
  w = Math.min(w, width - x);
  h = Math.min(h, height - y);
  const thickness = Math.max(
    2,
    Math.min(Math.floor(w / 2), Math.floor(h / 2), Math.max(4, Math.round(Math.min(width, height) * 0.005)))
  );
  return { x, y, w, h, thickness };
}

function boxToDrawboxFilters(box, width, height, enable = null) {
  const { x, y, w, h, thickness } = clampBoxPixels(box, width, height);
  const en = enable ? `:enable='${enable}'` : '';
  return [
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@0.15:t=fill${en}`,
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@0.95:t=${thickness}${en}`,
  ];
}

export const MAX_OVERLAY_FILTERS = 3000;

/**
 * The overlay filters of one burn, split into groups of at most `limit` (never more than
 * MAX_OVERLAY_FILTERS) for one ffmpeg pass each. ffmpeg builds a burn's whole filter graph before
 * it decodes a frame and dies with SIGBUS past ~3,600 chained drawbox filters (measured with
 * ffmpeg 9.0.2: 3,601 encode, 3,701 die — whatever the frame size), and every box spends two of
 * them, so a document with ~1,850 boxed annotations could never be exported. The groups are even
 * rather than "fill each pass to the limit first" because every filter is a full-frame pass and
 * the cost grows with the square of the count: two half-sized passes are cheaper than one full and
 * one nearly empty one. An empty list is one empty group: a single pass, as before.
 */
export function splitOverlayFilters(filters, limit = MAX_OVERLAY_FILTERS) {
  const list = Array.isArray(filters) ? filters : [];
  const max = Math.max(1, Math.trunc(Number(limit) || MAX_OVERLAY_FILTERS));
  const passCount = Math.max(1, Math.ceil(list.length / max));
  const perPass = Math.ceil(list.length / passCount);
  const groups = [];
  for (let pass = 0; pass < passCount; pass++) {
    const group = list.slice(pass * perPass, (pass + 1) * perPass);
    if (group.length) groups.push(group);
  }
  return groups.length ? groups : [[]];
}

/**
 * The most drawbox filters one arrow line may spend. ffmpeg builds the whole filter graph of a burn
 * before it decodes a frame and dies with SIGBUS past a few thousand chained filters, and each one
 * is a full-frame pass (the overlay cost grows with the square of the count), so an arrow capped at
 * 40 boxes per line — about 70 filters with its head — keeps even 30 full-frame arrows well under
 * that cliff.
 */
const MAX_BOXES_PER_LINE = 40;

export function arrowToDrawboxFilters(arrow, width, height, enable = null) {
  if (width < 4 || height < 4) return [];
  const px1 = Math.max(0, Math.min(width - 1, Number(arrow.x1) * width));
  const py1 = Math.max(0, Math.min(height - 1, Number(arrow.y1) * height));
  const px2 = Math.max(0, Math.min(width - 1, Number(arrow.x2) * width));
  const py2 = Math.max(0, Math.min(height - 1, Number(arrow.y2) * height));
  const dx = px2 - px1;
  const dy = py2 - py1;
  const dist = Math.hypot(dx, dy);
  if (dist < 2.0) return [];

  const baseStamp = Math.max(
    3,
    Math.min(Math.floor(width / 2), Math.floor(height / 2), Math.round(Math.min(width, height) * 0.007))
  );
  const en = enable ? `:enable='${enable}'` : '';
  const filters = [];
  const seen = new Set();
  // The stamp of the line being drawn: the head follows the shaft's thickness when a long shaft
  // has to be drawn thicker (see below).
  let stamp = baseStamp;

  const pushBox = (x, y, w, h) => {
    const key = `${x}:${y}:${w}:${h}`;
    if (seen.has(key)) return;
    seen.add(key);
    filters.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@0.95:t=fill${en}`);
  };

  const stampLine = (ax, ay, bx, by) => {
    const segLen = Math.hypot(bx - ax, by - ay);
    // Stamps only touch while the spacing stays below the stamp's own width, so the step count has
    // to follow the segment length. A fixed cap (the shaft used to stop at 44) turns every arrow
    // longer than ~18% of the frame width into a row of separate dots; the longest possible shaft
    // is the frame diagonal, which needs a few hundred stamps at most.
    const steps = Math.max(4, Math.ceil(segLen / Math.max(1.5, stamp * 0.6)));
    if (steps > MAX_BOXES_PER_LINE) {
      // A long line may not spend those hundreds of filters, though: ffmpeg builds the whole filter
      // graph before it decodes a frame and dies with SIGBUS past a few thousand chained drawbox
      // filters (9 full-frame arrows on 1080p), and below that every stamp is a full-frame pass, so
      // the overlay cost grows with the square of the count. Cover the line with MAX_BOXES_PER_LINE
      // axis-aligned boxes instead: each bounds one slice of the line grown by half a stamp, so
      // consecutive boxes overlap along it (the shaft stays unbroken — see test 38) and an arrow
      // that runs along an axis keeps exactly the thickness it has today.
      for (let idx = 0; idx < MAX_BOXES_PER_LINE; idx++) {
        const f0 = idx / MAX_BOXES_PER_LINE;
        const f1 = (idx + 1) / MAX_BOXES_PER_LINE;
        const x0 = ax + (bx - ax) * f0;
        const y0 = ay + (by - ay) * f0;
        const x1 = ax + (bx - ax) * f1;
        const y1 = ay + (by - ay) * f1;
        const x = Math.max(0, Math.floor(Math.min(x0, x1) - stamp / 2));
        const y = Math.max(0, Math.floor(Math.min(y0, y1) - stamp / 2));
        const w = Math.min(width - x, Math.ceil(Math.abs(x1 - x0) + stamp));
        const h = Math.min(height - y, Math.ceil(Math.abs(y1 - y0) + stamp));
        if (w > 0 && h > 0) pushBox(x, y, w, h);
      }
      return;
    }
    for (let idx = 0; idx <= steps; idx++) {
      const frac = idx / steps;
      const cx = ax + (bx - ax) * frac;
      const cy = ay + (by - ay) * frac;
      const sx = Math.min(width - stamp, Math.max(0, Math.round(cx - stamp / 2)));
      const sy = Math.min(height - stamp, Math.max(0, Math.round(cy - stamp / 2)));
      pushBox(sx, sy, stamp, stamp);
    }
  };

  stampLine(px1, py1, px2, py2);
  const angle = Math.atan2(dy, dx);
  let headLen = Math.max(10.0, Math.min(dist * 0.45, Math.min(width, height) * 0.055));
  // A shaft too long for its stamps is drawn as MAX_BOXES_PER_LINE axis-aligned boxes, which makes it
  // thicker the more diagonal it runs. The head has to grow with it, or the 8 px barbs vanish inside
  // the shaft's last box and the arrow no longer reads as an arrow.
  if (Math.max(4, Math.ceil(dist / Math.max(1.5, baseStamp * 0.6))) > MAX_BOXES_PER_LINE) {
    const slice = dist / MAX_BOXES_PER_LINE;
    const band = Math.min(
      Math.floor(Math.min(width, height) / 2),
      Math.round(
        (baseStamp * (Math.abs(dx) + Math.abs(dy))) / dist + (2 * slice * Math.abs(dx) * Math.abs(dy)) / (dist * dist)
      )
    );
    if (band > baseStamp) {
      stamp = band;
      headLen = Math.max(headLen, band * 2);
    }
  }
  const spread = (28.0 * Math.PI) / 180.0;
  for (const sign of [-1.0, 1.0]) {
    const wx = px2 - headLen * Math.cos(angle + sign * spread);
    const wy = py2 - headLen * Math.sin(angle + sign * spread);
    stampLine(px2, py2, wx, wy);
  }
  return filters;
}

function annotationVisualFilters(a, width, height, enable = null) {
  if (width < 2 || height < 2) return [];
  const out = [];
  if (a.box && typeof a.box === 'object') {
    out.push(...boxToDrawboxFilters(a.box, width, height, enable));
  }
  if (a.arrow && typeof a.arrow === 'object') {
    out.push(...arrowToDrawboxFilters(a.arrow, width, height, enable));
  }
  return out;
}

const FRAME_EXTRACT_CONCURRENCY = 4;
const FRAME_EXTRACT_TIMEOUT_MS = 60000;

/** Half a millisecond: annotation times are stored rounded to the nearest millisecond. */
const ANNOTATION_TIME_TOLERANCE = 0.0005;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TRAILER = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** True only for a regular file holding a complete PNG (signature and closing IEND), not just "a file is there". */
function isCompletePng(filePath) {
  const st = safeRegularFileStat(filePath);
  if (!st || st.size < PNG_SIGNATURE.length + PNG_TRAILER.length) return false;
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const head = Buffer.alloc(PNG_SIGNATURE.length);
    const tail = Buffer.alloc(PNG_TRAILER.length);
    readSync(fd, head, 0, head.length, 0);
    readSync(fd, tail, 0, tail.length, st.size - tail.length);
    return head.equals(PNG_SIGNATURE) && tail.equals(PNG_TRAILER);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** The error an aborted export rejects with; named and coded like Node's own AbortError. */
function abortError() {
  const err = new Error('Export cancelled');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/** ffmpeg/ffprobe options shared by every call an export makes, so one signal stops all of them. */
function execOpts(signal, extra) {
  return signal ? { ...extra, signal } : extra;
}

/**
 * A short reason for a failed ffmpeg call: the timeout when the child was killed, otherwise the
 * lines that read like an error. ffmpeg prints a progress line twice a second, so a long run buries
 * the real cause in ~100 KB of them and dumping `err.stderr` wholesale says nothing useful.
 */
/** The last few lines of `text` that read like an error, as one line (at most 1500 characters). */
function pickErrorLines(text) {
  const lines = String(text || '')
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errors = lines.filter((line) => /error|invalid|unable|failed|denied|no such|unknown|not found/i.test(line));
  return ((errors.length ? errors : lines).slice(-6).join(' | ')).slice(-1500);
}

export function ffmpegFailureReason(err, timeoutMs) {
  if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'ffmpeg wrote more than its 16 MiB output cap';
  // Only a child Node itself killed (its own timeout, or an abort) is a timeout. A child that died
  // from a signal on its own — SIGBUS/SIGSEGV from a filter graph it could not build, SIGKILL from
  // the OOM killer — was never timed out, and calling it one hides the real cause behind a
  // nine-minute "timeout" for a crash that took a fraction of a second. Node's own message for such
  // a death is just the command line, so only what ffmpeg printed is worth quoting.
  if (err?.killed) return `timed out after ${Math.round(timeoutMs / 1000)}s and was killed`;
  if (err?.signal) {
    const printed = pickErrorLines(err?.stderr);
    return `ffmpeg crashed (${err.signal})${printed ? `: ${printed}` : ''}`;
  }
  return pickErrorLines(err?.stderr || err?.message || err) || 'unknown error';
}

/**
 * Every video packet's presentation timestamp (seconds, ascending, de-duplicated) plus the file's
 * start_time, or null when ffprobe cannot answer.
 *
 * Packet pts live in the file's own timestamp domain, while ffmpeg's `-ss` — and with it the MSE
 * segments, the waveform, the timeline bar and every annotation `time` — is relative to
 * format.start_time (`-ss 0` lands on the first frame whatever the container's start_time is), so
 * subtracting start_time puts both in the same domain. (The UI's Blob/Range paths report the raw
 * pts in `currentTime`; web/index.html subtracts the container start before anything is stored.)
 * Only a pts list says which frame was really on screen: `frame / fps` is the pts of a frame only
 * on a constant-frame-rate file that starts at the timeline zero, and a screen recording that
 * freezes or drops frames — or a picture that begins after the audio — is not one.
 *
 * `isMpegTs` says the file's content is an MPEG-TS stream whatever it is called: ffmpeg's input
 * seek cannot be trusted on one (see extractOneFrame).
 */
export async function probeFramePts(videoPath, signal = undefined) {
  const ffprobeBin = whichBin('ffprobe');
  if (!ffprobeBin) return null;
  try {
    const { stdout: infoOut } = await execFileAsync(
      ffprobeBin,
      [
        '-v',
        'quiet',
        '-show_entries',
        'format=start_time,format_name:stream=index,codec_type:stream_disposition=attached_pic',
        '-of',
        'json',
        videoPath,
      ],
      execOpts(signal, { env: AUGMENTED_ENV, maxBuffer: 1024 * 1024, timeout: 15000 })
    );
    const info = JSON.parse(String(infoOut || '{}'));
    const streams = Array.isArray(info.streams) ? info.streams : [];
    const videoStreams = streams.filter((s) => s?.codec_type === 'video');
    // The stream probeVideo reports on, and so the one the player shows: the first video stream
    // that is not cover art. `-select_streams v:N` counts video streams, not container indices.
    const ordinal = videoStreams.findIndex((s) => Number(s?.disposition?.attached_pic || 0) !== 1);
    if (ordinal < 0) return null;
    const startRaw = Number(info.format?.start_time);
    const formatName = String(info.format?.format_name || '');
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-select_streams', `v:${ordinal}`, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', videoPath],
      execOpts(signal, { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 60000 })
    );
    const pts = [];
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const raw = line.trim();
      if (!raw) continue;
      // ffprobe's csv writer leaves a trailing comma on every row of an MPEG-TS stream (its packets
      // carry side data), and Number("1.466667,") is NaN — which emptied the whole list for TS and
      // sent the frame lookup down the average-fps fallback. parseFloat stops at the comma.
      const value = parseFloat(raw);
      if (Number.isFinite(value)) pts.push(value);
    }
    if (!pts.length) return null;
    pts.sort((a, b) => a - b);
    return {
      pts,
      startTime: Number.isFinite(startRaw) ? startRaw : 0,
      isMpegTs: /mpegts/i.test(formatName),
    };
  } catch (err) {
    if (signal?.aborted) throw abortError();
    return null;
  }
}

/**
 * The frame on screen at `time`: the last frame whose pts is not after it, plus half a millisecond
 * because the stored time is rounded and a frame whose pts sits just above the rounded value is
 * still the frame the playhead was on. `null` when there is no pts list.
 */
function framePtsAt(ptsInfo, time) {
  if (!ptsInfo) return null;
  const { pts, startTime } = ptsInfo;
  const target = time + startTime + ANNOTATION_TIME_TOLERANCE;
  let lo = 0;
  let hi = pts.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid] <= target) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) idx = 0; // before the first frame's pts: the first frame is the one the player holds
  return {
    pts: pts[idx] - startTime,
    prevPts: idx > 0 ? pts[idx - 1] - startTime : null,
    isLast: idx === pts.length - 1,
  };
}

/**
 * ffmpeg's accurate input seek emits the first frame whose pts >= -ss, so the seek has to sit just
 * before the wanted frame's pts — but never as far back as the previous frame's pts.
 */
function seekBeforePts(framePts, prevPts, fps) {
  const eps = prevPts === null ? 0.25 / fps : Math.min(0.25 / fps, (framePts - prevPts) / 2);
  return framePts - eps;
}

/**
 * True when an annotation's time lies past the end of the file: the video does not reach it, so no
 * frame was ever annotated there and the only picture that can be handed back is the last one.
 * `meta.duration` is the end of the timeline the annotation times live on (an annotation made at the
 * very end, t == duration, is on the last frame and stays inside it); the last frame's own nominal
 * end — its pts plus one frame — covers a meta that under-reports it (an older probe of a file whose
 * audio leads the picture, which recorded the video track's span without the offset). A file whose
 * duration could not be probed falls back to that same nominal end.
 */
function isPastVideoEnd(ptsInfo, meta, t, fps) {
  const ptsEnd = ptsInfo ? ptsInfo.pts[ptsInfo.pts.length - 1] - ptsInfo.startTime + 1 / fps : 0;
  const end = meta.duration > 0 ? Math.max(meta.duration, ptsEnd) : ptsEnd;
  return end > 0 && t > end + ANNOTATION_TIME_TOLERANCE;
}

/**
 * Seconds between the timeline zero and the video track's first frame on this file: frame N is at
 * offset + N / fps. The pts list is authoritative (it is what the picture lookup below resolves
 * against); probeVideo's `start_offset` is the fallback when ffprobe could not list the packets.
 */
function videoStartOffset(ptsInfo, meta) {
  if (ptsInfo) return Math.max(0, ptsInfo.pts[0] - ptsInfo.startTime);
  const raw = Number(meta.start_offset);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * The UI's frame index for an annotation: its explicit integer `frame` ("exact integer frames" in
 * the MCP contract), else the frame whose display interval contains `time` on the file's own
 * timeline — floor((time - offset) * fps), 0 before the video track's first frame. It labels the
 * extracted file and the returned record; the seek position comes from the frame's real pts (see
 * framePtsAt) whenever that is known.
 */
function annotationFrameIndex(a, fps, offset = 0) {
  const raw = Number(a.frame);
  if (Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  return Math.max(0, Math.floor(((Number(a.time) || 0) - offset) * fps + 1e-6));
}

/** Run worker(item, index) over items with at most `limit` in flight; rethrows the lowest-index failure. */
async function mapBounded(items, limit, worker) {
  const results = new Array(items.length);
  const errors = new Map();
  let next = 0;
  const lane = async () => {
    while (next < items.length && errors.size === 0) {
      const i = next++;
      try {
        results[i] = await worker(items[i], i);
      } catch (err) {
        errors.set(i, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (errors.size) throw errors.get(Math.min(...errors.keys()));
  return results;
}

async function extractOneFrame(ffmpegBin, meta, videoPath, outDir, a, i, ptsInfo, signal = undefined) {
  const t = Number(a.time) || 0;
  const fps = Math.max(meta.fps, 1.0);
  const offset = videoStartOffset(ptsInfo, meta);
  const frame = annotationFrameIndex(a, fps, offset);
  const safeId = String(a.id).replace(/[^A-Za-z0-9_-]/g, '_');
  const outFile = join(outDir, `${String(i + 1).padStart(2, '0')}_f${String(frame).padStart(6, '0')}_${safeId}.png`);
  if (existsSync(outFile)) {
    try { unlinkSync(outFile); } catch {}
  }

  const located = framePtsAt(ptsInfo, t);
  // framePtsAt clamps a time past the last packet onto the final frame, and ffmpeg then happily
  // returns that frame — so a successful extraction says nothing about whether the annotation is
  // still inside the file. The caller has to be told when it is not: otherwise a stale annotation
  // (the video was re-rendered shorter after it was made) hands back the end of the video as if it
  // were the annotated picture, at the annotation's own out-of-range time and frame number.
  const pastEnd = isPastVideoEnd(ptsInfo, meta, t, fps);
  let seekT;
  if (located) {
    seekT = seekBeforePts(located.pts, located.prevPts, fps);
  } else {
    // Without a pts list, fall back to the frame index — whose pts is offset + frame/fps on a
    // constant-rate file only. The annotation's own timestamp is millisecond-rounded (and parks
    // 0.05 frame past the frame's pts when the user frame-steps), so seeking to it lands just after
    // the annotated frame and returns the NEXT one; a quarter of a frame before it is still after
    // the previous frame's pts, so the first frame at/after -ss is the annotated frame itself.
    seekT = Math.max(0.0, offset + (frame - 0.25) / fps);
    if (meta.duration > 0) {
      seekT = Math.max(0.0, Math.min(seekT, Math.max(0.0, meta.duration - 1.25 / fps)));
    }
  }
  const vfParts = annotationVisualFilters(a, meta.width, meta.height);
  const vfArgs = vfParts.length ? ['-vf', vfParts.join(',')] : [];
  // ffmpeg's input seek (-ss before -i) cannot be trusted on MPEG-TS content, whatever the file is
  // called: the demuxer has no index, and the keyframe it lands on is often seconds past the target
  // (measured on a 10 s 30 fps TS with a 2 s GOP: `-ss 0.5` returned the frame at 2.0 s, `-ss 2.7`
  // the frame at 1.8 s, and a seek into the last GOP returned nothing at all). A complete PNG of
  // the WRONG picture is then written and would be handed out labelled 'exact'. Decoding from the
  // start and dropping the frames before the target (the output seek) is exact on every container
  // tested, so it is used for TS content only — it decodes everything before the target, which on
  // a long file needs a budget that grows with the seek distance rather than the flat 60 s.
  const tsContent = Boolean(ptsInfo?.isMpegTs) || /mpegts/i.test(String(meta.container || ''));
  const extractTimeoutMs = tsContent
    ? Math.min(30 * 60 * 1000, Math.max(FRAME_EXTRACT_TIMEOUT_MS, Math.ceil(seekT * 2000)))
    : FRAME_EXTRACT_TIMEOUT_MS;
  const opts = execOpts(signal, { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: extractTimeoutMs });
  // Write to a private name and rename on success: a file that was already in the directory (an
  // earlier run's PNG, or one this call could not unlink) can then never be mistaken for the
  // picture this call extracted, and a truncated write is never handed out as a frame.
  const tmpFile = join(outDir, `.${basename(outFile, '.png')}.${process.pid}_${randomBytes(4).toString('hex')}.png`);

  try {
    let primaryErr = null;
    try {
      await execFileClosed(
        ffmpegBin,
        tsContent
          ? ['-y', '-i', videoPath, '-ss', seekT.toFixed(6), '-frames:v', '1', ...vfArgs, tmpFile]
          : ['-y', '-ss', seekT.toFixed(6), '-i', videoPath, '-frames:v', '1', ...vfArgs, tmpFile],
        opts
      );
    } catch (err) {
      primaryErr = err;
    }
    if (signal?.aborted) throw abortError();

    let frameSource = 'exact';
    if (!located) {
      // The packet scan failed (or listed nothing), so the seek above is a guess on the average-fps
      // grid: right on a constant-rate file, but on a variable-rate one it can land on another
      // picture than the annotated frame. The caller has to be told which lookup produced the PNG.
      frameSource = 'fps_grid';
    }
    if (!isCompletePng(tmpFile)) {
      // Only an annotation on (or past) the last frame legitimately resolves to the final frame: a
      // seek at/after the last decodable frame yields nothing. Any other primary failure — a
      // timeout, an undecodable region, a full stderr buffer — is a real error; handing back the end
      // of the video labelled as the annotated frame would send the caller to the wrong picture.
      const atEnd = located ? located.isLast : true;
      if (!atEnd) {
        const reason = primaryErr
          ? ffmpegFailureReason(primaryErr, extractTimeoutMs)
          : `no decodable frame at ${seekT.toFixed(3)}s`;
        throw new Error(`ffmpeg frame extract failed for ${a.id}: ${reason}`);
      }
      let fallback;
      try {
        fallback = await execFileClosed(ffmpegBin, ['-y', '-sseof', '-0.1', '-i', videoPath, '-frames:v', '1', ...vfArgs, tmpFile], opts);
      } catch (err) {
        if (signal?.aborted) throw abortError();
        throw new Error(`ffmpeg frame extract failed for ${a.id}: ${ffmpegFailureReason(err, FRAME_EXTRACT_TIMEOUT_MS)}`);
      }
      // ffmpeg can only seek from the end of a file whose duration it knows. On a container without
      // one (a WebM/MKV written by a streaming recorder has no Duration element) it says so, ignores
      // the seek, exits 0 and writes the file's FIRST frame — a picture that has nothing to do with
      // the annotation, which must never be handed out as its frame.
      if (/Cannot use -sseof/i.test(String(fallback?.stderr || ''))) {
        throw new Error(`ffmpeg frame extract failed for ${a.id}: the file's duration is unknown, so no frame from its end can be substituted`);
      }
      if (!isCompletePng(tmpFile)) {
        throw new Error(`ffmpeg frame extract produced no usable frame for ${a.id}`);
      }
      frameSource = 'last';
    }

    try {
      renameSync(tmpFile, outFile);
    } catch (err) {
      throw new Error(`could not write ${outFile}: ${String(err?.message || err)}`);
    }

    return {
      annotation_id: a.id,
      time: t,
      timecode: formatTimecode(t),
      frame,
      frame_source: pastEnd ? 'past_end' : frameSource,
      status: a.status || 'open',
      text: a.text || '',
      box: a.box ?? null,
      arrow: a.arrow ?? null,
      image_path: outFile,
    };
  } finally {
    await unlinkWhenReleased(tmpFile);
  }
}

export async function extractAnnotationFrames(
  rawMeta,
  annotations,
  { outputDir = null, annotationIds = null, allowExternalOutput = false, signal = undefined } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = requireFfmpeg();
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const outDir = resolveOutputPath(outputDir, parentDir, allowExternalOutput, join(parentDir, `.${stem}_annotated_frames`), 'folder');
  mkdirSync(outDir, { recursive: true });

  let selected = annotations;
  if (Array.isArray(annotationIds)) {
    // An array is an explicit selection, so an empty one selects nothing (it used to mean "no
    // filter" and silently extracted every annotation, resolved ones included).
    const idSet = new Set(annotationIds);
    selected = annotations.filter((a) => idSet.has(a.id));
  }

  const ptsInfo = selected.length ? await probeFramePts(videoPath, signal) : null;
  return await mapBounded(selected, FRAME_EXTRACT_CONCURRENCY, (a, i) =>
    extractOneFrame(ffmpegBin, meta, videoPath, outDir, a, i, ptsInfo, signal)
  );
}

/**
 * Wall-clock budget for one burned re-encode: a 540 s floor, then 40x the source duration (a 4K
 * libx264 `-preset fast` re-encode runs at ~40-60 fps on Apple Silicon, so 4K30 needs under 1 s per
 * second of video and 1080p about a quarter of that), capped at 2 h. A fixed 540 s made any 4K clip
 * over ~12 minutes and any 1080p recording over ~48 minutes impossible to export.
 */
export function burnTimeoutMs(durationSec) {
  const scaled = Math.ceil(Math.max(0, Number(durationSec) || 0) * 1000 * 40);
  return Math.min(2 * 60 * 60 * 1000, Math.max(540000, scaled));
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process is there but belongs to somebody else.
    return err?.code === 'EPERM';
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remove the private encode files that earlier exports to `<base>.mp4` left in `dir` because the
 * process that owned them was killed outright (SIGKILL, a crash) and never ran its cleanup. Only
 * files whose owner pid is gone are touched, so an export that is still running — this process's
 * own overlapping call, or another window's — keeps its file.
 */
function removeStaleBurnTemps(dir, base) {
  // `.pN` is the private output of a non-final pass of a multi-pass burn (see burnMp4).
  const stale = new RegExp(`^\\.${escapeRegExp(base)}\\.(\\d+)_[0-9a-f]{8}(?:\\.p\\d+)?\\.mp4$`);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = stale.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    try { unlinkSync(join(dir, name)); } catch {}
  }
}

/** Burn overlays into outMp4 and write its sibling .srt. outMp4 must already be resolved/confined. */
async function burnMp4(ffmpegBin, meta, videoPath, annotations, outMp4, signal = undefined) {
  if (extname(outMp4).toLowerCase() !== '.mp4') {
    throw new Error(`Burned video output_path must end with '.mp4': ${outMp4}`);
  }
  const srtPath = join(dirname(outMp4), `${basename(outMp4, extname(outMp4))}.srt`);
  // Compare by file identity, not spelling: on a case-insensitive volume (default macOS APFS,
  // Windows) 'Clip.MP4' and 'clip.mp4' are the same inode, and so is a hardlink alias.
  if (isSameFile(outMp4, videoPath) || isSameFile(srtPath, videoPath)) {
    throw new Error('Refusing to overwrite the source video file in-place.');
  }
  // ffmpeg writes the MP4 itself and cannot create directories. The markdown/srt writers and the
  // frames directory both create theirs, so a schema-conforming output_path in a sub-directory
  // that does not exist yet must work here too instead of failing with a bare "No such file or
  // directory" that never says the directory has to be created.
  mkdirSync(dirname(outMp4), { recursive: true });

  // The sibling .srt is this export's own subtitle track. A file already sitting there that is not
  // one — most often the source video's own external subtitle (`movie.mkv` ships with `movie.srt`,
  // exactly what a same-stem output_path inside the video's directory lands on) — must never be
  // replaced by annotation cues behind the caller's back. Ownership is the ledger's to say: this
  // export records the subtitle it writes, so a re-export refreshes it (the MP4 no longer has to be
  // there for the sibling to be recognised as ours) and a sibling the user has edited since is
  // refused instead of silently overwritten. Identical content needs no protection either, and an
  // install that exported before the ledger existed keeps the old rule — the MP4's presence is what
  // makes the sibling ours. Checked before the encode, so a refused export costs nothing.
  const srtText = renderSrt(meta, annotations);
  const srtStat = safeRegularFileStat(srtPath);
  if (srtStat) {
    let existing = null;
    try { existing = readFileSync(srtPath, 'utf-8'); } catch {}
    const entry = ledgerEntryFor(srtPath);
    const ours = ledgerMatches(entry, srtStat);
    if (!ours && !sameSrtText(existing, srtText) && (entry || !existsSync(outMp4))) {
      throw new Error(
        `Refusing to overwrite existing subtitle file ${srtPath}: it is not the unmodified subtitle of an ` +
          `earlier export to ${outMp4}. Choose another output_path or remove that file first.`
      );
    }
  }
  // A server that was killed outright (SIGKILL, a crash) never runs the cleanup below, so the
  // private file of an export whose owner is gone would stay in the user's video folder for ever.
  removeStaleBurnTemps(dirname(outMp4), basename(outMp4, '.mp4'));

  const filters = [];
  const fps = Math.max(meta.fps, 1.0);
  const overlayAnnotations = annotations.filter(
    (a) => meta.width >= 2 && meta.height >= 2 && (a.box || a.arrow)
  );
  const ptsInfo = overlayAnnotations.length ? await probeFramePts(videoPath, signal) : null;
  const offset = videoStartOffset(ptsInfo, meta);
  // Every annotation whose time lies past the end of the video is left out — not only the ones with
  // something to draw: a text-only one still gets an SRT cue outside the video, and the caller has to
  // be able to say the export does not cover it.
  const skippedPastEnd = annotations
    .filter((a) => isPastVideoEnd(ptsInfo, meta, annotationSpan(a, meta.duration)[0], fps))
    .map((a) => a.id);
  // 'exact' while every overlay window is opened on its frame's real pts; 'fps_grid' once one of
  // them had to fall back to the average-fps grid because the packet scan produced no list (see
  // extractOneFrame) — on a variable-rate file that box can then sit on another picture. Vacuously
  // 'exact' when there is no box or arrow to burn in.
  let frameLookup = 'exact';
  for (const a of overlayAnnotations) {
    const [start, end] = annotationSpan(a, meta.duration);
    if (isPastVideoEnd(ptsInfo, meta, start, fps)) {
      // The video no longer reaches this annotation (it was re-rendered shorter, or the sidecar
      // came from a longer file). Clamping the window onto the last frame would burn the box into
      // a picture that was never annotated, next to an SRT cue outside the video; leave it out
      // (it is already reported in skippedPastEnd).
      continue;
    }
    // The window must open on the frame that was on screen when the annotation was made (see
    // extractOneFrame): that frame's pts is not frame/fps on a variable-rate file, and the rounded
    // annotation time can sit just after the frame's pts even on a constant-rate one.
    const located = framePtsAt(ptsInfo, start);
    if (!located) frameLookup = 'fps_grid';
    const enableStart = located
      ? Math.max(0, Math.min(start, seekBeforePts(located.pts, located.prevPts, fps)))
      : Math.max(0, Math.min(start, offset + (annotationFrameIndex(a, fps, offset) - 0.25) / fps));
    const enable = `between(t\\,${enableStart.toFixed(6)}\\,${end.toFixed(3)})`;
    filters.push(...annotationVisualFilters(a, meta.width, meta.height, enable));
  }

  const vidExt = extname(videoPath).toLowerCase();
  const canStreamCopy =
    filters.length === 0 && (vidExt === '.mp4' || vidExt === '.m4v') && (meta.codec === 'h264' || meta.codec === 'hevc');

  const timeoutMs = burnTimeoutMs(meta.duration);
  // ffmpeg writes its output in place, so two exports of one video (two parallel tool calls in one
  // agent turn — the MCP server dispatches concurrently — or two windows) both open the same
  // default path with -y, truncate it and interleave their writes: both calls answer with the same
  // output_path and success, and the file decodes to a fraction of its frames. Encode into a
  // private name in the same directory and publish it with a single rename, so the path only ever
  // holds one complete export (the last one to finish) — exactly what extractOneFrame does for its
  // PNGs. A failed or cancelled export leaves the output path exactly as it was (see the catch).
  const tmpMp4 = join(
    dirname(outMp4),
    `.${basename(outMp4, '.mp4')}.${process.pid}_${randomBytes(4).toString('hex')}.mp4`
  );
  // One ffmpeg pass per group of overlay filters (see splitOverlayFilters): a document with more
  // boxed annotations than ffmpeg can build a filter graph for is burned in several passes, each
  // fed the previous pass's private output. Every pass is a full encode of the whole video, so each
  // gets the full wall-clock budget; the private intermediates live next to tmpMp4 (the output
  // directory, which has the room) and are removed in the finally — or by removeStaleBurnTemps
  // above when the process that owned them was killed outright.
  const filterGroups = splitOverlayFilters(filters);
  const passTemps = [];
  const filterTmpPaths = [];
  try {
    // The rename needs write permission on the directory, not on the file, so an existing output
    // this process may not write would be replaced without ffmpeg ever noticing. Refuse up front,
    // the way ffmpeg's own open would have.
    if (existsSync(outMp4)) {
      try {
        accessSync(outMp4, constants.W_OK);
      } catch {
        throw new Error(`permission denied writing ${outMp4}`);
      }
    }
    const vfFlag = canStreamCopy ? null : await resolveFilterFileFlag(ffmpegBin);
    let input = videoPath;
    for (let pass = 0; pass < filterGroups.length; pass++) {
      const isLast = pass === filterGroups.length - 1;
      const passOut = isLast
        ? tmpMp4
        : join(
            dirname(outMp4),
            `.${basename(outMp4, '.mp4')}.${process.pid}_${randomBytes(4).toString('hex')}.p${pass}.mp4`
          );
      if (!isLast) passTemps.push(passOut);
      const args = ['-y', '-i', input];
      if (canStreamCopy) {
        args.push('-c', 'copy', '-movflags', '+faststart');
      } else {
        // The pad filter makes the frame even-sized for yuv420p; after the first pass it already is.
        const group = filterGroups[pass];
        const fullFilters = pass === 0 ? [...group, 'pad=ceil(iw/2)*2:ceil(ih/2)*2'] : group;
        const script = join(tmpdir(), `.va_vf_${process.pid}_${randomBytes(4).toString('hex')}.txt`);
        filterTmpPaths.push(script);
        writeFileSync(script, fullFilters.join(','), 'utf-8');
        args.push(vfFlag, script, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'fast');
        if (isLast) args.push('-movflags', '+faststart');
        // The audio is encoded once, in the first pass; every later pass copies it through rather
        // than re-encoding an already lossy track.
        if (meta.has_audio) args.push('-c:a', pass === 0 ? 'aac' : 'copy');
        else args.push('-an');
      }
      args.push(passOut);
      await execFileClosed(ffmpegBin, args, execOpts(signal, { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs }));
      input = passOut;
    }
    try {
      atomicReplaceSync(tmpMp4, outMp4);
    } catch (err) {
      throw new Error(`could not publish ${outMp4}: ${String(err?.message || err)}`);
    }
  } catch (err) {
    // Nothing partial can reach the output path: the encode ran in tmpMp4 and is only ever published
    // by the rename above. So whatever is at outMp4 is a complete export — a previous one, or the
    // one a concurrent call has just published and already been answered for — and must stay
    // untouched; the finally removes what this call produced.
    // A cancelled export is not a failure with a cause to report, and ffmpegFailureReason would
    // call the SIGTERM that stopped it a timeout.
    if (signal?.aborted) throw abortError();
    throw new Error(`ffmpeg burned export failed: ${ffmpegFailureReason(err, timeoutMs)}`);
  } finally {
    await unlinkWhenReleased(tmpMp4);
    for (const passTemp of passTemps) await unlinkWhenReleased(passTemp);
    for (const script of filterTmpPaths) {
      if (existsSync(script)) {
        try { unlinkSync(script); } catch {}
      }
    }
  }

  atomicWriteText(srtPath, srtText);
  // Both files this export writes are remembered, so a later explicit export to either path (or a
  // re-export after the MP4 was deleted) is recognised as refreshing this export's own output.
  await recordExport(srtPath);
  await recordExport(outMp4);
  return { outMp4, srtPath, skippedPastEnd, frameLookup };
}

export async function exportBurnedMp4(
  rawMeta,
  annotations,
  { outputPath = null, allowExternalOutput = false, signal = undefined } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = requireFfmpeg();
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const outMp4 = resolveOutputPath(outputPath, parentDir, allowExternalOutput, join(parentDir, `${stem}_annotated.mp4`));
  assertExplicitTargetAvailable(outMp4, Boolean(outputPath));
  return await burnMp4(ffmpegBin, meta, videoPath, annotations, outMp4, signal);
}

export async function exportAnnotations(
  rawMeta,
  annotations,
  fmt,
  { outputPath = null, allowExternalOutput = false, signal = undefined } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const fmtNorm = String(fmt || '').trim().toLowerCase();

  const resolveTarget = (defaultName, allowedExts, rendered = null) => {
    const target = resolveOutputPath(outputPath, parentDir, allowExternalOutput, join(parentDir, defaultName));
    if (isSameFile(target, videoPath)) throw new Error('Refusing to overwrite the source video file.');
    const ext = extname(target).toLowerCase();
    if (!allowedExts.includes(ext)) {
      throw new Error(`Output path extension must be one of ${allowedExts.join(', ')}: ${target}`);
    }
    assertExplicitTargetAvailable(target, Boolean(outputPath), rendered);
    return target;
  };

  if (fmtNorm === 'md' || fmtNorm === 'markdown') {
    const rendered = renderMarkdown(meta, annotations);
    const target = resolveTarget(`${stem}_annotations.md`, ['.md', '.markdown'], rendered);
    atomicWriteText(target, rendered);
    await recordExport(target);
    return { format: 'markdown', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'srt') {
    const rendered = renderSrt(meta, annotations);
    const target = resolveTarget(`${stem}_annotations.srt`, ['.srt'], rendered);
    atomicWriteText(target, rendered);
    await recordExport(target);
    return { format: 'srt', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'burned_mp4' || fmtNorm === 'mp4') {
    const target = resolveTarget(`${stem}_annotated.mp4`, ['.mp4']);
    // target is already resolved + confined above; skip exportBurnedMp4's second normalize/confine pass
    const { outMp4, srtPath, skippedPastEnd, frameLookup } = await burnMp4(requireFfmpeg(), meta, videoPath, annotations, target, signal);
    return {
      format: 'burned_mp4',
      output_path: outMp4,
      sidecar_srt: srtPath,
      count: annotations.length,
      // Annotations whose time lies past the end of the video: nothing was burned in for them.
      skipped_past_end: skippedPastEnd,
      // How the overlay windows were located: 'exact' (every box opens on its frame's real pts) or
      // 'fps_grid' (the packet scan produced no list, so the average-fps grid was used — which on a
      // variable-frame-rate file can put a box on another picture).
      frame_lookup: frameLookup,
    };
  }
  throw new Error(`Unsupported export format '${fmt}'. Expected: markdown, srt, burned_mp4.`);
}
