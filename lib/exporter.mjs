/**
 * Export video annotations to Markdown, SRT, EDL, FCPXML, a single-file shareable HTML review report,
 * annotated keyframe PNGs (red boxes + directional arrows), and burned-in H.264 MP4 —
 * pure Node.js + FFmpeg, zero external dependencies.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteText, AUGMENTED_ENV, expandTilde, safeRegularFileStat } from './fs_atomic.mjs';
import { escapeHtml, HTML_REPORT_LIMITS, renderHtmlReport } from './html_report.mjs';
import { execFileAsync, requireFfmpeg } from './media_exec.mjs';
import { normalizeVideoMetadata } from './probe.mjs';
import { computeMoveDelta } from './store.mjs';
import { formatSmpteTimecode, formatSrtTime, formatTimecode } from './timecode.mjs';

export { formatSrtTime, formatTimecode };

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
function resolveOutputPath(requested, parentDir, allowExternalOutput, defaultPath) {
  if (!requested) return defaultPath;
  return allowExternalOutput ? resolve(expandTilde(requested)) : confineToParent(requested, parentDir);
}

export function confineToParent(targetPath, baseDir) {
  const rawTarget = resolve(expandTilde(targetPath));
  const resolvedBase = realpathSync(resolve(expandTilde(baseDir)));

  // Walk upward to the nearest existing ancestor so:
  // 1. Symlinked ancestors (e.g. `<base>/link/newsub/out.md`) cannot bypass confinement.
  // 2. macOS OS-level symlink roots (e.g. `/tmp/proj` -> `/private/tmp/proj`) canonicalize
  //    properly even when nested target subdirectories do not exist yet.
  const tail = [];
  let cursor = rawTarget;
  let existingStat = null;
  while (true) {
    try {
      existingStat = lstatSync(cursor);
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(basename(cursor));
      cursor = parent;
    }
  }

  let resolvedTarget;
  if (existingStat) {
    if (tail.length === 0 && existingStat.isSymbolicLink()) {
      throw new Error(`Output path must not be a symbolic link: ${rawTarget}`);
    }
    const realCursor = realpathSync(cursor);
    const cursorParentInsideBase = (() => {
      try {
        const pr = realpathSync(dirname(cursor));
        return pr === resolvedBase || pr.startsWith(`${resolvedBase}${sep}`);
      } catch {
        return false;
      }
    })();
    if (existingStat.isSymbolicLink() && realCursor !== resolvedBase && cursorParentInsideBase) {
      throw new Error(`Output parent directory must not be a symbolic link: ${cursor}`);
    }
    // Reject any intermediate symlink strictly inside `resolvedBase` along `cursor`
    if (realCursor.startsWith(`${resolvedBase}${sep}`)) {
      let walk = cursor;
      while (walk !== dirname(walk)) {
        let walkReal;
        try {
          walkReal = realpathSync(walk);
        } catch {
          break;
        }
        if (walkReal === resolvedBase) break;
        if (lstatSync(walk).isSymbolicLink()) {
          throw new Error(`Output parent directory must not be a symbolic link: ${walk}`);
        }
        walk = dirname(walk);
      }
    }
    resolvedTarget = tail.length ? join(realCursor, ...tail) : realCursor;
  } else {
    resolvedTarget = rawTarget;
  }

  if (resolvedTarget === resolvedBase) {
    throw new Error(`Output path must be a file inside ${resolvedBase}, not the directory itself.`);
  }
  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Output path must stay inside the video directory (${resolvedBase}): ${resolvedTarget}`);
  }
  return resolvedTarget;
}

function formatRegionLabel(a, width = 0, height = 0) {
  const parts = [];
  if (a.box && typeof a.box === 'object') {
    parts.push(
      `x=${Number(a.box.x).toFixed(2)}, y=${Number(a.box.y).toFixed(2)}, w=${Number(a.box.w).toFixed(2)}, h=${Number(a.box.h).toFixed(2)}`
    );
  }
  if (a.target_box && typeof a.target_box === 'object') {
    const delta = computeMoveDelta(a.box, a.target_box, width, height);
    if (delta) {
      parts.push(
        `MoveTo(dx=${delta.dx_px >= 0 ? '+' : ''}${delta.dx_px}px, dy=${delta.dy_px >= 0 ? '+' : ''}${delta.dy_px}px, scale=${delta.scale_x.toFixed(2)}x)`
      );
    } else {
      parts.push(
        `Target(${Number(a.target_box.x).toFixed(2)},${Number(a.target_box.y).toFixed(2)},${Number(a.target_box.w).toFixed(2)}x${Number(a.target_box.h).toFixed(2)})`
      );
    }
  }
  if (a.arrow && typeof a.arrow === 'object') {
    parts.push(
      `Arrow(${Number(a.arrow.x1).toFixed(2)},${Number(a.arrow.y1).toFixed(2)} → ${Number(a.arrow.x2).toFixed(2)},${Number(a.arrow.y2).toFixed(2)})`
    );
  }
  if (Array.isArray(a.strokes) && a.strokes.length) {
    parts.push(`Sketch(${a.strokes.length} stroke${a.strokes.length === 1 ? '' : 's'})`);
  }
  if (a.color_sample?.hex) {
    parts.push(`Color(${a.color_sample.hex})`);
  }
  if (a.ref_image) {
    parts.push(`Ref(${basename(a.ref_image)})`);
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
    const regionStr = formatRegionLabel(a, meta.width, meta.height);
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
    const statusPrefix = a.status === 'resolved' ? '[Resolved] ' : '';
    const tag = collapseSrtText(a.tag || '');
    const tagPrefix = tag ? `[${tag}] ` : '';
    const body = collapseSrtText(a.text || '');
    const text = `${statusPrefix}${tagPrefix}${body}`.trim() || '(empty)';
    return `${i + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}\n`;
  });
  return blocks.join('\n');
}

const escapeXmlAttr = (value) => escapeHtml(value, { apos: '&apos;' });

/**
 * Render DaVinci Resolve-compatible CMX 3600 timeline markers EDL.
 * Import in DaVinci Resolve via Media Pool -> Timeline -> Import -> Timeline Markers from EDL.
 */
export function renderEdl(rawMeta, annotations, { startHour = 1 } = {}) {
  const meta = normalizeVideoMetadata(rawMeta);
  const nominalFps = Math.max(1, Math.round(meta.fps || 30));
  const title = String(meta.name || 'video').replace(/[\r\n]/g, ' ').trim();
  const lines = [`TITLE: ${title}`, 'FCM: NON-DROP FRAME', ''];
  annotations.forEach((a, i) => {
    const num = String(i + 1).padStart(3, '0');
    const t0 = Math.max(0, Number(a.time) || 0);
    const spanEnd = a.end_time != null && Number(a.end_time) > t0 ? Number(a.end_time) : t0 + 1 / nominalFps;
    const durFrames = Math.max(1, Math.round((spanEnd - t0) * nominalFps));
    const tcIn = formatSmpteTimecode(t0, nominalFps, startHour);
    const tcOut = formatSmpteTimecode(t0 + durFrames / nominalFps, nominalFps, startHour);
    const color =
      a.status === 'resolved'
        ? 'ResolveColorGreen'
        : a.status === 'needs_review'
          ? 'ResolveColorYellow'
          : 'ResolveColorRed';
    const noteBody = String(a.text || '(annotated)')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\|/g, '/')
      .trim();
    const label = a.tag ? `[${String(a.tag).replace(/\|/g, '/')}] ${noteBody}` : noteBody;
    lines.push(`${num}  001      V     C        ${tcIn} ${tcOut} ${tcIn} ${tcOut}`);
    lines.push(` |C:${color} |M:${label} |D:${durFrames}`);
    lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

/**
 * Render Final Cut Pro / Premiere Pro / DaVinci Resolve FCPXML 1.9 timeline markers.
 */
export function renderFcpxml(rawMeta, annotations) {
  const meta = normalizeVideoMetadata(rawMeta);
  const nominalFps = Math.max(1, Math.round(meta.fps || 30));
  const totalFrames = Math.max(1, Math.round((meta.duration || 1) * nominalFps));
  const name = escapeXmlAttr(meta.name || 'video');
  const formatName = `FFVideoFormat${meta.height >= 2160 ? '2160p' : meta.height >= 1080 ? '1080p' : '720p'}${nominalFps}`;
  const markerLines = annotations.map((a, i) => {
    const startFrame = Math.max(0, Math.round((Number(a.time) || 0) * nominalFps));
    const endFrame =
      a.end_time != null && Number(a.end_time) > Number(a.time || 0)
        ? Math.max(startFrame + 1, Math.round(Number(a.end_time) * nominalFps))
        : startFrame + 1;
    const durFrames = Math.max(1, endFrame - startFrame);
    const titleVal = escapeXmlAttr(
      a.tag ? `[${a.tag}] #${i + 1}` : `Note #${i + 1} (${a.status || 'open'})`
    );
    const noteText = escapeXmlAttr(String(a.text || '').replace(/\r\n?/g, '\n').trim());
    const completedAttr = a.status === 'resolved' ? ' completed="1"' : '';
    return `            <marker start="${startFrame}/${nominalFps}s" duration="${durFrames}/${nominalFps}s" value="${titleVal}" note="${noteText}"${completedAttr}/>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.9">',
    '  <resources>',
    `    <format id="r1" name="${escapeXmlAttr(formatName)}" frameDuration="1/${nominalFps}s" width="${meta.width}" height="${meta.height}"/>`,
    '  </resources>',
    '  <library>',
    '    <event name="Video Annotator Review">',
    `      <project name="${name}">`,
    `        <sequence format="r1" duration="${totalFrames}/${nominalFps}s" tcStart="0s" tcFormat="NDF">`,
    '          <spine>',
    `            <gap name="${name}" offset="0s" duration="${totalFrames}/${nominalFps}s" start="0s">`,
    ...markerLines,
    '            </gap>',
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
    '',
  ].join('\n');
}

export function pickFilterFlagFromHelp(helpText) {
  const s = String(helpText || '');
  if (s.includes('filter_script')) return '-filter_script:v';
  if (/(?:^|\s)-\/filter(?::v)?\b|-\/vf\b/.test(s)) return '-/vf';
  return '-vf';
}

async function resolveFilterFileFlag(ffmpegBin) {
  if (FILTER_FLAG_CACHE.has(ffmpegBin)) return FILTER_FLAG_CACHE.get(ffmpegBin);
  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-v', 'quiet', '-h', 'long'], {
      env: AUGMENTED_ENV,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
    });
    const flag = pickFilterFlagFromHelp(stdout);
    FILTER_FLAG_CACHE.set(ffmpegBin, flag);
    return flag;
  } catch {
    return '-vf';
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

function boxToDrawboxFilters(box, width, height, enable = null, color = 'red') {
  const { x, y, w, h, thickness } = clampBoxPixels(box, width, height);
  const en = enable ? `:enable='${enable}'` : '';
  return [
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}@0.15:t=fill${en}`,
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}@0.95:t=${thickness}${en}`,
  ];
}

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

  const stamp = Math.max(
    3,
    Math.min(Math.floor(width / 2), Math.floor(height / 2), Math.round(Math.min(width, height) * 0.007))
  );
  const en = enable ? `:enable='${enable}'` : '';
  const filters = [];
  const seen = new Set();

  const stampLine = (ax, ay, bx, by, maxSteps) => {
    const segLen = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(4, Math.min(maxSteps, Math.round(segLen / Math.max(1.5, stamp * 0.6))));
    for (let idx = 0; idx <= steps; idx++) {
      const frac = idx / steps;
      const cx = ax + (bx - ax) * frac;
      const cy = ay + (by - ay) * frac;
      const sx = Math.min(width - stamp, Math.max(0, Math.round(cx - stamp / 2)));
      const sy = Math.min(height - stamp, Math.max(0, Math.round(cy - stamp / 2)));
      const key = `${sx}:${sy}`;
      if (!seen.has(key)) {
        seen.add(key);
        filters.push(`drawbox=x=${sx}:y=${sy}:w=${stamp}:h=${stamp}:color=red@0.95:t=fill${en}`);
      }
    }
  };

  stampLine(px1, py1, px2, py2, 44);
  const angle = Math.atan2(dy, dx);
  const headLen = Math.max(10.0, Math.min(dist * 0.45, Math.min(width, height) * 0.055));
  const spread = (28.0 * Math.PI) / 180.0;
  for (const sign of [-1.0, 1.0]) {
    const wx = px2 - headLen * Math.cos(angle + sign * spread);
    const wy = py2 - headLen * Math.sin(angle + sign * spread);
    stampLine(px2, py2, wx, wy, 14);
  }
  return filters;
}

function annotationVisualFilters(a, width, height, enable = null) {
  if (width < 2 || height < 2) return [];
  const out = [];
  if (a.box && typeof a.box === 'object') {
    out.push(...boxToDrawboxFilters(a.box, width, height, enable, 'red'));
  }
  if (a.target_box && typeof a.target_box === 'object') {
    out.push(...boxToDrawboxFilters(a.target_box, width, height, enable, '#22c55e'));
  }
  if (a.arrow && typeof a.arrow === 'object') {
    out.push(...arrowToDrawboxFilters(a.arrow, width, height, enable));
  }
  return out;
}

function parseHexRgba(hex, alpha = 242) {
  const clean = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [249, 115, 22, alpha];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
    alpha,
  ];
}

/**
 * Pure-Node RGBA software overlay rasterizer for rich vector markup (red box,
 * emerald dashed target_box + move arrow, directional arrow, and freehand strokes).
 * Zero external dependencies and immune to FFmpeg CLI filter-string limits.
 */
export function renderAnnotationOverlayRgba(a, width, height) {
  const W = Math.max(2, Math.trunc(width));
  const H = Math.max(2, Math.trunc(height));
  const buf = Buffer.alloc(W * H * 4);

  const blendPx = (px, py, r, g, b, alpha) => {
    if (px < 0 || py < 0 || px >= W || py >= H || alpha <= 0) return;
    const idx = (py * W + px) * 4;
    const srcA = alpha / 255;
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  };

  const fillRect = (rx, ry, rw, rh, rgba) => {
    const x0 = Math.max(0, Math.round(rx));
    const y0 = Math.max(0, Math.round(ry));
    const x1 = Math.min(W, Math.round(rx + rw));
    const y1 = Math.min(H, Math.round(ry + rh));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        blendPx(x, y, rgba[0], rgba[1], rgba[2], rgba[3]);
      }
    }
  };

  const drawDisc = (cx, cy, radius, rgba) => {
    const r = Math.max(1, radius);
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(H - 1, Math.ceil(cy + r));
    const r2 = r * r;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= r2) blendPx(x, y, rgba[0], rgba[1], rgba[2], rgba[3]);
      }
    }
  };

  const drawSegment = (x1, y1, x2, y2, radius, rgba, dashed = false) => {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, radius * 0.55)));
    const dashPeriod = Math.max(12, radius * 5);
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      if (dashed && ((frac * dist) % dashPeriod) > dashPeriod * 0.6) continue;
      drawDisc(x1 + (x2 - x1) * frac, y1 + (y2 - y1) * frac, radius, rgba);
    }
  };

  const drawArrowVec = (x1, y1, x2, y2, radius, rgba, dashed = false) => {
    drawSegment(x1, y1, x2, y2, radius, rgba, dashed);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;
    const angle = Math.atan2(dy, dx);
    const headLen = Math.max(12, Math.min(dist * 0.42, Math.min(W, H) * 0.05));
    const spread = (28 * Math.PI) / 180;
    for (const sign of [-1, 1]) {
      drawSegment(x2, y2, x2 - headLen * Math.cos(angle + sign * spread), y2 - headLen * Math.sin(angle + sign * spread), radius, rgba, false);
    }
  };

  const strokeRadius = Math.max(2, Math.round(Math.min(W, H) * 0.0032));

  if (a.box && typeof a.box === 'object') {
    const { x, y, w, h, thickness } = clampBoxPixels(a.box, W, H);
    fillRect(x, y, w, h, [239, 68, 68, 38]);
    fillRect(x, y, w, thickness, [239, 68, 68, 242]);
    fillRect(x, y + h - thickness, w, thickness, [239, 68, 68, 242]);
    fillRect(x, y, thickness, h, [239, 68, 68, 242]);
    fillRect(x + w - thickness, y, thickness, h, [239, 68, 68, 242]);
  }

  if (a.target_box && typeof a.target_box === 'object') {
    const { x, y, w, h } = clampBoxPixels(a.target_box, W, H);
    const green = [34, 197, 94, 245];
    fillRect(x, y, w, h, [34, 197, 94, 34]);
    drawSegment(x, y, x + w, y, strokeRadius, green, true);
    drawSegment(x + w, y, x + w, y + h, strokeRadius, green, true);
    drawSegment(x + w, y + h, x, y + h, strokeRadius, green, true);
    drawSegment(x, y + h, x, y, strokeRadius, green, true);
    if (a.box && typeof a.box === 'object') {
      const src = clampBoxPixels(a.box, W, H);
      drawArrowVec(src.x + src.w / 2, src.y + src.h / 2, x + w / 2, y + h / 2, strokeRadius, green, true);
    }
  }

  if (a.arrow && typeof a.arrow === 'object') {
    drawArrowVec(
      Number(a.arrow.x1) * W,
      Number(a.arrow.y1) * H,
      Number(a.arrow.x2) * W,
      Number(a.arrow.y2) * H,
      Math.max(2, Math.round(strokeRadius * 1.1)),
      [239, 68, 68, 245],
      false
    );
  }

  if (Array.isArray(a.strokes) && a.strokes.length) {
    for (const s of a.strokes) {
      if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
      const rgba = parseHexRgba(s.color, 242);
      const rad = Math.max(2, Math.round((Number(s.width) || 3) * (Math.min(W, H) / 720)));
      for (let i = 1; i < s.points.length; i++) {
        drawSegment(
          Number(s.points[i - 1].x) * W,
          Number(s.points[i - 1].y) * H,
          Number(s.points[i].x) * W,
          Number(s.points[i].y) * H,
          rad,
          rgba,
          false
        );
      }
    }
  }

  return buf;
}

// Compact 5x7 pixel font for pure-Node frame badges (zero FFmpeg drawtext/libfreetype dependency)
const PIXEL_FONT_5X7 = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function renderFilmstripLabelsRgba(labels, tileW, tileH) {
  const count = labels.length;
  const W = tileW * count;
  const H = tileH;
  const buf = Buffer.alloc(W * H * 4);
  const scale = tileW >= 260 ? 2 : 1;
  const setPx = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const idx = (y * W + x) * 4;
    buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b; buf[idx + 3] = a;
  };
  for (let i = 0; i < count; i++) {
    const ox = i * tileW;
    if (i > 0) {
      for (let y = 0; y < H; y++) setPx(ox, y, 255, 255, 255, 110);
    }
    const text = String(labels[i] || '').toUpperCase();
    const charW = 6 * scale;
    const padX = 5 * scale;
    const padY = 4 * scale;
    const bw = Math.min(tileW - 8, text.length * charW + padX * 2);
    const bh = 7 * scale + padY * 2;
    const bx = ox + 6;
    const by = 6;
    for (let y = by; y < by + bh; y++) {
      for (let x = bx; x < bx + bw; x++) setPx(x, y, 9, 11, 16, 210);
    }
    for (let c = 0; c < text.length; c++) {
      const glyph = PIXEL_FONT_5X7[text[c]] || PIXEL_FONT_5X7[' '];
      const gx = bx + padX + c * charW;
      const gy = by + padY;
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row][col] !== '1') continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) setPx(gx + col * scale + sx, gy + row * scale + sy, 248, 250, 252, 255);
          }
        }
      }
    }
  }
  return buf;
}

/**
 * Pure-Node inside-box vs outside-box pixel change measurement between two equal-sized rgb24 frames.
 * Lets coding/video agents verify an edit stayed localized inside the user's red box.
 */
export function computeBoxDiffMetrics(beforeRgb, afterRgb, width, height, box) {
  if (!beforeRgb || !afterRgb || !box || !(width > 0) || !(height > 0)) return null;
  const expected = width * height * 3;
  if (beforeRgb.length < expected || afterRgb.length < expected) return null;
  const { x: bx, y: by, w: bw, h: bh } = clampBoxPixels(box, width, height);
  const bx2 = bx + bw;
  const by2 = by + bh;
  const PIXEL_DIFF_THRESHOLD = 18; // mean abs RGB delta (>18 ignores minor codec/compression noise)
  let inChanged = 0, inTotal = 0, outChanged = 0, outTotal = 0;
  for (let y = 0; y < height; y++) {
    const inY = y >= by && y < by2;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const d =
        (Math.abs(beforeRgb[idx] - afterRgb[idx]) +
          Math.abs(beforeRgb[idx + 1] - afterRgb[idx + 1]) +
          Math.abs(beforeRgb[idx + 2] - afterRgb[idx + 2])) /
        3;
      const changed = d >= PIXEL_DIFF_THRESHOLD;
      if (inY && x >= bx && x < bx2) {
        inTotal++;
        if (changed) inChanged++;
      } else {
        outTotal++;
        if (changed) outChanged++;
      }
    }
  }
  const boxChangePct = inTotal > 0 ? Math.round((inChanged / inTotal) * 1000) / 10 : 0;
  const outsideChangePct = outTotal > 0 ? Math.round((outChanged / outTotal) * 1000) / 10 : 0;
  return {
    box_change_pct: boxChangePct,
    outside_change_pct: outsideChangePct,
    unintended_outside_change: outsideChangePct >= 3.0 && outsideChangePct > boxChangePct * 0.4,
  };
}

async function runFfmpegOverlayExtract(ffmpegBin, seekArgs, videoPath, overlayRgba, width, height, outFile, { scaleBase = false } = {}) {
  const baseChain = scaleBase
    ? `[0:v]scale=${width}:${height},setsar=1,setpts=PTS-STARTPTS[base]`
    : '[0:v]setsar=1,setpts=PTS-STARTPTS[base]';
  return await new Promise((resolveDone, rejectDone) => {
    const child = spawn(
      ffmpegBin,
      [
        '-y',
        ...seekArgs,
        '-i',
        videoPath,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-s',
        `${width}x${height}`,
        '-i',
        'pipe:0',
        '-filter_complex',
        `${baseChain};[1:v]setpts=PTS-STARTPTS[ov];[base][ov]overlay=0:0:eof_action=pass[out]`,
        '-map',
        '[out]',
        '-frames:v',
        '1',
        outFile,
      ],
      { env: AUGMENTED_ENV, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
    );
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 60000);
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveDone();
      else rejectDone(new Error(stderr.trim() || `ffmpeg exited ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(overlayRgba);
  });
}

const FRAME_EXTRACT_CONCURRENCY = 4;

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

async function extractOneFrame(
  ffmpegBin,
  meta,
  videoPath,
  outDir,
  a,
  i,
  { referenceVideoPath = null, timeOffsetSec = 0, maxWidth = 1280 } = {}
) {
  const t = Number(a.time) || 0;
  const frame = Math.trunc(Number(a.frame) || 0);
  const safeId = String(a.id).replace(/[^A-Za-z0-9_-]/g, '_');
  const prefix = `${String(i + 1).padStart(2, '0')}_f${String(frame).padStart(6, '0')}_${safeId}`;
  const outFile = join(outDir, `${prefix}.png`);
  if (existsSync(outFile)) {
    try { unlinkSync(outFile); } catch {}
  }

  const safeFps = Math.max(meta.fps || 30, 1.0);
  const clampSeek = (rawSec, dur) => {
    let s = Math.max(0.0, rawSec);
    if (dur > 0) s = Math.max(0.0, Math.min(s, Math.max(0.0, dur - 0.85 / safeFps)));
    return s;
  };
  const nominalT = frame / safeFps;
  const alignedT = Math.abs(t - nominalT) < 1.1 / safeFps ? nominalT : t;
  const seekT = clampSeek(alignedT - 0.15 / safeFps, meta.duration);

  // Downscale oversized overview frames (e.g. 1080p/4K -> 1280px wide) to cut vision tokens;
  // 1:1 native-pixel crop_path below always extracts from the unscaled source video.
  const capW = maxWidth === null || maxWidth === undefined ? 1280 : Number(maxWidth);
  const shouldScale = Number.isFinite(capW) && capW > 0 && meta.width > capW;
  const outW = shouldScale ? Math.max(64, Math.floor(capW / 2) * 2) : meta.width;
  const outH = shouldScale ? Math.max(64, Math.round((outW * meta.height) / Math.max(meta.width, 1) / 2) * 2) : meta.height;

  const needsRichOverlay = Boolean(a.target_box || (Array.isArray(a.strokes) && a.strokes.length));
  const overlayRgba = needsRichOverlay ? renderAnnotationOverlayRgba(a, outW, outH) : null;
  const vfParts = needsRichOverlay
    ? []
    : [...(shouldScale ? [`scale=${outW}:${outH},setsar=1`] : ['setsar=1']), ...annotationVisualFilters(a, outW, outH)];
  const vfArgs = vfParts.length ? ['-vf', vfParts.join(',')] : [];
  const opts = { env: AUGMENTED_ENV, timeout: 60000 };

  try {
    if (overlayRgba) {
      await runFfmpegOverlayExtract(ffmpegBin, ['-ss', seekT.toFixed(6)], videoPath, overlayRgba, outW, outH, outFile, { scaleBase: shouldScale });
    } else {
      await execFileAsync(ffmpegBin, ['-y', '-ss', seekT.toFixed(6), '-i', videoPath, '-frames:v', '1', ...vfArgs, outFile], opts);
    }
  } catch {}

  const st = safeRegularFileStat(outFile);
  let usedEofFallback = false;
  if (!st || st.size === 0) {
    try {
      usedEofFallback = true;
      if (overlayRgba) {
        await runFfmpegOverlayExtract(ffmpegBin, ['-sseof', '-0.05'], videoPath, overlayRgba, outW, outH, outFile, { scaleBase: shouldScale });
      } else {
        await execFileAsync(ffmpegBin, ['-y', '-sseof', '-0.05', '-i', videoPath, '-frames:v', '1', ...vfArgs, outFile], opts);
      }
    } catch (err) {
      throw new Error(`ffmpeg frame extract failed for ${a.id}: ${String(err?.stderr || err?.message || err).trim()}`);
    }
  }

  const finalSt = safeRegularFileStat(outFile);
  if (!finalSt || finalSt.size === 0) {
    throw new Error(`ffmpeg frame extract produced empty file for ${a.id}`);
  }

  const warnings = [];

  // 1:1 native-pixel un-tinted ROI crop when a sub-screen box is marked (lets VLM read tiny text/edges clearly)
  let cropPath = null;
  if (a.box && meta.width >= 64 && meta.height >= 64 && a.box.w * a.box.h < 0.8) {
    const padX = Math.max(24, Math.round(a.box.w * meta.width * 0.35));
    const padY = Math.max(24, Math.round(a.box.h * meta.height * 0.35));
    const bx = Math.round(a.box.x * meta.width);
    const by = Math.round(a.box.y * meta.height);
    const bw = Math.round(a.box.w * meta.width);
    const bh = Math.round(a.box.h * meta.height);
    const cx = Math.max(0, bx - padX) & ~1;
    const cy = Math.max(0, by - padY) & ~1;
    const cw = Math.max(32, Math.min(meta.width - cx, bw + padX * 2) & ~1);
    const ch = Math.max(32, Math.min(meta.height - cy, bh + padY * 2) & ~1);
    const cand = join(outDir, `${prefix}_crop.png`);
    const seekArgs = usedEofFallback ? ['-sseof', '-0.05'] : ['-ss', seekT.toFixed(6)];
    try {
      await execFileAsync(ffmpegBin, ['-y', ...seekArgs, '-i', videoPath, '-frames:v', '1', '-vf', `crop=${cw}:${ch}:${cx}:${cy}`, cand], opts);
      if (safeRegularFileStat(cand)?.size > 0) cropPath = cand;
    } catch {
      warnings.push('crop_failed');
    }
  }

  // 4-frame horizontal motion filmstrip with PTS normalization (prevents black framesync tiles)
  // and pure-Node frame-number badges when an In/Out time span is annotated.
  let filmstripPath = null;
  let filmstripFrames = null;
  const endT = Number(a.end_time) || 0;
  if (endT > t + 0.08 && meta.width >= 32) {
    const span = endT - t;
    const samples = [t, t + span / 3, t + (2 * span) / 3, endT].map((s) => clampSeek(s, meta.duration));
    const sampleFrames = samples.map((s) => Math.max(0, Math.floor(s * meta.fps + 1e-4)));
    const tileW = Math.max(120, Math.min(420, Math.trunc(meta.width / 2) * 2));
    const tileH = Math.max(68, Math.round(((tileW * meta.height) / meta.width) / 2) * 2);
    const cand = join(outDir, `${prefix}_strip.png`);
    const labelRaw = join(outDir, `.va_strip_lbl_${process.pid}_${Date.now()}_${prefix}.rgba`);
    const inArgs = samples.flatMap((s) => ['-ss', s.toFixed(6), '-i', videoPath]);
    const labels = sampleFrames.map((f, idx) => `F${f} ${samples[idx].toFixed(1)}`);
    const fc =
      `[0:v]scale=${tileW}:${tileH},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[v0];` +
      `[1:v]scale=${tileW}:${tileH},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[v1];` +
      `[2:v]scale=${tileW}:${tileH},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[v2];` +
      `[3:v]scale=${tileW}:${tileH},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[v3];` +
      `[v0][v1][v2][v3]hstack=inputs=4[strip];` +
      `[strip][4:v]overlay=0:0:format=auto`;
    try {
      writeFileSync(labelRaw, renderFilmstripLabelsRgba(labels, tileW, tileH));
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          ...inArgs,
          '-f', 'rawvideo',
          '-pix_fmt', 'rgba',
          '-s', `${tileW * 4}x${tileH}`,
          '-i', labelRaw,
          '-filter_complex', fc,
          '-frames:v', '1',
          cand,
        ],
        opts
      );
      if (safeRegularFileStat(cand)?.size > 0) {
        filmstripPath = cand;
        filmstripFrames = sampleFrames;
      }
    } catch {
      warnings.push('filmstrip_failed');
    } finally {
      try { unlinkSync(labelRaw); } catch {}
    }
  }

  // 3-frame horizontal span strip (start | mid | end) when an annotation spans > 0.05 s
  let spanStripPath = null;
  const rawEndTime = Number(a.end_time);
  if (
    a.end_time !== null &&
    a.end_time !== undefined &&
    Number.isFinite(rawEndTime) &&
    rawEndTime > t + 0.05 &&
    meta.width >= 32 &&
    meta.height >= 32
  ) {
    const startSec = clampSeek(t, meta.duration);
    const midSec = clampSeek((t + rawEndTime) / 2, meta.duration);
    const endSec = clampSeek(Math.max(t, rawEndTime - 1 / safeFps), meta.duration);
    const tw = Math.max(120, Math.min(480, Math.trunc(meta.width / 2) * 2));
    const th = Math.max(68, Math.round(((tw * meta.height) / meta.width) / 2) * 2);
    const cand = join(outDir, `${prefix}_span_strip.png`);
    const fc =
      `[0:v]scale=${tw}:${th},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[s0];` +
      `[1:v]scale=${tw}:${th},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[s1];` +
      `[2:v]scale=${tw}:${th},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[s2];` +
      `[s0][s1][s2]hstack=inputs=3`;
    try {
      await execFileAsync(
        ffmpegBin,
        [
          '-y',
          '-ss', startSec.toFixed(6), '-i', videoPath,
          '-ss', midSec.toFixed(6), '-i', videoPath,
          '-ss', endSec.toFixed(6), '-i', videoPath,
          '-filter_complex', fc,
          '-frames:v', '1',
          cand,
        ],
        opts
      );
      if (safeRegularFileStat(cand)?.size > 0) {
        spanStripPath = cand;
      }
    } catch {
      warnings.push('span_strip_failed');
    }
  }

  // BEFORE | AFTER | 4x PIXEL DIFF 3-panel self-verification strip when comparing against previous revision
  let diffPath = null;
  let diffMetrics = null;
  if (referenceVideoPath && safeRegularFileStat(referenceVideoPath) && meta.width >= 32 && meta.height >= 32) {
    const refSeek = Math.max(0, seekT - (Number(timeOffsetSec) || 0));
    const tw = Math.max(120, Math.min(480, Math.trunc(meta.width / 2) * 2));
    const th = Math.max(68, Math.round(((tw * meta.height) / meta.width) / 2) * 2);
    const cand = join(outDir, `${prefix}_diff.png`);
    const fc =
      `[0:v]scale=${tw}:${th},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24,split[a1][a2];` +
      `[1:v]scale=${tw}:${th},trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24,split[b1][b2];` +
      `[a1][b1]blend=all_mode=difference,lutrgb=r='min(255\\,val*4)':g='min(255\\,val*4)':b='min(255\\,val*4)'[d];` +
      `[a2][b2][d]hstack=inputs=3`;
    try {
      await execFileAsync(
        ffmpegBin,
        ['-y', '-ss', refSeek.toFixed(6), '-i', referenceVideoPath, '-ss', seekT.toFixed(6), '-i', videoPath, '-filter_complex', fc, '-frames:v', '1', cand],
        opts
      );
      if (safeRegularFileStat(cand)?.size > 0) {
        diffPath = cand;
        // Measure inside-box vs outside-box pixel change when a box is marked so AI catches unintended side effects
        if (a.box && typeof a.box === 'object') {
          try {
            const rawOpts = { ...opts, encoding: 'buffer', maxBuffer: tw * th * 3 * 4 + 65536 };
            const [bRes, aRes] = await Promise.all([
              execFileAsync(ffmpegBin, ['-v', 'error', '-ss', refSeek.toFixed(6), '-i', referenceVideoPath, '-frames:v', '1', '-vf', `scale=${tw}:${th}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], rawOpts),
              execFileAsync(ffmpegBin, ['-v', 'error', '-ss', seekT.toFixed(6), '-i', videoPath, '-frames:v', '1', '-vf', `scale=${tw}:${th}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], rawOpts),
            ]);
            diffMetrics = computeBoxDiffMetrics(bRes.stdout, aRes.stdout, tw, th, a.box);
          } catch {}
        }
      }
    } catch {
      warnings.push('diff_failed');
    }
  }

  const moveDelta = computeMoveDelta(a.box, a.target_box, meta.width, meta.height);
  let refImagePath = null;
  if (a.ref_image) {
    try {
      const candRef = isAbsolute(a.ref_image) ? resolve(a.ref_image) : resolve(dirname(videoPath), a.ref_image);
      if (safeRegularFileStat(candRef)) refImagePath = candRef;
    } catch {}
  }

  return {
    annotation_id: a.id,
    time: t,
    timecode: formatTimecode(t),
    frame,
    status: a.status || 'open',
    text: a.text || '',
    box: a.box ?? null,
    target_box: a.target_box ?? null,
    ...(moveDelta ? { move_delta: moveDelta } : {}),
    arrow: a.arrow ?? null,
    ...(Array.isArray(a.strokes) && a.strokes.length ? { strokes_count: a.strokes.length } : {}),
    ...(a.color_sample ? { color_sample: a.color_sample } : {}),
    ...(refImagePath ? { reference_image_path: refImagePath } : {}),
    image_path: outFile,
    image_dimensions: { width: outW, height: outH },
    ...(cropPath ? { crop_path: cropPath } : {}),
    ...(filmstripPath ? { filmstrip_path: filmstripPath } : {}),
    ...(filmstripFrames ? { filmstrip_frames: filmstripFrames } : {}),
    ...(spanStripPath ? { span_strip_path: spanStripPath } : {}),
    ...(diffPath ? { diff_path: diffPath } : {}),
    ...(diffMetrics ? { diff_metrics: diffMetrics } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

export async function extractAnnotationFrames(
  rawMeta,
  annotations,
  {
    outputDir = null,
    annotationIds = null,
    allowExternalOutput = false,
    referenceVideoPath = null,
    timeOffsetSec = 0,
    maxWidth = 1280,
  } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = await requireFfmpeg();
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const outDir = resolveOutputPath(outputDir, parentDir, allowExternalOutput, join(parentDir, `.${stem}_annotated_frames`));
  mkdirSync(outDir, { recursive: true });

  let selected = annotations;
  if (Array.isArray(annotationIds) && annotationIds.length > 0) {
    const idSet = new Set(annotationIds);
    selected = annotations.filter((a) => idSet.has(a.id));
  }

  return await mapBounded(selected, FRAME_EXTRACT_CONCURRENCY, (a, i) =>
    extractOneFrame(ffmpegBin, meta, videoPath, outDir, a, i, { referenceVideoPath, timeOffsetSec, maxWidth })
  );
}

/** Burn overlays into outMp4 and write its sibling .srt. outMp4 must already be resolved/confined. */
async function burnMp4(ffmpegBin, meta, videoPath, annotations, outMp4) {
  if (extname(outMp4).toLowerCase() !== '.mp4') {
    throw new Error(`Burned video output_path must end with '.mp4': ${outMp4}`);
  }
  const srtPath = join(dirname(outMp4), `${basename(outMp4, extname(outMp4))}.srt`);
  if (outMp4 === videoPath || srtPath === videoPath) {
    throw new Error('Refusing to overwrite the source video file in-place.');
  }

  const filters = [];
  for (const a of annotations) {
    if (meta.width < 2 || meta.height < 2) continue;
    if (!a.box && !a.target_box && !a.arrow) continue;
    const [start, end] = annotationSpan(a, meta.duration);
    const enable = `between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})`;
    filters.push(...annotationVisualFilters(a, meta.width, meta.height, enable));
  }

  const vidExt = extname(videoPath).toLowerCase();
  const canStreamCopy =
    filters.length === 0 && (vidExt === '.mp4' || vidExt === '.m4v') && (meta.codec === 'h264' || meta.codec === 'hevc');

  let filterTmpPath = null;
  try {
    const args = ['-y', '-i', videoPath];
    if (canStreamCopy) {
      args.push('-c', 'copy', '-movflags', '+faststart');
    } else {
      const fullFilters = [...filters, 'pad=ceil(iw/2)*2:ceil(ih/2)*2'];
      const filterStr = fullFilters.join(',');
      const vfFlag = await resolveFilterFileFlag(ffmpegBin);
      const audioArgs = meta.has_audio ? ['-c:a', 'aac'] : ['-an'];
      if (vfFlag === '-vf') {
        args.push('-vf', filterStr);
      } else {
        filterTmpPath = join(tmpdir(), `.va_vf_${process.pid}_${randomBytes(4).toString('hex')}.txt`);
        writeFileSync(filterTmpPath, filterStr, 'utf-8');
        args.push(vfFlag, filterTmpPath);
      }
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'fast');
      args.push('-movflags', '+faststart', ...audioArgs);
    }
    args.push(outMp4);
    await execFileAsync(ffmpegBin, args, { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 540000 });
  } catch (err) {
    throw new Error(`ffmpeg burned export failed: ${String(err?.stderr || err?.message || err).trim()}`);
  } finally {
    if (filterTmpPath && existsSync(filterTmpPath)) {
      try { unlinkSync(filterTmpPath); } catch {}
    }
  }

  atomicWriteText(srtPath, renderSrt(meta, annotations));
  return { outMp4, srtPath };
}

export async function exportBurnedMp4(
  rawMeta,
  annotations,
  { outputPath = null, allowExternalOutput = false } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = await requireFfmpeg();
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const outMp4 = resolveOutputPath(outputPath, parentDir, allowExternalOutput, join(parentDir, `${stem}_annotated.mp4`));
  return await burnMp4(ffmpegBin, meta, videoPath, annotations, outMp4);
}

export const EXPORT_FORMATS = Object.freeze(['markdown', 'srt', 'edl', 'fcpxml', 'html', 'burned_mp4']);

const HTML_THUMB_MAX_WIDTH = 960;

/** Re-encode an extracted PNG as a compact JPEG data URI (falls back to the raw PNG bytes). */
async function imageFileToDataUri(ffmpegBin, filePath, maxWidth = HTML_THUMB_MAX_WIDTH) {
  if (!filePath || !safeRegularFileStat(filePath)) return '';
  try {
    const { stdout } = await execFileAsync(
      ffmpegBin,
      [
        '-v', 'error', '-i', filePath,
        '-vf', `scale='trunc(min(iw,${maxWidth})/2)*2':-2,format=yuvj420p`,
        '-frames:v', '1', '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', '-',
      ],
      { env: AUGMENTED_ENV, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 30000 }
    );
    if (stdout?.length > 2 && stdout[0] === 0xff && stdout[1] === 0xd8) {
      return `data:image/jpeg;base64,${stdout.toString('base64')}`;
    }
  } catch {}
  try {
    return `data:image/png;base64,${readFileSync(filePath).toString('base64')}`;
  } catch {
    return '';
  }
}

/**
 * Extract + embed base64 keyframes for the HTML report. Never throws: missing FFmpeg, 0 annotations,
 * or per-frame failures degrade to text/metadata-only cards. Actionable (open / needs_review) notes
 * are embedded first; capped by HTML_REPORT_LIMITS (frames + total bytes).
 */
async function buildHtmlReportFrames(
  meta,
  videoPath,
  annotations,
  {
    referenceVideoPath = null,
    maxFrames = HTML_REPORT_LIMITS.maxEmbeddedFrames,
    maxBytes = HTML_REPORT_LIMITS.maxEmbeddedBytes,
  } = {}
) {
  const warnings = [];
  if (!annotations.length || !(maxFrames > 0)) return { frames: [], warnings };
  const rank = (a) => (a.status === 'resolved' ? 1 : 0);
  const picked = annotations
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .slice(0, maxFrames)
    .sort((x, y) => x.i - y.i);
  if (annotations.length > picked.length) warnings.push(`frames_capped_at_${picked.length}`);

  let ffmpegBin;
  try {
    ffmpegBin = await requireFfmpeg();
  } catch (err) {
    warnings.push(`frame_extraction_skipped: ${String(err?.message || err).split('\n')[0]}`);
    return { frames: [], warnings };
  }

  let tmpDir = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), '.va_html_report_'));
    const extracted = await mapBounded(picked, FRAME_EXTRACT_CONCURRENCY, async ({ a, i }) => {
      try {
        return await extractOneFrame(ffmpegBin, meta, videoPath, tmpDir, a, i, {
          referenceVideoPath,
          maxWidth: HTML_THUMB_MAX_WIDTH,
        });
      } catch (err) {
        warnings.push(`frame_failed_${a.id}: ${String(err?.message || err).split('\n')[0].slice(0, 160)}`);
        return null;
      }
    });
    let budget = maxBytes;
    const frames = [];
    let budgetHit = false;
    const take = async (path, maxW) => {
      if (!path || budget <= 0) return '';
      const uri = await imageFileToDataUri(ffmpegBin, path, maxW);
      if (!uri) return '';
      if (uri.length > budget) {
        budgetHit = true;
        return '';
      }
      budget -= uri.length;
      return uri;
    };
    // Main keyframes first (one per note), then optional crops / filmstrips / diff strips while budget remains.
    for (const f of extracted) {
      if (!f) continue;
      frames.push({
        annotation_id: f.annotation_id,
        image_data_uri: await take(f.image_path, HTML_THUMB_MAX_WIDTH),
        ...(f.diff_metrics ? { diff_metrics: f.diff_metrics } : {}),
        _src: f,
      });
    }
    for (const fr of frames) {
      const f = fr._src;
      delete fr._src;
      const crop = await take(f.crop_path, 640);
      if (crop) fr.crop_data_uri = crop;
      const strip = await take(f.filmstrip_path, 1280);
      if (strip) fr.filmstrip_data_uri = strip;
      const diff = await take(f.diff_path, 1280);
      if (diff) fr.diff_data_uri = diff;
    }
    if (budgetHit) warnings.push(`embed_budget_reached_${maxBytes}_bytes`);
    return { frames, warnings };
  } catch (err) {
    warnings.push(`frame_extraction_failed: ${String(err?.message || err).split('\n')[0]}`);
    return { frames: [], warnings };
  } finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export async function exportAnnotations(
  rawMeta,
  annotations,
  fmt,
  {
    outputPath = null,
    allowExternalOutput = false,
    embedFrames = true,
    referenceVideoPath = null,
    qcReport = null,
    diffSummary = null,
  } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const { videoPath, parentDir, stem } = videoLocation(meta);
  const fmtNorm = String(fmt || '').trim().toLowerCase();

  const resolveTarget = (defaultName, allowedExts) => {
    const target = resolveOutputPath(outputPath, parentDir, allowExternalOutput, join(parentDir, defaultName));
    if (target === videoPath) throw new Error('Refusing to overwrite the source video file.');
    const ext = extname(target).toLowerCase();
    if (!allowedExts.includes(ext)) {
      throw new Error(`Output path extension must be one of ${allowedExts.join(', ')}: ${target}`);
    }
    return target;
  };

  if (fmtNorm === 'md' || fmtNorm === 'markdown') {
    const target = resolveTarget(`${stem}_annotations.md`, ['.md', '.markdown']);
    atomicWriteText(target, renderMarkdown(meta, annotations));
    return { format: 'markdown', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'srt') {
    const target = resolveTarget(`${stem}_annotations.srt`, ['.srt']);
    atomicWriteText(target, renderSrt(meta, annotations));
    return { format: 'srt', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'edl') {
    const target = resolveTarget(`${stem}_markers.edl`, ['.edl']);
    atomicWriteText(target, renderEdl(meta, annotations));
    return { format: 'edl', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'fcpxml') {
    const target = resolveTarget(`${stem}_markers.fcpxml`, ['.fcpxml', '.xml']);
    atomicWriteText(target, renderFcpxml(meta, annotations));
    return { format: 'fcpxml', output_path: target, count: annotations.length };
  }
  if (fmtNorm === 'html' || fmtNorm === 'htm') {
    const target = resolveTarget(`${stem}.review.html`, ['.html', '.htm']);
    let refVideo = null;
    if (referenceVideoPath && safeRegularFileStat(referenceVideoPath)) {
      try {
        const realRef = realpathSync(resolve(expandTilde(referenceVideoPath)));
        if (realRef !== videoPath) refVideo = realRef;
      } catch {}
    }
    const { frames, warnings } = embedFrames
      ? await buildHtmlReportFrames(meta, videoPath, annotations, { referenceVideoPath: refVideo })
      : { frames: [], warnings: [] };
    const html = renderHtmlReport(meta, annotations, {
      extractedFrames: frames,
      diffSummary,
      qcReport,
      videoName: meta.name,
    });
    atomicWriteText(target, html);
    return {
      format: 'html',
      output_path: target,
      count: annotations.length,
      embedded_frames: frames.filter((f) => f.image_data_uri).length,
      size_bytes: Buffer.byteLength(html, 'utf8'),
      ...(refVideo ? { compared_against: refVideo } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  if (fmtNorm === 'burned_mp4' || fmtNorm === 'mp4') {
    const target = resolveTarget(`${stem}_annotated.mp4`, ['.mp4']);
    // target is already resolved + confined above; skip exportBurnedMp4's second normalize/confine pass
    const { outMp4, srtPath } = await burnMp4(await requireFfmpeg(), meta, videoPath, annotations, target);
    return {
      format: 'burned_mp4',
      output_path: outMp4,
      sidecar_srt: srtPath,
      count: annotations.length,
    };
  }
  throw new Error(`Unsupported export format '${fmt}'. Expected: ${EXPORT_FORMATS.join(', ')}.`);
}
