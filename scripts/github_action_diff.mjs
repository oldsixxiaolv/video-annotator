#!/usr/bin/env node
/**
 * Video Annotator — reusable visual regression GitHub Action entrypoint.
 *
 * Zero npm dependencies (Node 20+ built-ins + global fetch). Runs `compareVideos()` on a
 * baseline vs candidate video, then:
 *   1. writes a Markdown report (verdict, metrics, changed time ranges, pixel bounding boxes,
 *      local reproduce command) to disk and appends it to $GITHUB_STEP_SUMMARY,
 *   2. writes `verdict`, `changed-segments`, `diff-sheet-path`, `report-markdown-path`
 *      (+ `result-json-path`) to $GITHUB_OUTPUT,
 *   3. creates or updates ONE deduplicated PR comment (marker below) when running on a PR,
 *   4. exits 1 when the verdict matches `fail-on` — only AFTER 1-3 so CI always explains why.
 *
 * Inputs come from env (INPUT_* set by action.yml) or CLI flags for local runs:
 *   node scripts/github_action_diff.mjs --before a.mp4 --after b.mp4 [--fail-on v1,v2]
 *     [--roi x,y,w,h] [--offset sec] [--top n] [--threshold n] [--max-width px]
 *     [--comment-pr true|false] [--out dir]
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { compareVideos } from '../lib/vision_core.mjs';

export const COMMENT_MARKER = '<!-- video-annotator-diff-comment -->';
export const PROJECT_URL = 'https://github.com/oldsixxiaolv/video-annotator';
const DEFAULT_FAIL_ON = 'localized_change,widespread_change';

const VERDICT_STYLE = Object.freeze({
  identical: { emoji: '✅', color: 'brightgreen', label: 'No visual change' },
  retime_only: { emoji: '✅', color: 'green', label: 'Timing shift only (content identical after retime)' },
  localized_to_roi: { emoji: '🟦', color: 'blue', label: 'Change stays inside the ROI' },
  localized_change: { emoji: '🟧', color: 'orange', label: 'Localized visual change' },
  widespread_change: { emoji: '🟥', color: 'red', label: 'Widespread visual change' },
  outside_roi_side_effect: { emoji: '🟥', color: 'red', label: 'Unintended change outside the ROI' },
  no_change_in_roi_but_outside_changed: { emoji: '🟥', color: 'red', label: 'ROI unchanged, but pixels outside it changed' },
  no_overlap: { emoji: '⚠️', color: 'yellow', label: 'Videos do not overlap in time' },
  error: { emoji: '❌', color: 'critical', label: 'Diff failed to run' },
});

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

function envInput(name) {
  // Accept both the composite form (INPUT_FAIL_ON) and the JS-action form (INPUT_FAIL-ON).
  const upper = name.replace(/ /g, '_').toUpperCase();
  const v = process.env[`INPUT_${upper.replace(/-/g, '_')}`] ?? process.env[`INPUT_${upper}`];
  return v === undefined ? undefined : String(v).trim();
}

export function readInputs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      before: { type: 'string' },
      after: { type: 'string' },
      'fail-on': { type: 'string' },
      roi: { type: 'string' },
      offset: { type: 'string' },
      top: { type: 'string' },
      threshold: { type: 'string' },
      'max-width': { type: 'string' },
      'comment-pr': { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const pick = (k) => {
    const v = values[k] !== undefined ? values[k] : envInput(k);
    return v === undefined || v === '' ? undefined : v;
  };
  return {
    before: pick('before'),
    after: pick('after'),
    failOn: pick('fail-on') ?? DEFAULT_FAIL_ON,
    roi: pick('roi'),
    offset: pick('offset'),
    top: pick('top') ?? '6',
    threshold: pick('threshold'),
    maxWidth: pick('max-width') ?? '1280',
    commentPr: pick('comment-pr') ?? 'true',
    out: pick('out'),
  };
}

function optNumber(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${label}: ${JSON.stringify(raw)} (expected a number)`);
  return n;
}

/** Parse `x,y,w,h` as normalized [0..1] (all values <= 1) or as source pixels (any value > 1). */
export function parseRoi(raw) {
  if (!raw) return null;
  const vals = String(raw).split(',').map((s) => Number(s.trim()));
  if (vals.length !== 4 || vals.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error(`Invalid roi ${JSON.stringify(raw)} (expected x,y,w,h as 0..1 fractions or pixels)`);
  }
  const [x, y, w, h] = vals;
  return { x, y, w, h, pixels: vals.some((n) => n > 1) };
}

export function parseFailOn(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'none' || s === 'never' || s === 'false') return new Set();
  return new Set(s.split(',').map((v) => v.trim()).filter(Boolean));
}

export function verdictFails(result, rules) {
  if (!result || rules.size === 0) return false;
  if (rules.has(result.verdict)) return true;
  return rules.has('any_change') && !result.identical && !result.content_identical_after_retime;
}

// ---------------------------------------------------------------------------
// Markdown report
// ---------------------------------------------------------------------------

function shieldEscape(s) {
  return encodeURIComponent(String(s).replace(/-/g, '--').replace(/_/g, '__').replace(/ /g, '_'));
}

function fmtNum(n, digits = 2) {
  const v = Number(n);
  return Number.isFinite(v) ? String(Math.round(v * 10 ** digits) / 10 ** digits) : '—';
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MiB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${v} B`;
}

export function boxToPixels(box, width, height) {
  if (!box || !(width > 0) || !(height > 0)) return null;
  const x = Math.round(box.x * width);
  const y = Math.round(box.y * height);
  return {
    x,
    y,
    w: Math.max(1, Math.min(width - x, Math.round(box.w * width))),
    h: Math.max(1, Math.min(height - y, Math.round(box.h * height))),
  };
}

function pxText(box, width, height) {
  const p = boxToPixels(box, width, height);
  return p ? `\`${p.x},${p.y} ${p.w}×${p.h}px\`` : '—';
}

function shellQuote(s) {
  const str = String(s);
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`;
}

export function buildReproduceCommand(inputs) {
  const parts = ['npx', '-y', 'github:oldsixxiaolv/video-annotator', 'diff', shellQuote(inputs.before), shellQuote(inputs.after)];
  if (inputs.top) parts.push('--top', shellQuote(inputs.top));
  if (inputs.offset) parts.push('--offset', shellQuote(inputs.offset));
  if (inputs.roiNormalized) {
    const r = inputs.roiNormalized;
    parts.push('--roi', [r.x, r.y, r.w, r.h].map((n) => fmtNum(n, 4)).join(','));
  }
  if (inputs.threshold) parts.push('--threshold', shellQuote(inputs.threshold));
  if (inputs.maxWidth && String(inputs.maxWidth) !== '1280') parts.push('--max-width', shellQuote(inputs.maxWidth));
  if (inputs.failOn) parts.push('--fail-on', shellQuote(inputs.failOn));
  return parts.join(' ');
}

export function renderMarkdown({ result, inputs, failed, rules, error = null, runUrl = null, displayPaths = null }) {
  const verdict = error ? 'error' : result?.verdict || 'error';
  const style = VERDICT_STYLE[verdict] || { emoji: '🔎', color: 'lightgrey', label: verdict };
  const gate = rules.size === 0 ? 'report only' : failed ? 'FAIL' : 'PASS';
  const gateColor = rules.size === 0 ? 'lightgrey' : failed ? 'critical' : 'success';
  const badge = `![verdict](https://img.shields.io/badge/verdict-${shieldEscape(verdict)}-${style.color})`;
  const gateBadge = `![gate](https://img.shields.io/badge/gate-${shieldEscape(gate)}-${gateColor})`;
  const shownBefore = displayPaths?.before || inputs.before;
  const shownAfter = displayPaths?.after || inputs.after;
  const L = [];
  L.push(COMMENT_MARKER);
  L.push(`## ${style.emoji} Video visual regression: \`${verdict}\``);
  L.push('');
  L.push(`${badge} ${gateBadge}`);
  L.push('');
  L.push(`**${style.label}** — \`${shownBefore}\` → \`${shownAfter}\``);
  L.push('');

  if (error) {
    L.push('```text');
    L.push(String(error?.message || error).slice(0, 2000));
    L.push('```');
  } else {
    const md = result.metadata_diff || {};
    const b = md.before || {};
    const a = md.after || {};
    const s = result.summary || {};
    const W = a.width || 0;
    const H = a.height || 0;
    L.push('| Metric | Before | After |');
    L.push('| --- | --- | --- |');
    L.push(`| Resolution | ${b.width ?? '—'}×${b.height ?? '—'} | ${a.width ?? '—'}×${a.height ?? '—'} |`);
    L.push(`| FPS | ${fmtNum(b.fps, 3)} | ${fmtNum(a.fps, 3)} |`);
    L.push(`| Duration | ${fmtNum(b.duration, 3)} s | ${fmtNum(a.duration, 3)} s |`);
    L.push(`| Audio track | ${b.has_audio ? 'yes' : 'no'} | ${a.has_audio ? 'yes' : 'no'} |`);
    L.push('');
    L.push('| Diff metric | Value |');
    L.push('| --- | --- |');
    L.push(`| Compared frames | ${s.scanned_frames ?? 0} @ ${fmtNum(s.scan_fps, 2)} fps over ${fmtNum(s.overlap_sec, 3)} s |`);
    L.push(`| Changed timeline | ${fmtNum(s.changed_timeline_pct, 1)} % |`);
    L.push(`| Max / mean changed pixels | ${fmtNum(s.max_changed_pct)} % / ${fmtNum(s.mean_changed_pct)} % |`);
    L.push(`| Max 8×8 block diff | ${fmtNum(s.max_worst_block_diff)} |`);
    L.push(`| Changed segments | ${s.changed_segments_count ?? 0} |`);
    L.push(`| Auto-retimes | ${s.retimes_count ?? 0} |`);
    if (s.union_changed_bbox) L.push(`| Union changed box | ${pxText(s.union_changed_bbox, W, H)} |`);
    if (s.roi_box) {
      L.push(`| ROI | ${pxText(s.roi_box, W, H)} |`);
      L.push(`| Max change inside / outside ROI | ${fmtNum(s.max_inside_roi_change_pct)} % / ${fmtNum(s.max_outside_roi_change_pct)} % |`);
    }
    L.push('');

    const segs = Array.isArray(result.changed_segments) ? result.changed_segments : [];
    if (segs.length > 0) {
      L.push('### Changed time ranges');
      L.push('');
      L.push('| # | Time range | Duration | Peak (frame) | Peak changed px | Bounding box (x,y w×h) |');
      L.push('| --- | --- | --- | --- | --- | --- |');
      segs.forEach((seg, i) => {
        L.push(
          `| ${i + 1} | \`${seg.start_timecode}\` → \`${seg.end_timecode}\` | ${fmtNum(seg.duration_sec, 3)} s | ` +
            `\`${seg.peak_timecode}\` (F${seg.peak_frame}) | ${fmtNum(seg.peak_changed_pct)} % | ${pxText(seg.region_bbox, W, H)} |`
        );
      });
      L.push('');
    }

    const kfRegions = (result.key_frames || []).filter((k) => Array.isArray(k.regions) && k.regions.length > 1);
    if (kfRegions.length > 0) {
      const k = kfRegions[0];
      L.push(`<details><summary>Separate changed regions at <code>${k.timecode}</code> (${k.regions.length})</summary>`);
      L.push('');
      for (const r of k.regions.slice(0, 12)) L.push(`- ${pxText(r, W, H)}`);
      L.push('');
      L.push('</details>');
      L.push('');
    }

    if (result.diff_sheet_path) {
      const dims = result.diff_sheet_dimensions || {};
      const shownSheet = displayPaths?.sheet || result.diff_sheet_path;
      L.push(
        `🖼️ BEFORE | AFTER | 4× DIFF sheet: \`${shownSheet}\` (${dims.width ?? '?'}×${dims.height ?? '?'}, ` +
          `${dims.rows ?? '?'} rows, ${fmtBytes(dims.file_size_bytes)}). Upload it with \`actions/upload-artifact\` ` +
          'using the `diff-sheet-path` output.'
      );
      L.push('');
    }
  }

  if (runUrl) {
    L.push(`[View workflow run](${runUrl})`);
    L.push('');
  }
  L.push('<details><summary>Reproduce locally</summary>');
  L.push('');
  L.push('```bash');
  L.push(buildReproduceCommand({ ...inputs, before: shownBefore, after: shownAfter }));
  L.push('```');
  L.push('');
  L.push('</details>');
  L.push('');
  L.push(`<sub>Powered by [Video Annotator](${PROJECT_URL}) · fail-on: \`${[...rules].join(',') || 'none'}\`</sub>`);
  L.push('');
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// GitHub plumbing
// ---------------------------------------------------------------------------

export function writeGithubOutputs(file, outputs) {
  if (!file) return;
  let buf = '';
  for (const [k, raw] of Object.entries(outputs)) {
    const v = raw === null || raw === undefined ? '' : String(raw);
    if (v.includes('\n')) {
      const delim = `VA_EOF_${Math.random().toString(36).slice(2)}`;
      buf += `${k}<<${delim}\n${v}\n${delim}\n`;
    } else {
      buf += `${k}=${v}\n`;
    }
  }
  appendFileSync(file, buf, 'utf8');
}

function readEventPayload() {
  const p = process.env.GITHUB_EVENT_PATH;
  if (!p) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function resolvePrNumber(event) {
  if (!event) return null;
  if (event.pull_request?.number) return event.pull_request.number;
  if (event.issue?.pull_request && event.issue?.number) return event.issue.number;
  return null;
}

export async function upsertPrComment({ token, repo, prNumber, body, apiUrl = 'https://api.github.com', fetchImpl = fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'video-annotator-action',
    'Content-Type': 'application/json',
  };
  const base = `${apiUrl.replace(/\/$/, '')}/repos/${repo}`;
  let existing = null;
  for (let page = 1; page <= 20 && !existing; page++) {
    const res = await fetchImpl(`${base}/issues/${prNumber}/comments?per_page=100&page=${page}`, { headers });
    if (!res.ok) throw new Error(`list comments failed: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim());
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) break;
    existing = list.find((c) => typeof c?.body === 'string' && c.body.includes(COMMENT_MARKER)) || null;
    if (list.length < 100) break;
  }
  const url = existing ? `${base}/issues/comments/${existing.id}` : `${base}/issues/${prNumber}/comments`;
  const res = await fetchImpl(url, { method: existing ? 'PATCH' : 'POST', headers, body: JSON.stringify({ body }) });
  if (!res.ok) throw new Error(`${existing ? 'update' : 'create'} comment failed: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim());
  const json = await res.json().catch(() => ({}));
  return { action: existing ? 'updated' : 'created', id: json.id ?? existing?.id ?? null, url: json.html_url ?? null };
}

function ghEscape(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function displayPath(p) {
  const ws = process.env.GITHUB_WORKSPACE || process.cwd();
  const rel = relative(ws, p);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split('\\').join('/') : p;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  const inputs = readInputs(argv);
  const rules = parseFailOn(inputs.failOn);
  const outDir = resolve(
    inputs.out || join(process.env.RUNNER_TEMP || tmpdir(), `video-annotator-diff-${process.env.GITHUB_RUN_ID || process.pid}`)
  );
  mkdirSync(outDir, { recursive: true });
  const reportPath = join(outDir, 'video-annotator-diff.md');
  const jsonPath = join(outDir, 'video-annotator-diff.json');

  let result = null;
  let error = null;
  const t0 = performance.now();
  try {
    if (!inputs.before || !inputs.after) throw new Error('Both `before` and `after` video paths are required.');
    const beforeAbs = resolve(inputs.before);
    const afterAbs = resolve(inputs.after);
    for (const p of [beforeAbs, afterAbs]) {
      let st;
      try {
        st = statSync(p);
      } catch {
        throw new Error(`Video not found: ${p}`);
      }
      if (!st.isFile()) throw new Error(`Not a regular file: ${p}`);
    }
    const roi = parseRoi(inputs.roi);
    let roiBox = null;
    if (roi) {
      if (roi.pixels) {
        const { probeVideo } = await import('../lib/probe.mjs');
        const meta = await probeVideo(afterAbs);
        if (!(meta.width > 0 && meta.height > 0)) throw new Error('Cannot convert pixel ROI: unknown video size');
        roiBox = { x: roi.x / meta.width, y: roi.y / meta.height, w: roi.w / meta.width, h: roi.h / meta.height };
      } else {
        roiBox = { x: roi.x, y: roi.y, w: roi.w, h: roi.h };
      }
      inputs.roiNormalized = roiBox;
    }
    const offset = optNumber(inputs.offset, 'offset');
    const top = optNumber(inputs.top, 'top');
    const threshold = optNumber(inputs.threshold, 'threshold');
    const maxWidth = optNumber(inputs.maxWidth, 'max-width');
    result = await compareVideos(beforeAbs, afterAbs, {
      ...(top !== undefined ? { topK: top } : {}),
      ...(offset !== undefined ? { timeOffsetSec: offset } : {}),
      ...(threshold !== undefined ? { pixelThreshold: threshold } : {}),
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      roiBox,
      outputDir: outDir,
      allowExternalOutput: true,
    });
  } catch (err) {
    error = err;
  }
  const elapsedMs = Math.round(performance.now() - t0);

  const failed = error ? true : verdictFails(result, rules);
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runUrl =
    process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;
  const markdown = renderMarkdown({
    result,
    inputs,
    failed,
    rules,
    error,
    runUrl,
    displayPaths: {
      before: inputs.before ? displayPath(resolve(inputs.before)) : inputs.before,
      after: inputs.after ? displayPath(resolve(inputs.after)) : inputs.after,
      sheet: result?.diff_sheet_path || null,
    },
  });

  writeFileSync(reportPath, markdown, 'utf8');
  writeFileSync(jsonPath, `${JSON.stringify(result ?? { verdict: 'error', error: String(error?.message || error) }, null, 2)}\n`, 'utf8');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');

  const verdict = error ? 'error' : result.verdict;
  writeGithubOutputs(process.env.GITHUB_OUTPUT, {
    verdict,
    'changed-segments': error ? 0 : result.summary?.changed_segments_count ?? (result.changed_segments || []).length,
    'diff-sheet-path': result?.diff_sheet_path || '',
    'report-markdown-path': reportPath,
    'result-json-path': jsonPath,
  });

  // PR comment (never fails the job on its own: forks get read-only tokens)
  const wantComment = !['false', '0', 'no', 'off'].includes(String(inputs.commentPr).toLowerCase());
  const token = process.env.GITHUB_TOKEN || process.env.INPUT_GITHUB_TOKEN || '';
  const event = readEventPayload();
  const prNumber = resolvePrNumber(event);
  if (wantComment && token && prNumber && process.env.GITHUB_REPOSITORY) {
    try {
      const res = await upsertPrComment({
        token,
        repo: process.env.GITHUB_REPOSITORY,
        prNumber,
        body: markdown,
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
      });
      console.log(`PR #${prNumber} comment ${res.action}${res.url ? `: ${res.url}` : ''}`);
    } catch (err) {
      console.log(`::warning title=Video Annotator PR comment::${ghEscape(err?.message || err)}`);
    }
  }

  const segCount = result?.summary?.changed_segments_count ?? 0;
  const line = error
    ? `Video diff failed: ${error?.message || error}`
    : `verdict=${verdict} segments=${segCount} max_changed=${result.summary?.max_changed_pct ?? 0}% (${elapsedMs} ms)`;
  console.log(`Video Annotator: ${line}`);
  console.log(`Report: ${reportPath}`);
  if (result?.diff_sheet_path) console.log(`Diff sheet: ${result.diff_sheet_path}`);
  if (failed) {
    const title = error ? 'Video diff error' : 'Video visual regression';
    console.log(`::error title=${title}::${ghEscape(error ? line : `${line} matches fail-on=${[...rules].join(',')}`)}`);
    process.exitCode = 1;
  } else {
    console.log(`::notice title=Video visual regression::${ghEscape(line)}`);
  }
  return { result, error, failed, reportPath, jsonPath, markdown };
}

const isEntry = (() => {
  try {
    return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch((err) => {
    console.error(`::error title=Video Annotator::${ghEscape(err?.stack || err?.message || err)}`);
    process.exitCode = 1;
  });
}
