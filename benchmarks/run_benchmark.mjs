#!/usr/bin/env node
/**
 * Reproducible real-data benchmark for Video Annotator.
 *
 *   node benchmarks/run_benchmark.mjs            # human-readable tables
 *   node benchmarks/run_benchmark.mjs --json     # machine-readable JSON (everything measured)
 *   node benchmarks/run_benchmark.mjs --runs 5   # timed repetitions per scenario (median reported)
 *   node benchmarks/run_benchmark.mjs --keep     # keep the temp work dir for manual inspection
 *
 * Inputs: the bundled samples/demo-v1.mp4 + samples/demo-v2.mp4 (1280x720, 30 fps, 3 s) plus
 * fixtures synthesized on the fly with FFmpeg from those two files (CRF re-encodes, typo-sized
 * patches, a 60 s concatenation). Nothing is downloaded; every number is measured on this machine.
 *
 * A. Overview efficiency: naive 1-fps full-frame PNG dump vs inspectVideoFrames() contact sheet.
 * B. Visual regression: compareVideos() runtime, sheet bytes, regions, re-encode false positives
 *    vs localized-edit detection.
 * C. Targeted markup: extractAnnotationFrames() full frame + 1:1 native-pixel crop vs raw frame dumps.
 *
 * Vision-token estimates are formulas, not API calls (see estimateTokens*): stated in the output.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, arch, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { compareVideos, inspectVideoFrames } = await import(new URL('../lib/vision_core.mjs', import.meta.url).href);
const { extractAnnotationFrames } = await import(new URL('../lib/exporter.mjs', import.meta.url).href);
const { probeVideo } = await import(new URL('../lib/probe.mjs', import.meta.url).href);
const { resolveMediaBin } = await import(new URL('../lib/ffmpeg_installer.mjs', import.meta.url).href);

const { values: flags } = parseArgs({
  options: {
    json: { type: 'boolean', default: false },
    runs: { type: 'string', default: '3' },
    keep: { type: 'boolean', default: false },
  },
});
const RUNS = Math.max(1, Math.min(20, Math.trunc(Number(flags.runs) || 3)));
const log = (...a) => {
  if (!flags.json) console.log(...a);
};
const progress = (msg) => process.stderr.write(`[bench] ${msg}\n`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read width/height from a PNG (IHDR) or baseline/progressive JPEG (SOFn) header. */
export function imageSize(file) {
  const b = readFileSync(file);
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), format: 'png' };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), format: 'jpeg' };
      }
      i += 2 + len;
    }
  }
  throw new Error(`Unsupported image header: ${file}`);
}

/**
 * OpenAI GPT-4o / GPT-4.1 "detail: high" image estimate (OpenAI vision pricing docs):
 * fit inside 2048x2048, downscale so the shortest side is <= 768, then
 * tokens = 85 + 170 * ceil(w/512) * ceil(h/512).
 */
export function estimateTokensOpenAI(w, h) {
  let W = w;
  let H = h;
  const fit = Math.min(1, 2048 / Math.max(W, H));
  W *= fit;
  H *= fit;
  const short = Math.min(W, H);
  if (short > 768) {
    W *= 768 / short;
    H *= 768 / short;
  }
  return 85 + 170 * Math.ceil(Math.round(W) / 512) * Math.ceil(Math.round(H) / 512);
}

/**
 * Anthropic Claude estimate (Anthropic vision docs): images whose long edge exceeds 1568 px or
 * whose area exceeds ~1.15 MP are downscaled first; tokens ~= ceil(w * h / 750).
 */
export function estimateTokensAnthropic(w, h) {
  let W = w;
  let H = h;
  const edge = Math.min(1, 1568 / Math.max(W, H));
  W *= edge;
  H *= edge;
  const area = W * H;
  if (area > 1_150_000) {
    const s = Math.sqrt(1_150_000 / area);
    W *= s;
    H *= s;
  }
  return Math.ceil((Math.round(W) * Math.round(H)) / 750);
}

function summarizeImages(files) {
  let bytes = 0;
  let openai = 0;
  let anthropic = 0;
  const dims = new Set();
  for (const f of files) {
    const { width, height } = imageSize(f);
    bytes += statSync(f).size;
    openai += estimateTokensOpenAI(width, height);
    anthropic += estimateTokensAnthropic(width, height);
    dims.add(`${width}x${height}`);
  }
  return { images: files.length, total_bytes: bytes, dimensions: [...dims], tokens_openai_high: openai, tokens_anthropic: anthropic };
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function timed(fn, runs = RUNS) {
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    last = await fn(i);
    times.push(performance.now() - t0);
  }
  return { result: last, ms_median: Math.round(median(times)), ms_min: Math.round(Math.min(...times)), ms_runs: times.map((t) => Math.round(t)) };
}

function pct(a, b) {
  return b > 0 ? Math.round((1 - a / b) * 1000) / 10 : 0;
}

function boxesIntersect(a, b) {
  if (!a || !b) return false;
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function toPx(box, W, H) {
  if (!box) return null;
  return { x: Math.round(box.x * W), y: Math.round(box.y * H), w: Math.round(box.w * W), h: Math.round(box.h * H) };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ffmpeg = await resolveMediaBin('ffmpeg');
const work = mkdtempSync(join(tmpdir(), 'va-bench-'));
const fx = (name) => join(work, name);
const W = 1280;
const H = 720;

async function ff(args) {
  await execFileAsync(ffmpeg, ['-v', 'error', '-y', ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 300000 });
}
const X264 = ['-c:v', 'libx264', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-an'];

// Typo-sized edits painted with the local background colour (erasing part of one glyph),
// or a white bar (changing a digit), in source pixels on the 1280x720 frame.
const TYPO_EDITS = {
  'typo-headline': { box: { x: 540, y: 215, w: 18, h: 28 }, color: '0x0d1220', desc: 'erase part of the "s" in "APIs" (headline, 18x28 px)' },
  'typo-body': { box: { x: 166, y: 374, w: 10, h: 14 }, color: '0x0c0f19', desc: 'erase the "c" in "cold" (body copy, 10x14 px)' },
  'typo-button-1s': { box: { x: 205, y: 484, w: 6, h: 12 }, color: '0xffffff', desc: 'white bar over "30s" on the CTA, visible only 1.0-2.0 s (6x12 px)', enable: 'between(t,1,2)' },
};

async function buildFixtures() {
  progress(`work dir ${work}`);
  copyFileSync(join(REPO_ROOT, 'samples/demo-v1.mp4'), fx('demo-v1.mp4'));
  copyFileSync(join(REPO_ROOT, 'samples/demo-v2.mp4'), fx('demo-v2.mp4'));
  copyFileSync(fx('demo-v1.mp4'), fx('demo-v1-copy.mp4'));
  const jobs = [];
  for (const crf of [18, 23, 26, 28]) {
    jobs.push(ff(['-i', fx('demo-v1.mp4'), ...X264, '-crf', String(crf), fx(`demo-v1-crf${crf}.mp4`)]));
  }
  jobs.push(ff(['-i', fx('demo-v2.mp4'), ...X264, '-crf', '26', fx('demo-v2-crf26.mp4')]));
  for (const [name, e] of Object.entries(TYPO_EDITS)) {
    const en = e.enable ? `:enable='${e.enable}'` : '';
    const vf = `drawbox=x=${e.box.x}:y=${e.box.y}:w=${e.box.w}:h=${e.box.h}:color=${e.color}@1:t=fill${en}`;
    jobs.push(ff(['-i', fx('demo-v1.mp4'), '-vf', vf, ...X264, '-crf', '18', fx(`${name}.mp4`)]));
  }
  await Promise.all(jobs);
  // Re-encode of a typo clip (edit survives a lossy CRF 26 pass?)
  await ff(['-i', fx('typo-headline.mp4'), ...X264, '-crf', '26', fx('typo-headline-crf26.mp4')]);
  // 60 s synthetic long clip: v1/v2 alternating every 3 s (20 segments)
  const list = Array.from({ length: 20 }, (_, i) => `file '${fx(i % 2 ? 'demo-v2.mp4' : 'demo-v1.mp4')}'`).join('\n');
  writeFileSync(fx('concat.txt'), `${list}\n`);
  await ff(['-f', 'concat', '-safe', '0', '-i', fx('concat.txt'), ...X264, '-crf', '20', fx('long-60s.mp4')]);
}

// ---------------------------------------------------------------------------
// A. Overview efficiency
// ---------------------------------------------------------------------------

async function benchOverview(clip) {
  const meta = await probeVideo(fx(clip));
  const naiveDir = fx(`naive_${clip}`);
  const naive = await timed(async () => {
    rmSync(naiveDir, { recursive: true, force: true });
    mkdirSync(naiveDir, { recursive: true });
    await ff(['-i', fx(clip), '-vf', 'fps=1', join(naiveDir, 'frame_%04d.png')]);
    return readdirSync(naiveDir).filter((f) => f.endsWith('.png')).map((f) => join(naiveDir, f));
  });
  const smartDir = fx(`smart_${clip}`);
  mkdirSync(smartDir, { recursive: true });
  const smart = await timed(() => inspectVideoFrames(fx(clip), { outputDir: smartDir, allowExternalOutput: true }));
  const n = summarizeImages(naive.result);
  const s = summarizeImages([smart.result.contact_sheet_path]);
  return {
    clip,
    duration_sec: meta.duration,
    resolution: `${meta.width}x${meta.height}`,
    naive_1fps: { ...n, ms_median: naive.ms_median, ms_runs: naive.ms_runs },
    inspect_video_frames: {
      ...s,
      format: smart.result.contact_sheet_format,
      tiles: smart.result.tiles.length,
      scan: smart.result.scan || null,
      ms_median: smart.ms_median,
      ms_runs: smart.ms_runs,
    },
    reduction_pct: {
      images: pct(s.images, n.images),
      bytes: pct(s.total_bytes, n.total_bytes),
      tokens_openai_high: pct(s.tokens_openai_high, n.tokens_openai_high),
      tokens_anthropic: pct(s.tokens_anthropic, n.tokens_anthropic),
    },
  };
}

// ---------------------------------------------------------------------------
// B. Visual regression diff
// ---------------------------------------------------------------------------

const CHANGE_VERDICTS = new Set(['localized_change', 'widespread_change']);
const NO_CHANGE_VERDICTS = new Set(['identical', 'retime_only']);

const DIFF_PAIRS = [
  { kind: 'no_change', before: 'demo-v1.mp4', after: 'demo-v1-copy.mp4', desc: 'byte-identical copy' },
  { kind: 'no_change', before: 'demo-v1.mp4', after: 'demo-v1-crf18.mp4', desc: 'libx264 CRF 18 re-encode' },
  { kind: 'no_change', before: 'demo-v1.mp4', after: 'demo-v1-crf23.mp4', desc: 'libx264 CRF 23 re-encode' },
  { kind: 'no_change', before: 'demo-v1.mp4', after: 'demo-v1-crf26.mp4', desc: 'libx264 CRF 26 re-encode' },
  { kind: 'no_change', before: 'demo-v1.mp4', after: 'demo-v1-crf28.mp4', desc: 'libx264 CRF 28 re-encode' },
  { kind: 'no_change', before: 'demo-v2.mp4', after: 'demo-v2-crf26.mp4', desc: 'libx264 CRF 26 re-encode (v2)' },
  { kind: 'edit', before: 'demo-v1.mp4', after: 'demo-v2.mp4', desc: 'bundled v1 -> v2 (badge text + latency card)' },
  { kind: 'edit', before: 'demo-v1.mp4', after: 'demo-v2-crf26.mp4', desc: 'v1 -> v2 after CRF 26 re-encode' },
  ...Object.entries(TYPO_EDITS).map(([name, e]) => ({ kind: 'edit', before: 'demo-v1.mp4', after: `${name}.mp4`, desc: e.desc, injected: e.box })),
  { kind: 'edit', before: 'demo-v1.mp4', after: 'typo-headline-crf26.mp4', desc: 'headline typo after CRF 26 re-encode', injected: TYPO_EDITS['typo-headline'].box },
];

async function benchDiff(pair, idx) {
  const outDir = fx(`diff_${idx}`);
  mkdirSync(outDir, { recursive: true });
  const t = await timed(() =>
    compareVideos(fx(pair.before), fx(pair.after), { topK: 6, outputDir: outDir, allowExternalOutput: true })
  );
  const r = t.result;
  const regions = Math.max(0, ...(r.key_frames || []).map((k) => (Array.isArray(k.regions) ? k.regions.length : k.region_bbox ? 1 : 0)));
  const seg = r.changed_segments?.[0] || null;
  const injectedNorm = pair.injected
    ? { x: pair.injected.x / W, y: pair.injected.y / H, w: pair.injected.w / W, h: pair.injected.h / H }
    : null;
  const detected = CHANGE_VERDICTS.has(r.verdict);
  return {
    kind: pair.kind,
    before: pair.before,
    after: pair.after,
    desc: pair.desc,
    verdict: r.verdict,
    correct: pair.kind === 'edit' ? detected : NO_CHANGE_VERDICTS.has(r.verdict),
    ms_median: t.ms_median,
    ms_runs: t.ms_runs,
    scanned_frames: r.summary?.scanned_frames ?? 0,
    max_changed_pct: r.summary?.max_changed_pct ?? 0,
    max_worst_block_diff: r.summary?.max_worst_block_diff ?? 0,
    changed_segments: r.summary?.changed_segments_count ?? 0,
    changed_regions: regions,
    first_segment: seg ? { start: seg.start_timecode, end: seg.end_timecode, bbox_px: toPx(seg.region_bbox, W, H) } : null,
    ...(pair.injected
      ? { injected_px: pair.injected, injected_area_pct: Math.round(((pair.injected.w * pair.injected.h) / (W * H)) * 1e5) / 1e3, localized_on_injected_box: boxesIntersect(seg?.region_bbox, injectedNorm) }
      : {}),
    diff_sheet_bytes: r.diff_sheet_path ? statSync(r.diff_sheet_path).size : 0,
    diff_sheet_format: r.diff_sheet_format || null,
    diff_sheet_dims: r.diff_sheet_dimensions ? `${r.diff_sheet_dimensions.width}x${r.diff_sheet_dimensions.height}` : null,
  };
}

// ---------------------------------------------------------------------------
// C. Targeted markup precision
// ---------------------------------------------------------------------------

async function benchMarkup() {
  const meta = await probeVideo(fx('demo-v2.mp4'));
  // Reviewer marks the latency card (source px 780,345 420x170) at frame 30 (1.000 s).
  const card = { x: 780 / W, y: 345 / H, w: 420 / W, h: 170 / H };
  const annotation = { id: 'bench-card', time: 1.0, frame: 30, text: 'Latency card: check value', status: 'open', box: card };
  const outDir = fx('markup');
  mkdirSync(outDir, { recursive: true });
  const t = await timed(() =>
    extractAnnotationFrames(meta, [annotation], {
      outputDir: outDir,
      allowExternalOutput: true,
      referenceVideoPath: fx('demo-v1.mp4'),
    })
  );
  const f = t.result[0];
  const full = imageSize(f.image_path);
  const crop = f.crop_path ? imageSize(f.crop_path) : null;
  const diff = f.diff_path ? imageSize(f.diff_path) : null;
  const targetedFiles = [f.image_path, f.crop_path].filter(Boolean);
  const targeted = summarizeImages(targetedFiles);

  // Raw baselines: every native frame (what "just look at the video" means) and 1 fps.
  const allDir = fx('raw_all_frames');
  mkdirSync(allDir, { recursive: true });
  const rawAll = await timed(async () => {
    await ff(['-i', fx('demo-v2.mp4'), join(allDir, 'f_%04d.png')]);
    return readdirSync(allDir).map((x) => join(allDir, x));
  }, 1);
  const raw = summarizeImages(rawAll.result);
  const oneDir = fx('raw_1fps');
  mkdirSync(oneDir, { recursive: true });
  await ff(['-i', fx('demo-v2.mp4'), '-vf', 'fps=1', join(oneDir, 'f_%04d.png')]);
  const raw1 = summarizeImages(readdirSync(oneDir).map((x) => join(oneDir, x)));

  return {
    annotation_box_px: { x: 780, y: 345, w: 420, h: 170 },
    ms_median: t.ms_median,
    ms_runs: t.ms_runs,
    full_frame: { dims: `${full.width}x${full.height}`, bytes: statSync(f.image_path).size },
    native_crop: crop
      ? {
          dims: `${crop.width}x${crop.height}`,
          bytes: statSync(f.crop_path).size,
          scale: '1:1 source pixels',
          area_pct_of_frame: Math.round(((crop.width * crop.height) / (W * H)) * 1000) / 10,
          tokens_openai_high: estimateTokensOpenAI(crop.width, crop.height),
          tokens_anthropic: estimateTokensAnthropic(crop.width, crop.height),
        }
      : null,
    before_after_diff_strip: diff ? { dims: `${diff.width}x${diff.height}`, bytes: statSync(f.diff_path).size, metrics: f.diff_metrics || null } : null,
    targeted_total: targeted,
    raw_all_native_frames: raw,
    raw_1fps_frames: raw1,
    reduction_vs_all_frames_pct: { images: pct(targeted.images, raw.images), bytes: pct(targeted.total_bytes, raw.total_bytes), tokens_anthropic: pct(targeted.tokens_anthropic, raw.tokens_anthropic) },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function environment() {
  let ffv = '';
  try {
    const { stdout } = await execFileAsync(ffmpeg, ['-hide_banner', '-version']);
    ffv = stdout.split('\n')[0].trim();
  } catch {}
  return {
    date: new Date().toISOString(),
    node: process.version,
    ffmpeg: ffv,
    os: `${platform()} ${release()} ${arch()}`,
    cpu: cpus()[0]?.model || 'unknown',
    cpu_count: cpus().length,
    runs_per_scenario: RUNS,
  };
}

function fmtKB(n) {
  return `${(n / 1024).toFixed(1)} KiB`;
}

async function main() {
  const env = await environment();
  await buildFixtures();
  // Warm-up (page cache, ffmpeg binary, probe cache) — not reported
  await compareVideos(fx('demo-v1.mp4'), fx('demo-v2.mp4'), { outputDir: fx('warmup'), allowExternalOutput: true });

  progress('A. overview');
  const overview = [await benchOverview('demo-v2.mp4'), await benchOverview('long-60s.mp4')];
  progress('B. diff');
  const diffs = [];
  for (let i = 0; i < DIFF_PAIRS.length; i++) diffs.push(await benchDiff(DIFF_PAIRS[i], i));
  const noChange = diffs.filter((d) => d.kind === 'no_change');
  const edits = diffs.filter((d) => d.kind === 'edit');
  const reencodes = noChange.filter((d) => /crf/.test(d.after));
  const diffSummary = {
    false_positives: noChange.filter((d) => !d.correct).length,
    no_change_pairs: noChange.length,
    false_positive_rate_pct: Math.round((noChange.filter((d) => !d.correct).length / noChange.length) * 1000) / 10,
    reencode_false_positive_rate_pct: Math.round((reencodes.filter((d) => !d.correct).length / reencodes.length) * 1000) / 10,
    detected_edits: edits.filter((d) => d.correct).length,
    edit_pairs: edits.length,
    detection_rate_pct: Math.round((edits.filter((d) => d.correct).length / edits.length) * 1000) / 10,
    typo_localized_on_injected_box: edits.filter((d) => d.injected_px && d.localized_on_injected_box).length,
    typo_pairs: edits.filter((d) => d.injected_px).length,
    ms_median_range: [Math.min(...diffs.map((d) => d.ms_median)), Math.max(...diffs.map((d) => d.ms_median))],
  };
  progress('C. markup');
  const markup = await benchMarkup();

  const report = {
    environment: env,
    token_formulas: {
      openai_high: 'fit 2048x2048, downscale shortest side to <=768, 85 + 170 * ceil(w/512) * ceil(h/512)',
      anthropic: 'downscale to long edge <=1568 px and area <=1.15 MP, ceil(w*h/750)',
      note: 'Formula estimates for comparison only; no API was called.',
    },
    A_overview: overview,
    B_diff: { summary: diffSummary, pairs: diffs },
    C_markup: markup,
    work_dir: flags.keep ? work : null,
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    log(`\nVideo Annotator benchmark — ${env.date}`);
    log(`${env.os} · ${env.cpu} ×${env.cpu_count} · Node ${env.node} · ${env.ffmpeg} · ${RUNS} runs/scenario (median)\n`);
    log('A. Overview: naive 1-fps PNG dump vs inspect_video_frames (1 contact sheet)');
    log('| Clip | Method | Images | Bytes | OpenAI tok | Claude tok | ms (median) |');
    log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const o of overview) {
      const n = o.naive_1fps;
      const s = o.inspect_video_frames;
      log(`| ${o.clip} (${o.duration_sec}s) | naive 1 fps | ${n.images} | ${fmtKB(n.total_bytes)} | ${n.tokens_openai_high} | ${n.tokens_anthropic} | ${n.ms_median} |`);
      log(`| ${o.clip} (${o.duration_sec}s) | contact sheet (${s.dimensions[0]} ${s.format}, ${s.tiles} tiles) | ${s.images} | ${fmtKB(s.total_bytes)} | ${s.tokens_openai_high} | ${s.tokens_anthropic} | ${s.ms_median} |`);
    }
    log('\nB. compare_videos');
    log('| Pair | Expect | Verdict | ✓ | ms | Segs | Regions | Max px % | First segment bbox (px) | Sheet |');
    log('| --- | --- | --- | :-: | ---: | ---: | ---: | ---: | --- | ---: |');
    for (const d of diffs) {
      const bb = d.first_segment?.bbox_px;
      log(
        `| ${d.desc} | ${d.kind === 'edit' ? 'change' : 'no change'} | ${d.verdict} | ${d.correct ? '✓' : '✗'} | ${d.ms_median} | ${d.changed_segments} | ${d.changed_regions} | ${d.max_changed_pct} | ` +
          `${bb ? `${bb.x},${bb.y} ${bb.w}×${bb.h} ${d.first_segment.start}→${d.first_segment.end}` : '—'} | ${fmtKB(d.diff_sheet_bytes)} |`
      );
    }
    log(
      `\nFalse positives: ${diffSummary.false_positives}/${diffSummary.no_change_pairs} (${diffSummary.false_positive_rate_pct}%) · ` +
        `Detected edits: ${diffSummary.detected_edits}/${diffSummary.edit_pairs} (${diffSummary.detection_rate_pct}%) · ` +
        `Typo bbox on injected patch: ${diffSummary.typo_localized_on_injected_box}/${diffSummary.typo_pairs}`
    );
    log('\nC. extract_annotation_frames (box on latency card, frame 30, compare vs v1)');
    log(`full frame ${markup.full_frame.dims} ${fmtKB(markup.full_frame.bytes)} + native crop ${markup.native_crop?.dims} ${fmtKB(markup.native_crop?.bytes || 0)} in ${markup.ms_median} ms`);
    log(`targeted: ${markup.targeted_total.images} images, ${fmtKB(markup.targeted_total.total_bytes)}, ~${markup.targeted_total.tokens_anthropic} Claude tok / ~${markup.targeted_total.tokens_openai_high} OpenAI tok`);
    log(`raw all frames: ${markup.raw_all_native_frames.images} images, ${fmtKB(markup.raw_all_native_frames.total_bytes)}, ~${markup.raw_all_native_frames.tokens_anthropic} Claude tok`);
    log(`raw 1 fps: ${markup.raw_1fps_frames.images} images, ${fmtKB(markup.raw_1fps_frames.total_bytes)}, ~${markup.raw_1fps_frames.tokens_anthropic} Claude tok`);
    if (markup.before_after_diff_strip?.metrics) log(`diff metrics: ${JSON.stringify(markup.before_after_diff_strip.metrics)}`);
    if (flags.keep) log(`\nArtifacts kept in ${work}`);
  }
}

try {
  await main();
} finally {
  if (!flags.keep) rmSync(work, { recursive: true, force: true });
}
