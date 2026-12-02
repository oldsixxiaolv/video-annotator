/**
 * Export video annotations to Markdown, SRT, annotated keyframe PNGs (red boxes + directional arrows),
 * and burned-in H.264 MP4 — pure Node.js + FFmpeg, zero external dependencies.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteText, AUGMENTED_ENV, expandTilde, safeRegularFileStat, whichBin } from './fs_atomic.mjs';
import { normalizeVideoMetadata } from './probe.mjs';

const execFileAsync = promisify(execFile);
const FILTER_FLAG_CACHE = new Map();

function splitTimeMs(seconds) {
  const totalMs = Math.round(Math.max(0.0, Number(seconds) || 0.0) * 1000.0);
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const totalM = Math.floor(totalS / 60);
  const m = totalM % 60;
  const h = Math.floor(totalM / 60);
  return [h, m, s, ms];
}

export function formatTimecode(seconds) {
  const [h, m, s, ms] = splitTimeMs(seconds);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  if (h > 0) return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
  return `${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
}

export function formatSrtTime(seconds) {
  const [h, m, s, ms] = splitTimeMs(seconds);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

function collapseSrtText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

export function confineToParent(targetPath, baseDir) {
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
  }
  const resolvedTarget = existsSync(rawTarget)
    ? realpathSync(rawTarget)
    : join(resolvedParent, basename(rawTarget));

  if (resolvedTarget === resolvedBase) {
    throw new Error(`Output path must be a file inside ${resolvedBase}, not the directory itself.`);
  }
  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || rel.includes(`${sep}..`)) {
    throw new Error(`Output path must stay inside the video directory (${resolvedBase}): ${resolvedTarget}`);
  }
  return resolvedTarget;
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
    const start = Number(a.time) || 0;
    let end = a.end_time ? Number(a.end_time) : Math.min(meta.duration || start + 2.5, start + 2.5);
    if (end <= start) end = start + 0.5;
    const statusPrefix = a.status === 'resolved' ? '[已解决] ' : '';
    const tag = collapseSrtText(a.tag || '');
    const tagPrefix = tag ? `[${tag}] ` : '';
    const body = collapseSrtText(a.text || '');
    const text = `${statusPrefix}${tagPrefix}${body}`.trim() || '(empty)';
    return `${i + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}\n`;
  });
  return blocks.join('\n');
}

function requireFfmpeg() {
  const bin = whichBin('ffmpeg');
  if (!bin) throw new Error('ffmpeg not found in PATH. Please install ffmpeg.');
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
    out.push(...boxToDrawboxFilters(a.box, width, height, enable));
  }
  if (a.arrow && typeof a.arrow === 'object') {
    out.push(...arrowToDrawboxFilters(a.arrow, width, height, enable));
  }
  return out;
}

export async function extractAnnotationFrames(
  rawMeta,
  annotations,
  { outputDir = null, annotationIds = null, allowExternalOutput = false } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = requireFfmpeg();
  const videoPath = realpathSync(resolve(expandTilde(meta.path)));
  const parentDir = dirname(videoPath);
  const stem = basename(videoPath, extname(videoPath));

  const outDir = outputDir
    ? allowExternalOutput
      ? resolve(expandTilde(outputDir))
      : confineToParent(outputDir, parentDir)
    : join(parentDir, `.${stem}_annotated_frames`);
  mkdirSync(outDir, { recursive: true });

  let selected = annotations;
  if (Array.isArray(annotationIds) && annotationIds.length > 0) {
    const idSet = new Set(annotationIds);
    selected = annotations.filter((a) => idSet.has(a.id));
  }

  const results = [];
  for (let i = 0; i < selected.length; i++) {
    const a = selected[i];
    const t = Number(a.time) || 0;
    const frame = Math.trunc(Number(a.frame) || 0);
    const safeId = String(a.id).replace(/[^A-Za-z0-9_-]/g, '_');
    const outFile = join(
      outDir,
      `${String(i + 1).padStart(2, '0')}_f${String(frame).padStart(6, '0')}_${safeId}.png`
    );
    if (existsSync(outFile)) {
      try { unlinkSync(outFile); } catch {}
    }

    let seekT = Math.max(0.0, t);
    if (meta.duration > 0) {
      seekT = Math.max(0.0, Math.min(seekT, Math.max(0.0, meta.duration - 1.25 / Math.max(meta.fps, 1.0))));
    }
    const vfParts = annotationVisualFilters(a, meta.width, meta.height);
    const vfArgs = vfParts.length ? ['-vf', vfParts.join(',')] : [];

    try {
      await execFileAsync(
        ffmpegBin,
        ['-y', '-ss', seekT.toFixed(6), '-i', videoPath, '-frames:v', '1', ...vfArgs, outFile],
        { env: AUGMENTED_ENV, timeout: 60000 }
      );
    } catch {}

    const st = safeRegularFileStat(outFile);
    if (!st || st.size === 0) {
      try {
        await execFileAsync(
          ffmpegBin,
          ['-y', '-sseof', '-0.1', '-i', videoPath, '-frames:v', '1', ...vfArgs, outFile],
          { env: AUGMENTED_ENV, timeout: 60000 }
        );
      } catch (err) {
        throw new Error(`ffmpeg frame extract failed for ${a.id}: ${String(err?.stderr || err?.message || err).trim()}`);
      }
    }

    const finalSt = safeRegularFileStat(outFile);
    if (!finalSt || finalSt.size === 0) {
      throw new Error(`ffmpeg frame extract produced empty file for ${a.id}`);
    }

    results.push({
      annotation_id: a.id,
      time: t,
      timecode: formatTimecode(t),
      frame,
      status: a.status || 'open',
      text: a.text || '',
      box: a.box ?? null,
      arrow: a.arrow ?? null,
      image_path: outFile,
    });
  }
  return results;
}

export async function exportBurnedMp4(
  rawMeta,
  annotations,
  { outputPath = null, allowExternalOutput = false } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const ffmpegBin = requireFfmpeg();
  const videoPath = realpathSync(resolve(expandTilde(meta.path)));
  const parentDir = dirname(videoPath);
  const stem = basename(videoPath, extname(videoPath));

  const outMp4 = outputPath
    ? allowExternalOutput
      ? resolve(expandTilde(outputPath))
      : confineToParent(outputPath, parentDir)
    : join(parentDir, `${stem}_annotated.mp4`);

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
    if (!a.box && !a.arrow) continue;
    const start = Number(a.time) || 0;
    let end = a.end_time ? Number(a.end_time) : Math.min(meta.duration || start + 2.5, start + 2.5);
    if (end <= start) end = start + 0.5;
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
      filterTmpPath = join(tmpdir(), `.va_vf_${process.pid}_${randomBytes(4).toString('hex')}.txt`);
      writeFileSync(filterTmpPath, fullFilters.join(','), 'utf-8');
      const vfFlag = await resolveFilterFileFlag(ffmpegBin);
      const audioArgs = meta.has_audio ? ['-c:a', 'aac'] : ['-an'];
      args.push(
        vfFlag,
        filterTmpPath,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '18',
        '-preset',
        'fast',
        '-movflags',
        '+faststart',
        ...audioArgs
      );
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

export async function exportAnnotations(
  rawMeta,
  annotations,
  fmt,
  { outputPath = null, allowExternalOutput = false } = {}
) {
  const meta = normalizeVideoMetadata(rawMeta);
  const videoPath = realpathSync(resolve(expandTilde(meta.path)));
  const parentDir = dirname(videoPath);
  const stem = basename(videoPath, extname(videoPath));
  const fmtNorm = String(fmt || '').trim().toLowerCase();

  const resolveTarget = (defaultName, allowedExts) => {
    const target = outputPath
      ? allowExternalOutput
        ? resolve(expandTilde(outputPath))
        : confineToParent(outputPath, parentDir)
      : join(parentDir, defaultName);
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
  if (fmtNorm === 'burned_mp4' || fmtNorm === 'mp4') {
    const target = resolveTarget(`${stem}_annotated.mp4`, ['.mp4']);
    const { outMp4, srtPath } = await exportBurnedMp4(meta, annotations, {
      outputPath: target,
      allowExternalOutput,
    });
    return {
      format: 'burned_mp4',
      output_path: outMp4,
      sidecar_srt: srtPath,
      count: annotations.length,
    };
  }
  throw new Error(`Unsupported export format '${fmt}'. Expected: markdown, srt, burned_mp4.`);
}
