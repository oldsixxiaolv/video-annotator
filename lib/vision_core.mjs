/**
 * Zero-dependency low-token visual perception and autonomous video-diff engine.
 *
 * Shared core enabling AI agents to:
 *  1. Inspect any local video with ZERO prior annotations via a single labeled
 *     contact-sheet PNG (combining uniform timeline coverage + detected motion/scene
 *     change peaks) or zoom into exact timestamps with optional 1:1 native-pixel ROI crops.
 *  2. Autonomously compare two videos (before vs after, v1 vs v2, or two model/simulation
 *     rollouts) to locate changed segments, changed bounding boxes, ROI vs outside-ROI
 *     side effects, and produce a single stacked BEFORE | AFTER | 4x DIFF visual sheet.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { confineToParent } from './exporter.mjs';
import { atomicReplaceSync, AUGMENTED_ENV, expandTilde, safeRegularFileStat } from './fs_atomic.mjs';
import { clampEven, execFileAsync, requireFfmpeg, roundN, runFfmpegRaw } from './media_exec.mjs';
import { normalizeVideoMetadata, probeVideo } from './probe.mjs';
import { formatTimecode } from './timecode.mjs';
import { extractEmbeddedSubtitles, extractLocalWhisperTranscript } from './transcript.mjs';

export const SAMPLE_STRATEGIES = Object.freeze(['auto', 'uniform', 'scene']);

export const VISION_DEFAULTS = Object.freeze({
  sampleCount: 12,
  maxSampleCount: 24,
  strategy: 'auto',
  maxWidth: 1280,
  diffTopK: 4,
  maxDiffTopK: 8,
  pixelThreshold: 18,
  blockThreshold: 6.0,
  minPeakGapSec: 0.4,
  adaptiveJpegThresholdBytes: 150 * 1024,
});

const MAX_SCAN_FRAMES = 300;
const MAX_EXPLICIT_TARGETS = 16;
const MAX_RETURNED_SEGMENTS = 16;
const MAX_RETIME_SEARCH_SEC = 2.5;

// Complete compact 5x7 pixel font for pure-Node labels (zero libfreetype / drawtext dependency)
const PIXEL_FONT_5X7 = Object.freeze({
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
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '#': ['01010', '11111', '01010', '01010', '11111', '01010', '00000'],
  '%': ['11001', '11010', '00100', '00100', '01011', '10011', '00000'],
  '*': ['00000', '10101', '01110', '11111', '01110', '10101', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '/': ['00001', '00010', '00100', '00100', '01000', '10000', '00000'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
});

const round3 = (n) => roundN(n, 3);
const round2 = (n) => roundN(n, 2);
const round1 = (n) => roundN(n, 1);

function clampSeekSec(sec, duration, fps) {
  const safeFps = Math.max(Number(fps) || 30, 1);
  const raw = Math.max(0, Number(sec) || 0);
  if (!(duration > 0)) return raw;
  const maxSafe = Math.max(0, duration - 1.25 / safeFps);
  return Math.max(0, Math.min(raw, maxSafe));
}

function toFrameIndex(sec, fps) {
  const safeFps = Math.max(Number(fps) || 30, 1);
  return Math.max(0, Math.floor(Math.max(0, Number(sec) || 0) * safeFps + 1e-4));
}

function formatCompactBadgeTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function normalizeNormalizedBox(box) {
  if (!box || typeof box !== 'object') return null;
  const x = Number(box.x);
  const y = Number(box.y);
  const w = Number(box.w);
  const h = Number(box.h);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  const cx = Math.max(0, Math.min(1, x));
  const cy = Math.max(0, Math.min(1, y));
  const cw = Math.max(0, Math.min(1 - cx, w));
  const ch = Math.max(0, Math.min(1 - cy, h));
  if (cw <= 1e-4 || ch <= 1e-4) return null;
  return { x: round3(cx), y: round3(cy), w: round3(cw), h: round3(ch) };
}

function unionBoxes(boxes) {
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  let count = 0;
  for (const b of boxes) {
    if (!b || !(b.w > 0) || !(b.h > 0)) continue;
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
    count++;
  }
  if (!count || maxX <= minX || maxY <= minY) return null;
  return {
    x: round3(Math.max(0, minX)),
    y: round3(Math.max(0, minY)),
    w: round3(Math.min(1 - Math.max(0, minX), maxX - minX)),
    h: round3(Math.min(1 - Math.max(0, minY), maxY - minY)),
  };
}

/**
 * Pure-Node pixel-difference measurement between two equal-sized rgb24 frames.
 * Combines per-pixel delta counting with translation-invariant overlapping 8x8 block
 * mean differences (via 4x4 sub-cells) so typo-level edits (~0.01% of screen) are caught
 * reliably while single-pixel codec speckles (max 255/64 = 3.98 < blockThreshold) are rejected.
 */
export function measureRgbFrameDiff(
  rgbA,
  rgbB,
  width,
  height,
  {
    pixelThreshold = VISION_DEFAULTS.pixelThreshold,
    blockThreshold = VISION_DEFAULTS.blockThreshold,
    roiBox = null,
    computeRegions = true,
  } = {}
) {
  if (!rgbA || !rgbB || !(width > 0) || !(height > 0)) return null;
  const totalPixels = width * height;
  const expectedBytes = totalPixels * 3;
  if (rgbA.length < expectedBytes || rgbB.length < expectedBytes) return null;

  const thresh = Math.max(1, Number(pixelThreshold) || VISION_DEFAULTS.pixelThreshold);
  const blkThresh = Math.max(1.5, Number(blockThreshold) || VISION_DEFAULTS.blockThreshold);
  const roi = normalizeNormalizedBox(roiBox);
  let rx1 = 0, ry1 = 0, rx2 = 0, ry2 = 0;
  if (roi) {
    rx1 = Math.floor(roi.x * width);
    ry1 = Math.floor(roi.y * height);
    rx2 = Math.min(width, Math.max(rx1 + 1, Math.ceil((roi.x + roi.w) * width)));
    ry2 = Math.min(height, Math.max(ry1 + 1, Math.ceil((roi.y + roi.h) * height)));
  }

  // 4x4 sub-cell table enables O(1) overlapping 8x8 block evaluation (stride 4px)
  // AND fine-grained connected-island bounding boxes without missing block-straddling typos.
  const SUB = 4;
  const subCols = Math.max(1, Math.ceil(width / SUB));
  const subRows = Math.max(1, Math.ceil(height / SUB));
  const subCount = subCols * subRows;
  const subDiffSum = new Float32Array(subCount);
  const subPixTot = new Uint16Array(subCount);
  const subChanged = new Uint16Array(subCount);
  const subMinX = computeRegions ? new Int32Array(subCount).fill(width) : null;
  const subMinY = computeRegions ? new Int32Array(subCount).fill(height) : null;
  const subMaxX = computeRegions ? new Int32Array(subCount).fill(-1) : null;
  const subMaxY = computeRegions ? new Int32Array(subCount).fill(-1) : null;

  let sumAbsDiff = 0;
  let changedPixels = 0;
  let inChanged = 0, inTotal = 0, outChanged = 0, outTotal = 0;
  const softThresh = Math.max(8, blkThresh * 1.4);

  for (let y = 0; y < height; y++) {
    const sy = Math.min(subRows - 1, (y / SUB) | 0);
    const inY = roi && y >= ry1 && y < ry2;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(subCols - 1, (x / SUB) | 0);
      const sIdx = sy * subCols + sx;
      subPixTot[sIdx]++;

      const idx = (rowOff + x) * 3;
      const d =
        (Math.abs(rgbA[idx] - rgbB[idx]) +
          Math.abs(rgbA[idx + 1] - rgbB[idx + 1]) +
          Math.abs(rgbA[idx + 2] - rgbB[idx + 2])) /
        3;
      sumAbsDiff += d;
      subDiffSum[sIdx] += d;

      const isChanged = d >= thresh;
      if (isChanged) {
        changedPixels++;
        subChanged[sIdx]++;
      }
      if (computeRegions && (isChanged || d >= softThresh)) {
        if (x < subMinX[sIdx]) subMinX[sIdx] = x;
        if (y < subMinY[sIdx]) subMinY[sIdx] = y;
        if (x > subMaxX[sIdx]) subMaxX[sIdx] = x;
        if (y > subMaxY[sIdx]) subMaxY[sIdx] = y;
      }
      if (roi) {
        if (inY && x >= rx1 && x < rx2) {
          inTotal++;
          if (isChanged) inChanged++;
        } else {
          outTotal++;
          if (isChanged) outChanged++;
        }
      }
    }
  }

  // Evaluate overlapping 8x8 blocks (2x2 windows of 4x4 sub-cells)
  const activeSub = computeRegions ? new Uint8Array(subCount) : null;
  let worstBlockDiff = 0;
  let worstInRoiBlock = 0;
  let worstOutRoiBlock = 0;
  const maxBy = Math.max(1, subRows - 1);
  const maxBx = Math.max(1, subCols - 1);

  for (let sy = 0; sy < maxBy; sy++) {
    const hasY1 = sy + 1 < subRows;
    for (let sx = 0; sx < maxBx; sx++) {
      const hasX1 = sx + 1 < subCols;
      const i00 = sy * subCols + sx;
      const i10 = hasX1 ? i00 + 1 : -1;
      const i01 = hasY1 ? i00 + subCols : -1;
      const i11 = hasX1 && hasY1 ? i00 + subCols + 1 : -1;

      let bSum = subDiffSum[i00];
      let bTot = subPixTot[i00];
      let bChg = subChanged[i00];
      if (i10 >= 0) { bSum += subDiffSum[i10]; bTot += subPixTot[i10]; bChg += subChanged[i10]; }
      if (i01 >= 0) { bSum += subDiffSum[i01]; bTot += subPixTot[i01]; bChg += subChanged[i01]; }
      if (i11 >= 0) { bSum += subDiffSum[i11]; bTot += subPixTot[i11]; bChg += subChanged[i11]; }

      // Require >= 2 changed pixels in the 8x8 block OR block mean >= blkThresh * 1.25 (blurred small edit)
      // Single-pixel max possible mean in 64px is 255/64 = 3.98 < 6.0, so 1px noise never triggers.
      const bMean = bTot > 0 ? bSum / bTot : 0;
      const blockTriggered = bMean >= blkThresh && (bChg >= 2 || bMean >= blkThresh * 1.25);
      if (bChg >= 2 || bMean >= blkThresh * 1.25) {
        if (bMean > worstBlockDiff) worstBlockDiff = bMean;
        if (roi) {
          const cxPx = sx * SUB + SUB;
          const cyPx = sy * SUB + SUB;
          if (cxPx >= rx1 && cxPx < rx2 && cyPx >= ry1 && cyPx < ry2) {
            if (bMean > worstInRoiBlock) worstInRoiBlock = bMean;
          } else if (bMean > worstOutRoiBlock) {
            worstOutRoiBlock = bMean;
          }
        }
      }
      if (computeRegions && blockTriggered) {
        for (const subIdx of [i00, i10, i01, i11]) {
          if (subIdx < 0) continue;
          const sMean = subPixTot[subIdx] > 0 ? subDiffSum[subIdx] / subPixTot[subIdx] : 0;
          if (subChanged[subIdx] >= 1 || sMean >= blkThresh * 0.55) {
            activeSub[subIdx] = 1;
            if (subMaxX[subIdx] < subMinX[subIdx]) {
              const subX0 = (subIdx % subCols) * SUB;
              const subY0 = ((subIdx / subCols) | 0) * SUB;
              subMinX[subIdx] = subX0;
              subMinY[subIdx] = subY0;
              subMaxX[subIdx] = Math.min(width - 1, subX0 + SUB - 1);
              subMaxY[subIdx] = Math.min(height - 1, subY0 + SUB - 1);
            }
          }
        }
      }
    }
  }

  let regions = [];
  let region = null;
  if (computeRegions) {
    let bx1 = width, by1 = height, bx2 = -1, by2 = -1;
    for (let c = 0; c < subCount; c++) {
      if (!activeSub[c]) continue;
      if (subMinX[c] < bx1) bx1 = subMinX[c];
      if (subMinY[c] < by1) by1 = subMinY[c];
      if (subMaxX[c] > bx2) bx2 = subMaxX[c];
      if (subMaxY[c] > by2) by2 = subMaxY[c];
    }

    // Extract distinct 8-connected changed islands (with 1-cell dilation bridge so nearby characters merge cleanly)
    const visited = new Uint8Array(subCount);
    const islands = [];
    for (let c = 0; c < subCount; c++) {
      if (!activeSub[c] || visited[c]) continue;
      const queue = [c];
      visited[c] = 1;
      let ix1 = width, iy1 = height, ix2 = -1, iy2 = -1, scoreSum = 0;
      while (queue.length) {
        const cur = queue.pop();
        scoreSum += subDiffSum[cur];
        if (subMinX[cur] < ix1) ix1 = subMinX[cur];
        if (subMinY[cur] < iy1) iy1 = subMinY[cur];
        if (subMaxX[cur] > ix2) ix2 = subMaxX[cur];
        if (subMaxY[cur] > iy2) iy2 = subMaxY[cur];
        const cx = cur % subCols;
        const cy = (cur / subCols) | 0;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= subCols || ny >= subRows) continue;
            const nc = ny * subCols + nx;
            if (activeSub[nc] && !visited[nc]) {
              visited[nc] = 1;
              queue.push(nc);
            }
          }
        }
      }
      if (ix2 >= ix1 && iy2 >= iy1) {
        islands.push({
          scoreSum,
          box: {
            x: round3(ix1 / width),
            y: round3(iy1 / height),
            w: round3((ix2 - ix1 + 1) / width),
            h: round3((iy2 - iy1 + 1) / height),
          },
        });
      }
    }
    islands.sort((a, b) => b.scoreSum - a.scoreSum);
    regions = islands.slice(0, 6).map((item) => item.box);

    if (bx2 >= bx1 && by2 >= by1) {
      region = {
        x: round3(bx1 / width),
        y: round3(by1 / height),
        w: round3((bx2 - bx1 + 1) / width),
        h: round3((by2 - by1 + 1) / height),
      };
    }
  }

  const changedPct = round2((changedPixels / totalPixels) * 100);
  const meanAbsDiff = round2(sumAbsDiff / totalPixels);
  const worstBlk = round2(worstBlockDiff);

  const out = {
    changed_pct: changedPct,
    mean_abs_diff: meanAbsDiff,
    worst_block_diff: worstBlk,
    region,
    regions,
  };
  if (roi) {
    const insidePct = inTotal > 0 ? round1((inChanged / inTotal) * 100) : 0;
    const outsidePct = outTotal > 0 ? round1((outChanged / outTotal) * 100) : 0;
    const outsideTriggered =
      (outsidePct >= 3.0 && outsidePct > insidePct * 0.4) ||
      (worstOutRoiBlock >= blkThresh * 1.5 && worstOutRoiBlock > worstInRoiBlock * 0.5);
    out.roi_metrics = {
      inside_roi_change_pct: insidePct,
      outside_roi_change_pct: outsidePct,
      inside_roi_worst_block_diff: round2(worstInRoiBlock),
      outside_roi_worst_block_diff: round2(worstOutRoiBlock),
      unintended_outside_change: outsideTriggered,
    };
  }
  return out;
}

/**
 * Pure non-maximum suppression peak detector over a temporal diff series.
 * Returns up to `maxPeaks` prominent change peaks separated by at least `minGapSec`.
 */
export function detectChangePeaks(
  series,
  {
    minGapSec = VISION_DEFAULTS.minPeakGapSec,
    maxPeaks = 12,
    minChangedPct = 1.0,
    minMeanDiff = 1.5,
    minBlockDiff = VISION_DEFAULTS.blockThreshold,
  } = {}
) {
  if (!Array.isArray(series) || series.length === 0) return [];
  const gap = Math.max(0, Number(minGapSec) || 0);
  const scored = series.map((item, idx) => ({
    ...item,
    _idx: idx,
    _score:
      (Number(item.changed_pct) || 0) +
      (Number(item.mean_abs_diff) || 0) * 0.6 +
      (Number(item.worst_block_diff) || 0) * 0.35,
  }));

  const active = scored.filter(
    (cur) =>
      (Number(cur.changed_pct) || 0) >= minChangedPct ||
      (Number(cur.mean_abs_diff) || 0) >= minMeanDiff ||
      (Number(cur.worst_block_diff) || 0) >= minBlockDiff
  );
  const localMaxima = [];
  const otherActive = [];
  for (const cur of active) {
    const i = cur._idx;
    const prev = i > 0 ? scored[i - 1] : null;
    const next = i + 1 < scored.length ? scored[i + 1] : null;
    const prevScore = prev && (gap === 0 || cur.time - prev.time < gap) ? prev._score : -1;
    const nextScore = next && (gap === 0 || next.time - cur.time < gap) ? next._score : -1;
    if (cur._score >= prevScore && cur._score >= nextScore) localMaxima.push(cur);
    else otherActive.push(cur);
  }

  localMaxima.sort((a, b) => b._score - a._score || a.time - b.time);
  otherActive.sort((a, b) => b._score - a._score || a.time - b.time);

  // Pass 1: pick true local maxima via NMS; Pass 2: cover wide plateaus/monotonic drifts outside kept windows
  const kept = [];
  for (const pool of [localMaxima, otherActive]) {
    for (const cand of pool) {
      if (kept.length >= maxPeaks) break;
      if (kept.some((k) => Math.abs(k.time - cand.time) < gap)) continue;
      const { _idx, _score, ...clean } = cand;
      kept.push(clean);
    }
  }
  return kept;
}

/**
 * Pure smart timestamp selector supporting 'auto', 'uniform', and 'scene' strategies.
 * In 'auto' mode, injects the strongest change peaks AND fills the largest temporal
 * gaps so the contact sheet captures both sudden glitches and full timeline progression.
 */
export function selectSmartSampleTimestamps({
  startSec = 0,
  endSec = 0,
  count = VISION_DEFAULTS.sampleCount,
  strategy = VISION_DEFAULTS.strategy,
  peaks = [],
  distinctTimes = null,
  blackIntervals = [],
  fps = 30,
  duration = 0,
} = {}) {
  const safeFps = Math.max(Number(fps) || 30, 1);
  const safeDur = Number(duration) > 0 ? Number(duration) : Math.max(0, Number(endSec) || 0);
  const lo = Math.max(0, Number(startSec) || 0);
  const hiRaw = Number(endSec) > lo ? Number(endSec) : safeDur;
  const hi = Math.max(lo, clampSeekSec(hiRaw, safeDur, safeFps));
  const span = Math.max(0, hi - lo);
  const targetCount = Math.max(1, Math.min(VISION_DEFAULTS.maxSampleCount, Math.trunc(Number(count) || VISION_DEFAULTS.sampleCount)));

  const blacks = Array.isArray(blackIntervals) ? blackIntervals : [];
  const isInsideBlack = (t) =>
    blacks.some((b) => t >= b.start + 0.02 && t <= b.end - 0.02 && b.end - b.start < span * 0.95);
  const nudgeOutOfBlack = (rawT) => {
    const t = clampSeekSec(rawT, safeDur, safeFps);
    for (const b of blacks) {
      if (b.end - b.start >= span * 0.95) return t;
      if (t >= b.start && t <= b.end) {
        if (b.end + 1 / safeFps <= hi) return clampSeekSec(b.end + 1 / safeFps, safeDur, safeFps);
        if (b.start - 1 / safeFps >= lo) return clampSeekSec(b.start - 1 / safeFps, safeDur, safeFps);
      }
    }
    return t;
  };

  if (span <= 0.02 || targetCount === 1) {
    const t = round3(nudgeOutOfBlack(lo));
    return [{
      index: 1,
      time: t,
      timecode: formatTimecode(t),
      frame: toFrameIndex(t, safeFps),
      reason: 'uniform',
    }];
  }

  const strat = SAMPLE_STRATEGIES.includes(strategy) ? strategy : 'auto';
  const minSep = Math.max(1 / safeFps, Math.min(0.2, span / (targetCount * 3)));

  const buildUniform = (n) => {
    const res = [];
    for (let i = 0; i < n; i++) {
      const frac = n === 1 ? 0 : i / (n - 1);
      const t = round3(nudgeOutOfBlack(lo + frac * span));
      if (!res.some((x) => Math.abs(x.time - t) < 1e-3)) {
        res.push({ time: t, reason: 'uniform' });
      }
    }
    return res;
  };

  let picked = [];
  const validPeaks = (Array.isArray(peaks) ? peaks : []).filter(
    (p) => p && Number.isFinite(p.time) && p.time >= lo && p.time <= hiRaw && !isInsideBlack(p.time)
  );
  const hasMpdecimate = Array.isArray(distinctTimes) && distinctTimes.length > 0;
  const validDistinct = hasMpdecimate
    ? distinctTimes
        .map(Number)
        .filter((t) => Number.isFinite(t) && t >= lo && t <= hiRaw && !isInsideBlack(t))
        .sort((a, b) => a - b)
    : [];

  if (strat === 'uniform') {
    picked = buildUniform(targetCount);
  } else if (!hasMpdecimate && validPeaks.length === 0) {
    picked = buildUniform(targetCount);
  } else {
    // 1. Inject high-salience motion/change peaks first
    const peakLimit = strat === 'scene' ? targetCount : Math.max(1, Math.floor(targetCount * 0.6));
    for (const p of validPeaks) {
      if (picked.length >= peakLimit) break;
      const t = round3(clampSeekSec(p.time, safeDur, safeFps));
      if (picked.some((x) => Math.abs(x.time - t) < minSep)) continue;
      picked.push({
        time: t,
        reason: 'change_peak',
        changed_pct: p.changed_pct,
        mean_abs_diff: p.mean_abs_diff,
        ...(p.worst_block_diff != null ? { worst_block_diff: p.worst_block_diff } : {}),
        ...(p.region ? { region: p.region } : {}),
      });
    }

    // 2. Inject FFmpeg mpdecimate distinct visual states (evenly subsampled if > remaining budget)
    if (validDistinct.length > 0 && picked.length < targetCount) {
      const remaining = validDistinct.filter(
        (dt) => !picked.some((x) => Math.abs(x.time - dt) < minSep)
      );
      const slots = targetCount - picked.length;
      const step = remaining.length > slots ? remaining.length / slots : 1;
      for (let i = 0; i < Math.min(slots, remaining.length); i++) {
        const rawT = remaining[Math.min(remaining.length - 1, Math.floor(i * step))];
        const t = round3(clampSeekSec(rawT, safeDur, safeFps));
        if (!picked.some((x) => Math.abs(x.time - t) < minSep)) {
          picked.push({ time: t, reason: picked.length === 0 && i === 0 ? 'distinct_state' : 'distinct_state' });
        }
      }
    }

    // When mpdecimate proved the rest of the clip is static, cap uniform gap-fillers to <= 2 confirmation anchors
    // so a 12-tile request on a 4-state static UI recording produces <= 6 non-redundant tiles instead of 8 duplicates!
    const effectiveCap =
      hasMpdecimate && strat === 'auto'
        ? Math.min(targetCount, Math.max(2, picked.length + 2))
        : targetCount;

    const startCand = round3(nudgeOutOfBlack(lo));
    if (picked.length < effectiveCap && !picked.some((x) => Math.abs(x.time - startCand) < minSep)) {
      picked.push({ time: startCand, reason: 'uniform' });
    }
    const endCand = round3(nudgeOutOfBlack(hi));
    if (picked.length < effectiveCap && !picked.some((x) => Math.abs(x.time - endCand) < minSep)) {
      picked.push({ time: endCand, reason: 'uniform' });
    }

    // Greedily bisect the largest uncovered gap up to effectiveCap
    while (picked.length < effectiveCap) {
      picked.sort((a, b) => a.time - b.time);
      let bestGap = -1;
      let bestMid = null;
      const anchors = [lo, ...picked.map((x) => x.time), hi];
      for (let i = 0; i < anchors.length - 1; i++) {
        const gap = anchors[i + 1] - anchors[i];
        if (gap > bestGap) {
          bestGap = gap;
          bestMid = (anchors[i] + anchors[i + 1]) / 2;
        }
      }
      if (bestMid === null || bestGap < 1 / safeFps) break;
      const t = round3(nudgeOutOfBlack(bestMid));
      if (picked.some((x) => Math.abs(x.time - t) < 1e-3)) break;
      picked.push({ time: t, reason: 'uniform' });
    }
  }

  picked.sort((a, b) => a.time - b.time);
  return picked.map((item, idx) => ({
    index: idx + 1,
    time: item.time,
    timecode: formatTimecode(item.time),
    frame: toFrameIndex(item.time, safeFps),
    reason: item.reason,
    ...(item.changed_pct != null ? { changed_pct: item.changed_pct } : {}),
    ...(item.mean_abs_diff != null ? { mean_abs_diff: item.mean_abs_diff } : {}),
    ...(item.worst_block_diff != null ? { worst_block_diff: item.worst_block_diff } : {}),
    ...(item.region ? { region: item.region } : {}),
  }));
}

/**
 * Pure aggregator that merges consecutive changed frames into contiguous changed segments.
 */
export function groupChangedSegments(
  series,
  {
    scanFps = 4,
    minChangedPct = 0.5,
    minMeanDiff = 1.5,
    minBlockDiff = VISION_DEFAULTS.blockThreshold,
    maxSegments = MAX_RETURNED_SEGMENTS,
  } = {}
) {
  if (!Array.isArray(series) || series.length === 0) return [];
  const maxStepGap = Math.max(0.5, 1.75 / Math.max(scanFps, 0.25));
  const segments = [];
  let cur = null;

  for (const s of series) {
    const blk = Number(s.worst_block_diff) || 0;
    const active =
      (Number(s.changed_pct) || 0) >= minChangedPct ||
      (Number(s.mean_abs_diff) || 0) >= minMeanDiff ||
      blk >= minBlockDiff;
    if (!active) {
      if (cur) {
        segments.push(cur);
        cur = null;
      }
      continue;
    }
    const sRank = (Number(s.changed_pct) || 0) + blk * 0.25;
    if (!cur || s.time - cur.end_time > maxStepGap) {
      if (cur) segments.push(cur);
      cur = {
        start_time: round3(s.time),
        end_time: round3(s.time),
        peak_time: round3(s.time),
        peak_frame: s.frame,
        peak_changed_pct: s.changed_pct,
        peak_mean_abs_diff: s.mean_abs_diff,
        peak_worst_block_diff: blk,
        _peak_rank: sRank,
        sample_count: 1,
        _boxes: s.region ? [s.region] : [],
      };
    } else {
      cur.end_time = round3(s.time);
      cur.sample_count++;
      if (s.region) cur._boxes.push(s.region);
      if (sRank > cur._peak_rank) {
        cur.peak_time = round3(s.time);
        cur.peak_frame = s.frame;
        cur.peak_changed_pct = s.changed_pct;
        cur.peak_mean_abs_diff = s.mean_abs_diff;
        cur.peak_worst_block_diff = blk;
        cur._peak_rank = sRank;
      }
    }
  }
  if (cur) segments.push(cur);

  return segments.slice(0, maxSegments).map((seg) => {
    const region = unionBoxes(seg._boxes);
    return {
      start_time: seg.start_time,
      end_time: seg.end_time,
      start_timecode: formatTimecode(seg.start_time),
      end_timecode: formatTimecode(seg.end_time),
      duration_sec: round3(Math.max(0, seg.end_time - seg.start_time)),
      peak_time: seg.peak_time,
      peak_timecode: formatTimecode(seg.peak_time),
      peak_frame: seg.peak_frame,
      peak_changed_pct: seg.peak_changed_pct,
      peak_mean_abs_diff: seg.peak_mean_abs_diff,
      peak_worst_block_diff: seg.peak_worst_block_diff,
      sample_count: seg.sample_count,
      ...(region ? { region_bbox: region } : {}),
    };
  });
}

/**
 * Deterministic, auditable verdict classifier for video-vs-video diff summaries.
 */
export function classifyDiffVerdict({
  changedSegments = [],
  maxChangedPct = 0,
  maxWorstBlockDiff = 0,
  blockThreshold = VISION_DEFAULTS.blockThreshold,
  unionBbox = null,
  hasRoi = false,
  maxInsideRoiPct = 0,
  maxOutsideRoiPct = 0,
  maxInsideBlockDiff = 0,
  maxOutsideBlockDiff = 0,
  unintendedOutside = false,
  retimesCount = 0,
} = {}) {
  const hasInsideChange = maxInsideRoiPct >= 0.5 || maxInsideBlockDiff >= blockThreshold;
  const hasOutsideChange = maxOutsideRoiPct >= 0.5 || maxOutsideBlockDiff >= blockThreshold;
  if (hasRoi) {
    if (!hasInsideChange && !hasOutsideChange) return retimesCount > 0 ? 'retime_only' : 'identical';
    if (!hasInsideChange && (maxOutsideRoiPct >= 1.0 || maxOutsideBlockDiff >= blockThreshold * 1.25)) {
      return 'no_change_in_roi_but_outside_changed';
    }
    if (unintendedOutside) return 'outside_roi_side_effect';
    return 'localized_to_roi';
  }
  if (changedSegments.length === 0 && maxChangedPct < 0.5 && maxWorstBlockDiff < blockThreshold) {
    return retimesCount > 0 ? 'retime_only' : 'identical';
  }
  const area = unionBbox ? unionBbox.w * unionBbox.h : 1;
  if (maxChangedPct < 10 || (area <= 0.35 && maxChangedPct < 25)) return 'localized_change';
  return 'widespread_change';
}

// ---------------------------------------------------------------------------
// Pure-Node RGBA overlay drawing helpers (badges, grid lines, diff boxes)
// ---------------------------------------------------------------------------

function createRgbaCanvas(width, height) {
  const buf = Buffer.alloc(width * height * 4);
  const setPx = (x, y, r, g, b, a) => {
    const xi = Math.trunc(x);
    const yi = Math.trunc(y);
    if (xi < 0 || yi < 0 || xi >= width || yi >= height) return;
    const idx = (yi * width + xi) * 4;
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
    buf[idx + 3] = a;
  };
  const fillRect = (x, y, w, h, rgba) => {
    const x0 = Math.max(0, Math.trunc(x));
    const y0 = Math.max(0, Math.trunc(y));
    const x1 = Math.min(width, Math.trunc(x + w));
    const y1 = Math.min(height, Math.trunc(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) setPx(px, py, rgba[0], rgba[1], rgba[2], rgba[3]);
    }
  };
  const strokeRect = (x, y, w, h, thickness, rgba, dashed = false) => {
    const t = Math.max(1, Math.trunc(thickness));
    const x0 = Math.max(0, Math.trunc(x));
    const y0 = Math.max(0, Math.trunc(y));
    const x1 = Math.min(width - 1, Math.trunc(x + w));
    const y1 = Math.min(height - 1, Math.trunc(y + h));
    if (x1 <= x0 || y1 <= y0) return;
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const onHoriz = py < y0 + t || py > y1 - t;
        const onVert = px < x0 + t || px > x1 - t;
        if (!onHoriz && !onVert) continue;
        if (dashed) {
          const spanPos = onHoriz ? px - x0 : py - y0;
          if (Math.floor(spanPos / 6) % 2 === 1) continue;
        }
        setPx(px, py, rgba[0], rgba[1], rgba[2], rgba[3]);
      }
    }
  };
  const drawBadge = (ox, oy, maxW, rawText, { scale = 1, accent = null } = {}) => {
    const text = String(rawText || '').toUpperCase();
    const s = Math.max(1, Math.trunc(scale));
    const charW = 6 * s;
    const padX = 5 * s;
    const padY = 2 * s;
    const maxChars = Math.max(1, Math.floor((maxW - padX * 2) / charW));
    const clipped = text.length > maxChars ? text.slice(0, maxChars) : text;
    const bw = Math.min(maxW, clipped.length * charW + padX * 2);
    const bh = 7 * s + padY * 2;
    fillRect(ox, oy, bw, bh, [10, 13, 20, 220]);
    if (accent) {
      fillRect(ox, oy, Math.max(3, 2 * s), bh, accent);
    }
    for (let c = 0; c < clipped.length; c++) {
      const glyph = PIXEL_FONT_5X7[clipped[c]] || PIXEL_FONT_5X7[' '];
      const gx = ox + padX + c * charW;
      const gy = oy + padY;
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row][col] !== '1') continue;
          for (let sy = 0; sy < s; sy++) {
            for (let sx = 0; sx < s; sx++) {
              setPx(gx + col * s + sx, gy + row * s + sy, 248, 250, 252, 255);
            }
          }
        }
      }
    }
  };
  return { buf, setPx, fillRect, strokeRect, drawBadge };
}

function renderContactSheetOverlayRgba(samples, cols, rows, tileW, tileH) {
  const W = cols * tileW;
  const H = rows * tileH;
  const canvas = createRgbaCanvas(W, H);
  const scale = tileW >= 360 ? 2 : 1;

  // Grid dividers
  for (let c = 1; c < cols; c++) {
    canvas.fillRect(c * tileW - 1, 0, 2, H, [255, 255, 255, 95]);
  }
  for (let r = 1; r < rows; r++) {
    canvas.fillRect(0, r * tileH - 1, W, 2, [255, 255, 255, 95]);
  }

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * tileW;
    const oy = row * tileH;
    const isPeak = s.reason === 'change_peak';
    const tag = `#${String(s.index).padStart(2, '0')}${isPeak ? '*' : ''} ${formatCompactBadgeTime(s.time)} F${s.frame}`;
    canvas.drawBadge(ox + 6, oy + 6, tileW - 12, tag, {
      scale,
      accent: isPeak ? [245, 158, 11, 255] : [56, 189, 248, 255],
    });
  }
  return canvas.buf;
}

function renderDiffSheetOverlayRgba(keyRows, panelW, panelH, roiBox = null) {
  const W = panelW * 3;
  const H = panelH * keyRows.length;
  const canvas = createRgbaCanvas(W, H);
  const scale = panelW >= 360 ? 2 : 1;

  // Vertical column dividers
  canvas.fillRect(panelW - 1, 0, 2, H, [255, 255, 255, 110]);
  canvas.fillRect(panelW * 2 - 1, 0, 2, H, [255, 255, 255, 110]);

  for (let r = 0; r < keyRows.length; r++) {
    const row = keyRows[r];
    const oy = r * panelH;
    if (r > 0) {
      canvas.fillRect(0, oy - 1, W, 2, [255, 255, 255, 125]);
    }
    const isRowChanged =
      row.changed_pct >= 0.5 || (Number(row.worst_block_diff) || 0) >= VISION_DEFAULTS.blockThreshold;
    const pctStr =
      row.changed_pct > 0 && row.changed_pct < 0.1
        ? '<0.1%'
        : `${Number(row.changed_pct || 0).toFixed(1)}%`;
    const beforeTag = `BEFORE ${formatCompactBadgeTime(row.before_time)}`;
    const afterTag = `AFTER ${formatCompactBadgeTime(row.time)} F${row.frame}`;
    const diffTag = `DIFF 4X ${pctStr}`;

    canvas.drawBadge(6, oy + 6, panelW - 12, beforeTag, { scale, accent: [148, 163, 184, 255] });
    canvas.drawBadge(panelW + 6, oy + 6, panelW - 12, afterTag, { scale, accent: [56, 189, 248, 255] });
    canvas.drawBadge(panelW * 2 + 6, oy + 6, panelW - 12, diffTag, {
      scale,
      accent: isRowChanged ? [239, 68, 68, 255] : [34, 197, 94, 255],
    });

    // Highlight distinct changed regions on the 4x DIFF panel (including typo-level block diffs)
    const boxesToDraw = Array.isArray(row.regions) && row.regions.length > 0
      ? row.regions
      : row.region_bbox
        ? [row.region_bbox]
        : [];
    if (boxesToDraw.length > 0 && isRowChanged) {
      for (const box of boxesToDraw) {
        const bx = panelW * 2 + Math.round(box.x * panelW);
        const by = oy + Math.round(box.y * panelH);
        const bw = Math.max(8, Math.round(box.w * panelW));
        const bh = Math.max(8, Math.round(box.h * panelH));
        canvas.strokeRect(bx, by, bw, bh, 2, [239, 68, 68, 245], false);
      }
    }

    // Draw dashed green ROI box on AFTER and DIFF panels when ROI is specified
    if (roiBox) {
      for (const baseX of [panelW, panelW * 2]) {
        const rx = baseX + Math.round(roiBox.x * panelW);
        const ry = oy + Math.round(roiBox.y * panelH);
        const rw = Math.max(8, Math.round(roiBox.w * panelW));
        const rh = Math.max(8, Math.round(roiBox.h * panelH));
        canvas.strokeRect(rx, ry, rw, rh, 2, [34, 197, 94, 235], true);
      }
    }
  }
  return canvas.buf;
}

// ---------------------------------------------------------------------------
// FFmpeg execution helpers
// ---------------------------------------------------------------------------

function resolveScanPlan(width, height, startSec, endSec, fps) {
  const safeW = Math.max(32, Number(width) || 320);
  const safeH = Math.max(32, Number(height) || 180);
  // 320px analysis side preserves typo-scale glyphs (~9 px for a 14x10 char at 720p) while keeping scan <300ms
  const scale = Math.min(320 / safeW, 320 / safeH, 1);
  const scanW = clampEven(safeW * scale, 32, 320);
  const scanH = clampEven(safeH * scale, 32, 320);

  const windowDur = Math.max(0, endSec - startSec);
  const nativeFps = Math.max(1, Number(fps) || 30);
  let scanFps;
  if (windowDur <= 0.05) {
    scanFps = Math.min(nativeFps, 15);
  } else if (windowDur * nativeFps <= 210) {
    // Clips <= ~7s @ 30fps scan every native frame (exact 1:1 frame alignment for flickers & retimes)
    scanFps = nativeFps;
  } else {
    // Clean harmonic rates so 0.1s / 0.25s / 0.5s / 1.0s trims align on exact integer indices
    const cleanRates = [20, 15, 10, 5, 4, 2, 1, 0.5, 0.25];
    scanFps = cleanRates.find((r) => r <= nativeFps && windowDur * r <= 220) || 0.25;
  }
  const maxFrames = Math.min(MAX_SCAN_FRAMES, Math.max(2, Math.ceil(windowDur * scanFps) + 4));

  return { scanW, scanH, scanFps: round3(scanFps), maxFrames };
}

function computeCoarseSignature(rgb, width, height) {
  const CW = 16;
  const CH = 8;
  const out = new Float32Array(CW * CH);
  const counts = new Uint16Array(CW * CH);
  for (let y = 0; y < height; y++) {
    const cy = Math.min(CH - 1, ((y * CH) / height) | 0);
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const cx = Math.min(CW - 1, ((x * CW) / width) | 0);
      const idx = (rowOff + x) * 3;
      const cell = cy * CW + cx;
      out[cell] += (rgb[idx] + rgb[idx + 1] + rgb[idx + 2]) * 0.333333;
      counts[cell]++;
    }
  }
  for (let i = 0; i < CW * CH; i++) {
    if (counts[i] > 0) out[i] /= counts[i];
  }
  return out;
}

function coarseSignatureDistance(sigA, sigB) {
  let sum = 0;
  for (let i = 0; i < sigA.length; i++) sum += Math.abs(sigA[i] - sigB[i]);
  return sum / sigA.length;
}

async function scanVideoRgbFrames(ffmpegBin, videoPath, { startSec, endSec, scanW, scanH, scanFps, maxFrames, withSignatures = false }) {
  const windowDur = Math.max(0.05, endSec - startSec);
  const frameBytes = scanW * scanH * 3;
  const maxBytes = maxFrames * frameBytes;
  const args = ['-v', 'error'];
  if (startSec > 0.001) args.push('-ss', startSec.toFixed(6));
  args.push(
    '-t', windowDur.toFixed(6),
    '-i', videoPath,
    '-vf',
    `fps=${scanFps}:start_time=0:round=near,` +
      `scale=${scanW}:${scanH}:flags=area:force_original_aspect_ratio=decrease,setsar=1,` +
      `pad=${scanW}:${scanH}:(ow-iw)/2:(oh-ih)/2:color=black,gblur=sigma=0.6`,
    '-frames:v', String(maxFrames),
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-'
  );

  const rawBuf = await runFfmpegRaw(ffmpegBin, args, {
    timeoutMs: 60000,
    maxBytes,
    minPartialBytes: frameBytes,
    label: 'ffmpeg scan',
  });

  const count = Math.floor(rawBuf.length / frameBytes);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const off = i * frameBytes;
    const rgb = rawBuf.subarray(off, off + frameBytes);
    frames.push({
      time: round3(startSec + i / scanFps),
      rgb,
      ...(withSignatures ? { sig: computeCoarseSignature(rgb, scanW, scanH) } : {}),
    });
  }
  return frames;
}

async function extractSingleScanRgb(ffmpegBin, videoPath, seekSec, scanW, scanH) {
  const frameBytes = scanW * scanH * 3;
  const vf = `scale=${scanW}:${scanH}:flags=area:force_original_aspect_ratio=decrease,setsar=1,pad=${scanW}:${scanH}:(ow-iw)/2:(oh-ih)/2:color=black,gblur=sigma=0.6`;
  try {
    const res = await execFileAsync(
      ffmpegBin,
      ['-v', 'error', '-ss', seekSec.toFixed(6), '-i', videoPath, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { env: AUGMENTED_ENV, encoding: 'buffer', maxBuffer: frameBytes * 4 + 65536, timeout: 30000 }
    );
    if (res.stdout && res.stdout.length >= frameBytes) return res.stdout.subarray(0, frameBytes);
  } catch {}
  return null;
}

/**
 * Use FFmpeg's native `mpdecimate` + `blackdetect` filters in a single fast pass
 * to identify non-duplicate visual state timestamps and black-frame intervals.
 */
async function probeNativeDistinctAndBlackFrames(ffmpegBin, videoPath, { startSec, endSec, scanFps }) {
  const windowDur = Math.max(0.05, endSec - startSec);
  const args = ['-hide_banner', '-nostats'];
  if (startSec > 0.001) args.push('-ss', startSec.toFixed(6));
  args.push(
    '-t', windowDur.toFixed(6),
    '-i', videoPath,
    '-an', '-sn', '-dn',
    '-vf',
    `fps=${scanFps}:start_time=0:round=near,scale=320:-2:flags=area,setsar=1,` +
      `blackdetect=d=0.05:pix_th=0.10,mpdecimate,showinfo`,
    '-f', 'null',
    '-'
  );
  let stderr = '';
  try {
    const res = await execFileAsync(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 45000,
    });
    stderr = String(res.stderr || '');
  } catch (err) {
    stderr = String(err?.stderr || '');
  }
  const distinctTimes = [];
  for (const m of stderr.matchAll(/pts_time:\s*([0-9.]+)/g)) {
    const t = round3(startSec + parseFloat(m[1]));
    if (Number.isFinite(t)) distinctTimes.push(t);
  }
  const blackIntervals = [];
  for (const m of stderr.matchAll(/black_start:\s*([0-9.]+)\s+black_end:\s*([0-9.]+)/g)) {
    const s = round3(startSec + parseFloat(m[1]));
    const e = round3(startSec + parseFloat(m[2]));
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      blackIntervals.push({ start: s, end: e });
    }
  }
  return { distinctTimes, blackIntervals };
}

/**
 * Adaptive PNG-vs-JPEG smaller-file selector for overview contact/diff sheets.
 * Flat UI grids stay tiny as PNG (e.g. 11 KB PNG vs 41 KB JPEG), while complex UI / live-action
 * sheets shrink 3x-5x as JPEG q4 (e.g. 472 KB PNG -> 139 KB JPEG). 1:1 ROI crops always stay PNG.
 */
async function finalizeOverviewImage(ffmpegBin, srcPngPath, targetPngPath = srcPngPath) {
  const pngStat = safeRegularFileStat(srcPngPath);
  if (!pngStat || pngStat.size === 0) {
    throw new Error(`ffmpeg failed to produce overview image: ${targetPngPath}`);
  }
  const jpgPath = targetPngPath.replace(/\.png$/i, '.jpg');
  const tmpJpg = join(dirname(targetPngPath), `.tmp_${process.pid}_${randomBytes(4).toString('hex')}.jpg`);
  const promotePng = () => {
    if (srcPngPath !== targetPngPath) {
      atomicReplaceSync(srcPngPath, targetPngPath);
    }
    if (jpgPath !== targetPngPath && existsSync(jpgPath)) {
      try { unlinkSync(jpgPath); } catch {}
    }
    return { finalPath: targetPngPath, fileSizeBytes: pngStat.size, format: 'png', mimeType: 'image/png' };
  };

  if (pngStat.size <= VISION_DEFAULTS.adaptiveJpegThresholdBytes) {
    return promotePng();
  }
  try {
    await execFileAsync(ffmpegBin, ['-v', 'error', '-y', '-i', srcPngPath, '-q:v', '4', tmpJpg], {
      env: AUGMENTED_ENV,
      timeout: 30000,
    });
    const jpgStat = safeRegularFileStat(tmpJpg);
    if (jpgStat && jpgStat.size > 0 && jpgStat.size < pngStat.size) {
      atomicReplaceSync(tmpJpg, jpgPath);
      try { unlinkSync(srcPngPath); } catch {}
      if (srcPngPath !== targetPngPath && existsSync(targetPngPath)) {
        try { unlinkSync(targetPngPath); } catch {}
      }
      return { finalPath: jpgPath, fileSizeBytes: jpgStat.size, format: 'jpeg', mimeType: 'image/jpeg' };
    }
  } catch {
    // Fall back to PNG below
  } finally {
    if (existsSync(tmpJpg)) {
      try { unlinkSync(tmpJpg); } catch {}
    }
  }
  return promotePng();
}

async function runFfmpegPipedOverlay(ffmpegBin, args, overlayRgba) {
  return await new Promise((resolveDone, rejectDone) => {
    const child = spawn(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 90000);
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveDone();
      else rejectDone(new Error(stderr.trim() || `ffmpeg overlay exited ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(overlayRgba);
  });
}

function resolveGridDimensions(count, videoW, videoH, maxWidth) {
  const isPortrait = videoH > videoW * 1.15;
  let cols;
  if (count <= 3) cols = count;
  else if (count === 4) cols = 2;
  else if (count <= 6) cols = 3;
  else if (count <= 8) cols = 4;
  else if (count === 9) cols = 3;
  else if (isPortrait) cols = Math.min(6, Math.ceil(Math.sqrt(count * 1.5)));
  else cols = 4;

  const rows = Math.ceil(count / cols);
  const capW = Math.max(320, Math.min(2560, Math.trunc(Number(maxWidth) || VISION_DEFAULTS.maxWidth)));
  const tileW = clampEven(capW / cols, 120, Math.max(120, capW));
  const tileH = clampEven((tileW * Math.max(videoH, 1)) / Math.max(videoW, 1), 68, 1200);
  return { cols, rows, tileW, tileH, sheetW: cols * tileW, sheetH: rows * tileH };
}

async function renderContactSheetImage(ffmpegBin, videoPath, meta, samples, outFile, maxWidth) {
  if (existsSync(outFile)) {
    try { unlinkSync(outFile); } catch {}
  }
  const { cols, rows, tileW, tileH, sheetW, sheetH } = resolveGridDimensions(
    samples.length,
    meta.width,
    meta.height,
    maxWidth
  );
  const overlayRgba = renderContactSheetOverlayRgba(samples, cols, rows, tileW, tileH);

  const runWithClamped = async (extraEndPad, useFill = true) => {
    const inArgs = [];
    const filterParts = [];
    const layoutParts = [];
    for (let i = 0; i < samples.length; i++) {
      const seekT = Math.max(0, Math.min(samples[i].time, Math.max(0, meta.duration - extraEndPad)));
      inArgs.push('-ss', seekT.toFixed(6), '-i', videoPath);
      filterParts.push(
        `[${i}:v]scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,setsar=1,` +
        `pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=0x0b0e14,` +
        `trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24[v${i}]`
      );
      const col = i % cols;
      const row = Math.floor(i / cols);
      layoutParts.push(`${col * tileW}_${row * tileH}`);
    }
    const ovIdx = samples.length;
    if (samples.length === 1) {
      filterParts.push(`[v0][${ovIdx}:v]overlay=0:0:eof_action=pass[out]`);
    } else {
      const inputsStr = samples.map((_, i) => `[v${i}]`).join('');
      const fillSuffix = useFill ? ':fill=0x0b0e14' : '';
      filterParts.push(`${inputsStr}xstack=inputs=${samples.length}:layout=${layoutParts.join('|')}${fillSuffix}[grid]`);
      filterParts.push(`[grid][${ovIdx}:v]overlay=0:0:eof_action=pass[out]`);
    }

    const args = [
      '-y',
      ...inArgs,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${sheetW}x${sheetH}`,
      '-i', 'pipe:0',
      '-filter_complex', filterParts.join(';'),
      '-map', '[out]',
      '-frames:v', '1',
      outFile,
    ];
    await runFfmpegPipedOverlay(ffmpegBin, args, overlayRgba);
  };

  let useFillOpt = true;
  const runCompat = async (extraEndPad) => {
    try {
      await runWithClamped(extraEndPad, useFillOpt);
    } catch (err) {
      if (useFillOpt && /Option ['"]?fill['"]? not found|Error setting option fill/i.test(String(err?.message || err))) {
        useFillOpt = false;
        await runWithClamped(extraEndPad, false);
        return;
      }
      throw err;
    }
  };

  try {
    await runCompat(1.25 / Math.max(meta.fps || 30, 1));
  } catch {
    // Fallback for VFR recordings where container duration slightly outruns last video packet
    await runCompat(Math.min(0.35, Math.max(0.05, meta.duration * 0.05)));
  }

  const finalized = await finalizeOverviewImage(ffmpegBin, outFile);
  return {
    path: finalized.finalPath,
    format: finalized.format,
    mime_type: finalized.mimeType,
    width: sheetW,
    height: sheetH,
    cols,
    rows,
    tile_width: tileW,
    tile_height: tileH,
    file_size_bytes: finalized.fileSizeBytes,
  };
}

async function renderDiffSheetImage(ffmpegBin, beforePath, afterPath, metaBefore, metaAfter, keyRows, outFile, maxWidth, roiBox) {
  const capW = Math.max(360, Math.min(1920, Math.trunc(Number(maxWidth) || VISION_DEFAULTS.maxWidth)));
  const panelW = clampEven(capW / 3, 120, 640);
  const panelH = clampEven((panelW * Math.max(metaAfter.height, 1)) / Math.max(metaAfter.width, 1), 68, 720);
  const sheetW = panelW * 3;
  const sheetH = panelH * keyRows.length;
  const overlayRgba = renderDiffSheetOverlayRgba(keyRows, panelW, panelH, roiBox);
  const tmpPng = join(dirname(outFile), `.tmp_${process.pid}_${randomBytes(4).toString('hex')}.png`);

  const runWithClamped = async (extraEndPadBefore, extraEndPadAfter) => {
    const inArgs = [];
    const filterParts = [];
    for (let r = 0; r < keyRows.length; r++) {
      const row = keyRows[r];
      const bSeek = Math.max(0, Math.min(Number(row.before_time) || 0, Math.max(0, (metaBefore.duration || 0) - extraEndPadBefore)));
      const aSeek = Math.max(0, Math.min(Number(row.time) || 0, Math.max(0, (metaAfter.duration || 0) - extraEndPadAfter)));
      const bi = r * 2;
      const ai = r * 2 + 1;
      inArgs.push('-ss', bSeek.toFixed(6), '-i', beforePath);
      inArgs.push('-ss', aSeek.toFixed(6), '-i', afterPath);
      filterParts.push(
        `[${bi}:v]scale=${panelW}:${panelH}:force_original_aspect_ratio=decrease,setsar=1,` +
        `pad=${panelW}:${panelH}:(ow-iw)/2:(oh-ih)/2:color=0x0b0e14,` +
        `trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24,split[a${r}1][a${r}2]`
      );
      filterParts.push(
        `[${ai}:v]scale=${panelW}:${panelH}:force_original_aspect_ratio=decrease,setsar=1,` +
        `pad=${panelW}:${panelH}:(ow-iw)/2:(oh-ih)/2:color=0x0b0e14,` +
        `trim=end_frame=1,setpts=PTS-STARTPTS,format=rgb24,split[b${r}1][b${r}2]`
      );
      filterParts.push(
        `[a${r}1][b${r}1]blend=all_mode=difference,` +
        `lutrgb=r='min(255\\,val*4)':g='min(255\\,val*4)':b='min(255\\,val*4)'[d${r}]`
      );
      filterParts.push(`[a${r}2][b${r}2][d${r}]hstack=inputs=3[row${r}]`);
    }

    const ovIdx = keyRows.length * 2;
    if (keyRows.length === 1) {
      filterParts.push(`[row0][${ovIdx}:v]overlay=0:0:eof_action=pass[out]`);
    } else {
      const stackInputs = keyRows.map((_, r) => `[row${r}]`).join('');
      filterParts.push(`${stackInputs}vstack=inputs=${keyRows.length}[stack]`);
      filterParts.push(`[stack][${ovIdx}:v]overlay=0:0:eof_action=pass[out]`);
    }

    const args = [
      '-y',
      ...inArgs,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${sheetW}x${sheetH}`,
      '-i', 'pipe:0',
      '-filter_complex', filterParts.join(';'),
      '-map', '[out]',
      '-frames:v', '1',
      tmpPng,
    ];
    await runFfmpegPipedOverlay(ffmpegBin, args, overlayRgba);
  };

  try {
    try {
      await runWithClamped(1.25 / Math.max(metaBefore.fps || 30, 1), 1.25 / Math.max(metaAfter.fps || 30, 1));
    } catch {
      // Fallback for VFR recordings where container duration slightly outruns last video packet
      await runWithClamped(
        Math.min(0.35, Math.max(0.05, (metaBefore.duration || 0) * 0.05)),
        Math.min(0.35, Math.max(0.05, (metaAfter.duration || 0) * 0.05))
      );
    }

    const finalized = await finalizeOverviewImage(ffmpegBin, tmpPng, outFile);
    return {
      path: finalized.finalPath,
      format: finalized.format,
      mime_type: finalized.mimeType,
      width: sheetW,
      height: sheetH,
      rows: keyRows.length,
      panel_width: panelW,
      panel_height: panelH,
      file_size_bytes: finalized.fileSizeBytes,
    };
  } finally {
    if (existsSync(tmpPng)) {
      try { unlinkSync(tmpPng); } catch {}
    }
  }
}

function resolveOutDir(videoPath, outputDir, defaultSubdir, allowExternalOutput) {
  const realVideo = realpathSync(resolve(expandTilde(videoPath)));
  const parentDir = dirname(realVideo);
  const stem = basename(realVideo, extname(realVideo));
  const fallback = join(parentDir, `.${stem}_${defaultSubdir}`);
  const outDir = !outputDir
    ? fallback
    : allowExternalOutput
      ? resolve(expandTilde(outputDir))
      : confineToParent(outputDir, parentDir);
  mkdirSync(outDir, { recursive: true });
  return { realVideo, parentDir, stem, outDir };
}

// ---------------------------------------------------------------------------
// Public API 1: Zero-annotation low-token video inspection
// ---------------------------------------------------------------------------

/**
 * Inspect any local video with zero prior annotations.
 * - Overview mode (default): scans video for motion/scene change peaks and renders ONE
 *   compact labeled contact-sheet PNG (minimal vision tokens).
 * - Targeted mode (when `timestamps` or `frames` provided, unless `mode: 'contact_sheet'`):
 *   extracts crisp individual PNGs downscaled to `maxWidth` + optional 1:1 native-pixel ROI crop.
 */
export async function inspectVideoFrames(
  videoPathOrMeta,
  {
    count = VISION_DEFAULTS.sampleCount,
    strategy = VISION_DEFAULTS.strategy,
    startSec = null,
    endSec = null,
    timestamps = null,
    frames = null,
    mode = null,
    cropBox = null,
    maxWidth = VISION_DEFAULTS.maxWidth,
    pixelThreshold = VISION_DEFAULTS.pixelThreshold,
    includeSubtitles = true,
    includeTranscript = false,
    whisperModelPath = null,
    whisperBinPath = null,
    outputDir = null,
    allowExternalOutput = false,
  } = {}
) {
  const meta = typeof videoPathOrMeta === 'string'
    ? await probeVideo(videoPathOrMeta)
    : normalizeVideoMetadata(videoPathOrMeta);
  const ffmpegBin = await requireFfmpeg();
  const { realVideo, stem, outDir } = resolveOutDir(meta.path, outputDir, 'vision_frames', allowExternalOutput);

  const safeFps = Math.max(Number(meta.fps) || 30, 1);
  const dur = Math.max(0, Number(meta.duration) || 0);
  const winStart = Math.max(0, Math.min(dur, Number.isFinite(Number(startSec)) && startSec !== null ? Number(startSec) : 0));
  const winEnd = Math.max(
    winStart,
    Math.min(dur, Number.isFinite(Number(endSec)) && endSec !== null ? Number(endSec) : dur)
  );
  const roi = normalizeNormalizedBox(cropBox);

  // Build explicit targets if caller specified timestamps[] or frames[]
  const explicitTimes = [];
  if (Array.isArray(timestamps) && timestamps.length > 0) {
    for (const t of timestamps) {
      const n = Number(t);
      if (Number.isFinite(n) && n >= 0) explicitTimes.push(clampSeekSec(n, dur, safeFps));
    }
  }
  if (Array.isArray(frames) && frames.length > 0) {
    for (const f of frames) {
      const n = Number(f);
      if (Number.isFinite(n) && n >= 0) explicitTimes.push(clampSeekSec(n / safeFps, dur, safeFps));
    }
  }

  const hasExplicit = explicitTimes.length > 0;
  const resolvedMode = mode === 'contact_sheet' || mode === 'frames'
    ? mode
    : hasExplicit
      ? 'frames'
      : 'contact_sheet';

  const attachTextTracks = async () => {
    const extras = {};
    if (includeSubtitles !== false) {
      const subs = await extractEmbeddedSubtitles(realVideo, { startSec: winStart, endSec: winEnd });
      if (subs && (subs.count > 0 || subs.bitmap_subtitle_skipped)) {
        extras.subtitles = subs;
      }
    }
    const wantWhisper = Boolean(includeTranscript) || process.env.VIDEO_ANNOTATOR_WHISPER_AUTO === '1';
    if (wantWhisper && !extras.subtitles?.count) {
      const tr = await extractLocalWhisperTranscript(realVideo, {
        hasAudio: Boolean(meta.has_audio),
        startSec: winStart,
        endSec: winEnd,
        whisperModelPath,
        whisperBinPath,
      });
      if (tr?.available) {
        extras.transcript = { source: tr.source, count: tr.count, cues: tr.cues };
      } else if (includeTranscript && tr?.reason) {
        extras.transcript_skipped = { reason: tr.reason, ...(tr.hint ? { hint: tr.hint } : {}) };
      }
    }
    return extras;
  };

  if (resolvedMode === 'frames') {
    const targets = (hasExplicit ? explicitTimes : selectSmartSampleTimestamps({
      startSec: winStart,
      endSec: winEnd,
      count: Math.min(count, MAX_EXPLICIT_TARGETS),
      strategy: 'uniform',
      fps: safeFps,
      duration: dur,
    }).map((s) => s.time)).slice(0, MAX_EXPLICIT_TARGETS);

    const capW = Number(maxWidth);
    const shouldScale = Number.isFinite(capW) && capW > 0 && meta.width > capW;
    const outW = shouldScale ? clampEven(capW, 64, meta.width) : meta.width;
    const outH = shouldScale ? clampEven((outW * meta.height) / Math.max(meta.width, 1), 64, meta.height) : meta.height;
    const opts = { env: AUGMENTED_ENV, timeout: 60000 };

    const extracted = [];
    for (let i = 0; i < targets.length; i++) {
      const t = round3(targets[i]);
      const frameIdx = toFrameIndex(t, safeFps);
      const prefix = `t${String(i + 1).padStart(2, '0')}_f${String(frameIdx).padStart(6, '0')}`;
      const imgFile = join(outDir, `${prefix}.png`);
      if (existsSync(imgFile)) {
        try { unlinkSync(imgFile); } catch {}
      }
      const vfArgs = shouldScale ? ['-vf', `scale=${outW}:${outH},setsar=1`] : ['-vf', 'setsar=1'];
      try {
        await execFileAsync(ffmpegBin, ['-y', '-ss', t.toFixed(6), '-i', realVideo, '-frames:v', '1', ...vfArgs, imgFile], opts);
      } catch {}
      let usedEof = false;
      if (!safeRegularFileStat(imgFile)?.size) {
        usedEof = true;
        await execFileAsync(ffmpegBin, ['-y', '-sseof', '-0.05', '-i', realVideo, '-frames:v', '1', ...vfArgs, imgFile], opts);
      }
      const st = safeRegularFileStat(imgFile);
      if (!st || st.size === 0) throw new Error(`Failed to extract frame at ${t}s`);

      let cropPath = null;
      let cropDims = null;
      if (roi && meta.width >= 32 && meta.height >= 32) {
        const cx = Math.max(0, Math.round(roi.x * meta.width)) & ~1;
        const cy = Math.max(0, Math.round(roi.y * meta.height)) & ~1;
        const cw = Math.max(32, Math.min(meta.width - cx, Math.round(roi.w * meta.width)) & ~1);
        const ch = Math.max(32, Math.min(meta.height - cy, Math.round(roi.h * meta.height)) & ~1);
        const candCrop = join(outDir, `${prefix}_crop.png`);
        const seekArgs = usedEof ? ['-sseof', '-0.05'] : ['-ss', t.toFixed(6)];
        await execFileAsync(ffmpegBin, ['-y', ...seekArgs, '-i', realVideo, '-frames:v', '1', '-vf', `crop=${cw}:${ch}:${cx}:${cy}`, candCrop], opts);
        if (safeRegularFileStat(candCrop)?.size > 0) {
          cropPath = candCrop;
          cropDims = { width: cw, height: ch, native_pixel_crop: true };
        }
      }

      extracted.push({
        index: i + 1,
        time: t,
        timecode: formatTimecode(t),
        frame: frameIdx,
        image_path: imgFile,
        width: outW,
        height: outH,
        file_size_bytes: st.size,
        ...(cropPath ? { crop_path: cropPath, crop_dimensions: cropDims } : {}),
      });
    }

    const trackExtras = await attachTextTracks();
    return {
      mode: 'frames',
      video: meta.name,
      video_metadata: {
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        duration: meta.duration,
        total_frames: meta.total_frames,
      },
      extracted_count: extracted.length,
      frames: extracted,
      ...trackExtras,
    };
  }

  // Contact-sheet overview mode
  const resolvedStrategy = SAMPLE_STRATEGIES.includes(strategy) ? strategy : VISION_DEFAULTS.strategy;
  let changePeaks = [];
  let distinctTimes = null;
  let blackIntervals = [];
  let scanInfo = null;

  if (!hasExplicit && resolvedStrategy !== 'uniform' && winEnd - winStart > 0.05) {
    const plan = resolveScanPlan(meta.width, meta.height, winStart, winEnd, safeFps);
    const [scanned, nativeDedup] = await Promise.all([
      scanVideoRgbFrames(ffmpegBin, realVideo, {
        startSec: winStart,
        endSec: winEnd,
        ...plan,
      }),
      probeNativeDistinctAndBlackFrames(ffmpegBin, realVideo, {
        startSec: winStart,
        endSec: winEnd,
        scanFps: plan.scanFps,
      }),
    ]);
    distinctTimes = nativeDedup.distinctTimes;
    blackIntervals = nativeDedup.blackIntervals;

    const deltas = [];
    for (let i = 1; i < scanned.length; i++) {
      const diff = measureRgbFrameDiff(scanned[i - 1].rgb, scanned[i].rgb, plan.scanW, plan.scanH, {
        pixelThreshold,
      });
      if (!diff) continue;
      deltas.push({
        time: scanned[i].time,
        timecode: formatTimecode(scanned[i].time),
        frame: toFrameIndex(scanned[i].time, safeFps),
        changed_pct: diff.changed_pct,
        mean_abs_diff: diff.mean_abs_diff,
        worst_block_diff: diff.worst_block_diff,
        ...(diff.region ? { region: diff.region } : {}),
      });
    }
    const adaptiveGap = Math.max(1 / plan.scanFps, Math.min(VISION_DEFAULTS.minPeakGapSec, (winEnd - winStart) / Math.max(count, 4)));
    changePeaks = detectChangePeaks(deltas, {
      minGapSec: adaptiveGap,
      maxPeaks: Math.min(12, Math.max(4, Math.trunc(Number(count) || VISION_DEFAULTS.sampleCount))),
    });
    scanInfo = {
      scanned_frames: scanned.length,
      scan_fps: plan.scanFps,
      detected_peaks: changePeaks.length,
      mpdecimate_distinct_states: distinctTimes.length,
      black_intervals_skipped: blackIntervals.length,
    };
  }

  const samples = hasExplicit
    ? explicitTimes.slice(0, VISION_DEFAULTS.maxSampleCount).map((t, i) => ({
        index: i + 1,
        time: round3(t),
        timecode: formatTimecode(t),
        frame: toFrameIndex(t, safeFps),
        reason: 'explicit',
      }))
    : selectSmartSampleTimestamps({
        startSec: winStart,
        endSec: winEnd,
        count,
        strategy: resolvedStrategy,
        peaks: changePeaks,
        distinctTimes,
        blackIntervals,
        fps: safeFps,
        duration: dur,
      });

  const sheetTag = `${Math.round(winStart * 10)}_${Math.round(winEnd * 10)}_${samples.length}`;
  const rawSheetPng = join(outDir, `${stem}_sheet_${sheetTag}.png`);
  const [renderedSheet, trackExtras] = await Promise.all([
    renderContactSheetImage(ffmpegBin, realVideo, meta, samples, rawSheetPng, maxWidth),
    attachTextTracks(),
  ]);
  const { path: finalSheetPath, mime_type: sheetMime, format: sheetFormat, ...sheetDims } = renderedSheet;

  return {
    mode: 'contact_sheet',
    video: meta.name,
    video_metadata: {
      width: meta.width,
      height: meta.height,
      fps: meta.fps,
      duration: meta.duration,
      total_frames: meta.total_frames,
    },
    strategy: hasExplicit ? 'explicit' : resolvedStrategy,
    window: { start_sec: round3(winStart), end_sec: round3(winEnd) },
    contact_sheet_path: finalSheetPath,
    contact_sheet_format: sheetFormat,
    contact_sheet_mime_type: sheetMime,
    contact_sheet_dimensions: sheetDims,
    ...(scanInfo ? { scan: scanInfo } : {}),
    change_peaks: changePeaks.slice(0, 8),
    tiles: samples,
    ...trackExtras,
    next_step_hint:
      'Inspect contact_sheet_path. To zoom into a detail at 1:1 native resolution, call inspect_video_frames with timestamps:[<sec>] and optional crop_box:{x,y,w,h}.',
  };
}

// ---------------------------------------------------------------------------
// Public API 2: Autonomous video-vs-video visual diff
// ---------------------------------------------------------------------------

/**
 * Autonomously compare two local videos (before vs after) with zero prior annotations.
 * Scans aligned timestamps, isolates changed segments + spatial bounding boxes + optional
 * ROI vs outside-ROI side effects, and renders ONE stacked BEFORE | AFTER | 4x DIFF PNG.
 */
export async function compareVideos(
  beforeVideoPath,
  afterVideoPath,
  {
    topK = VISION_DEFAULTS.diffTopK,
    timeOffsetSec = null,
    autoRetime = null,
    startSec = null,
    endSec = null,
    timestamps = null,
    roiBox = null,
    pixelThreshold = VISION_DEFAULTS.pixelThreshold,
    blockThreshold = VISION_DEFAULTS.blockThreshold,
    maxWidth = VISION_DEFAULTS.maxWidth,
    outputDir = null,
    allowExternalOutput = false,
  } = {}
) {
  const [metaBefore, metaAfter] = await Promise.all([probeVideo(beforeVideoPath), probeVideo(afterVideoPath)]);
  const ffmpegBin = await requireFfmpeg();
  const realBefore = realpathSync(resolve(expandTilde(metaBefore.path)));
  const { realVideo: realAfter, stem: afterStem, outDir } = resolveOutDir(
    metaAfter.path,
    outputDir,
    'video_diff',
    allowExternalOutput
  );

  const hasExplicitOffset = timeOffsetSec !== null && timeOffsetSec !== undefined && Number(timeOffsetSec) !== 0;
  const offset = Number(timeOffsetSec) || 0;
  const enableAutoRetime = autoRetime !== null && autoRetime !== undefined ? Boolean(autoRetime) : !hasExplicitOffset;
  const blkThresh = Math.max(1.5, Number(blockThreshold) || VISION_DEFAULTS.blockThreshold);
  const roi = normalizeNormalizedBox(roiBox);
  const safeFps = Math.max(Number(metaAfter.fps) || 30, 1);

  const metadataDiff = {
    before: {
      name: metaBefore.name,
      width: metaBefore.width,
      height: metaBefore.height,
      fps: metaBefore.fps,
      duration: metaBefore.duration,
      has_audio: metaBefore.has_audio,
    },
    after: {
      name: metaAfter.name,
      width: metaAfter.width,
      height: metaAfter.height,
      fps: metaAfter.fps,
      duration: metaAfter.duration,
      has_audio: metaAfter.has_audio,
    },
    resolution_changed: metaBefore.width !== metaAfter.width || metaBefore.height !== metaAfter.height,
    fps_delta: round3((metaAfter.fps || 0) - (metaBefore.fps || 0)),
    duration_delta_sec: round3((metaAfter.duration || 0) - (metaBefore.duration || 0)),
    audio_changed: Boolean(metaBefore.has_audio) !== Boolean(metaAfter.has_audio),
  };

  const overlapStart = Math.max(
    0,
    hasExplicitOffset ? offset : 0,
    Number.isFinite(Number(startSec)) && startSec !== null ? Number(startSec) : 0
  );
  const overlapEnd = Math.min(
    metaAfter.duration,
    enableAutoRetime ? metaBefore.duration + MAX_RETIME_SEARCH_SEC : metaBefore.duration + offset,
    Number.isFinite(Number(endSec)) && endSec !== null ? Number(endSec) : metaAfter.duration
  );

  if (overlapEnd <= overlapStart + 0.01) {
    return {
      verdict: 'no_overlap',
      identical: false,
      metadata_diff: metadataDiff,
      summary: {
        overlap_sec: 0,
        scanned_frames: 0,
        changed_segments_count: 0,
      },
      retimes: [],
      changed_segments: [],
      key_frames: [],
      diff_sheet_path: null,
    };
  }

  const plan = resolveScanPlan(metaAfter.width, metaAfter.height, overlapStart, overlapEnd, safeFps);
  const retimePad = enableAutoRetime ? MAX_RETIME_SEARCH_SEC : 0;
  const bScanStart = Math.max(0, overlapStart - offset - retimePad);
  const bScanEnd = Math.min(metaBefore.duration, Math.max(bScanStart + 0.05, overlapEnd - offset + retimePad));
  const bMaxFrames = Math.min(MAX_SCAN_FRAMES + Math.ceil(retimePad * 2 * plan.scanFps) + 4, Math.max(2, Math.ceil((bScanEnd - bScanStart) * plan.scanFps) + 4));

  const [framesBefore, framesAfter] = await Promise.all([
    scanVideoRgbFrames(ffmpegBin, realBefore, {
      startSec: bScanStart,
      endSec: bScanEnd,
      ...plan,
      maxFrames: bMaxFrames,
      withSignatures: enableAutoRetime,
    }),
    scanVideoRgbFrames(ffmpegBin, realAfter, {
      startSec: overlapStart,
      endSec: overlapEnd,
      ...plan,
      withSignatures: enableAutoRetime,
    }),
  ]);

  const findNearestBeforeIndex = (targetSec) => {
    if (!framesBefore.length) return -1;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let k = 0; k < framesBefore.length; k++) {
      const dist = Math.abs(framesBefore[k].time - targetSec);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = k;
      }
    }
    return bestDist <= Math.max(0.1, 0.75 / Math.max(plan.scanFps, 0.25)) ? bestIdx : -1;
  };

  let curOffset = offset;
  let lastMatchedBIdx = -1;
  const retimes = [];
  const series = [];
  let comparedCount = 0;
  let maxChangedPct = 0;
  let maxWorstBlockDiff = 0;
  let sumChangedPct = 0;
  let changedSampleCount = 0;
  let maxInsideRoiPct = 0;
  let maxOutsideRoiPct = 0;
  let maxInsideBlockDiff = 0;
  let maxOutsideBlockDiff = 0;
  let anyUnintendedOutside = false;
  const activeBoxes = [];

  const isCleanRetimeMatch = (candDiff, unalignedDiff) => {
    if (!candDiff) return false;
    if (candDiff.changed_pct < 0.5 && candDiff.worst_block_diff < blkThresh) return true;
    // Re-encoded trims (-ss ... -c:v libx264) carry minor I/P quantization jitter (~1% pixels)
    // relative to the unaligned mismatch: accept when error drops >75% and stays near threshold.
    if (
      unalignedDiff &&
      candDiff.changed_pct < 1.5 &&
      candDiff.worst_block_diff < blkThresh * 1.55 &&
      candDiff.mean_abs_diff < Math.max(1.2, unalignedDiff.mean_abs_diff * 0.25)
    ) {
      return true;
    }
    return false;
  };

  // Detect whether the current offset already resyncs cleanly within a short lookahead window.
  // Brief in-place edits/flicker fixes return to exact alignment at curOffset, whereas genuine
  // trims/insertions stay permanently shifted and never resync at curOffset.
  const resyncsAtCurrentOffset = (startIdx) => {
    const maxLook = Math.min(framesAfter.length - 1 - startIdx, Math.ceil(2.5 * Math.max(plan.scanFps, 1)));
    let cleanStreak = 0;
    for (let m = 1; m <= maxLook; m++) {
      const af = framesAfter[startIdx + m];
      const bi = findNearestBeforeIndex(af.time - curOffset);
      if (bi < 0) {
        cleanStreak = 0;
        continue;
      }
      if (af.sig && framesBefore[bi].sig && coarseSignatureDistance(af.sig, framesBefore[bi].sig) > 24) {
        cleanStreak = 0;
        continue;
      }
      const dm = measureRgbFrameDiff(framesBefore[bi].rgb, af.rgb, plan.scanW, plan.scanH, {
        pixelThreshold,
        blockThreshold: blkThresh,
        computeRegions: false,
      });
      if (dm.changed_pct < 0.5 && dm.worst_block_diff < blkThresh) {
        cleanStreak++;
        if (cleanStreak >= 2 || startIdx + m === framesAfter.length - 1) return true;
      } else {
        cleanStreak = 0;
      }
    }
    return false;
  };

  for (let i = 0; i < framesAfter.length; i++) {
    if (i > 0 && (i & 15) === 0) {
      await new Promise((r) => setImmediate(r));
    }
    const aFrame = framesAfter[i];
    const expectedBeforeSec = aFrame.time - curOffset;
    if (!enableAutoRetime && (expectedBeforeSec < -0.05 || expectedBeforeSec > metaBefore.duration + 0.05)) {
      continue;
    }
    let bIdx = findNearestBeforeIndex(expectedBeforeSec);
    let diff =
      bIdx >= 0
        ? measureRgbFrameDiff(framesBefore[bIdx].rgb, aFrame.rgb, plan.scanW, plan.scanH, {
            pixelThreshold,
            blockThreshold: blkThresh,
            roiBox: roi,
          })
        : null;

    const isMismatch =
      !diff ||
      diff.changed_pct >= 0.5 ||
      diff.mean_abs_diff >= 1.5 ||
      diff.worst_block_diff >= blkThresh;

    let matchedViaRetime = false;
    if (isMismatch && enableAutoRetime && framesBefore.length > 1 && aFrame.sig && !resyncsAtCurrentOffset(i)) {
      const cands = [];
      for (let k = 0; k < framesBefore.length; k++) {
        if (k === bIdx) continue;
        // Never rewind onto an already-consumed static frame (causes self-looping fake retimes on calm backgrounds)
        if (
          k <= lastMatchedBIdx &&
          k + 1 < framesBefore.length &&
          framesBefore[k].sig &&
          framesBefore[k + 1].sig &&
          coarseSignatureDistance(framesBefore[k].sig, framesBefore[k + 1].sig) < 1.5
        ) {
          continue;
        }
        const dt = Math.abs(framesBefore[k].time - expectedBeforeSec);
        if (dt > MAX_RETIME_SEARCH_SEC || dt < 0.85 / Math.max(plan.scanFps, 0.25)) continue;
        const rawDist = coarseSignatureDistance(aFrame.sig, framesBefore[k].sig);
        if (rawDist > 24) continue;
        const dist = rawDist + dt * 0.15;
        cands.push({ k, dist });
      }
      cands.sort((a, b) => a.dist - b.dist);

      for (const { k } of cands.slice(0, 6)) {
        const dk = measureRgbFrameDiff(framesBefore[k].rgb, aFrame.rgb, plan.scanW, plan.scanH, {
          pixelThreshold,
          blockThreshold: blkThresh,
          roiBox: roi,
          computeRegions: false,
        });
        if (!isCleanRetimeMatch(dk, diff)) continue;

        // Require sustained 2-frame match so a single coincidental frame never triggers a fake retime
        let sustained = true;
        if (i + 1 < framesAfter.length) {
          if (k + 1 >= framesBefore.length) {
            sustained = false;
          } else {
            const dkNext = measureRgbFrameDiff(
              framesBefore[k + 1].rgb,
              framesAfter[i + 1].rgb,
              plan.scanW,
              plan.scanH,
              { pixelThreshold, blockThreshold: blkThresh, roiBox: roi, computeRegions: false }
            );
            const rawNextB = findNearestBeforeIndex(framesAfter[i + 1].time - curOffset);
            const unalignedNext =
              rawNextB >= 0
                ? measureRgbFrameDiff(framesBefore[rawNextB].rgb, framesAfter[i + 1].rgb, plan.scanW, plan.scanH, {
                    pixelThreshold,
                    blockThreshold: blkThresh,
                    computeRegions: false,
                  })
                : diff;
            sustained = isCleanRetimeMatch(dkNext, unalignedNext);
          }
        }
        if (sustained) {
          const matchedBeforeSec = framesBefore[k].time;
          const shiftSec = round3(matchedBeforeSec - expectedBeforeSec);
          curOffset = round3(aFrame.time - matchedBeforeSec);
          bIdx = k;
          diff =
            dk.changed_pct >= 0.5 || dk.worst_block_diff >= blkThresh
              ? measureRgbFrameDiff(framesBefore[k].rgb, aFrame.rgb, plan.scanW, plan.scanH, {
                  pixelThreshold,
                  blockThreshold: blkThresh,
                  roiBox: roi,
                })
              : dk;
          matchedViaRetime = true;
          retimes.push({
            time: aFrame.time,
            timecode: formatTimecode(aFrame.time),
            frame: toFrameIndex(aFrame.time, safeFps),
            matched_before_time: matchedBeforeSec,
            shift_sec: Math.abs(shiftSec),
            signed_shift_sec: shiftSec,
            time_offset_sec: curOffset,
          });
          break;
        }
      }
    }

    if (bIdx < 0 || !diff) continue;
    if (bIdx > lastMatchedBIdx) lastMatchedBIdx = bIdx;
    // Normalize minor re-encode residual when aligned after an auto-detected retime
    if (
      (matchedViaRetime || retimes.length > 0) &&
      diff.changed_pct < 1.5 &&
      diff.worst_block_diff < blkThresh * 1.55 &&
      diff.mean_abs_diff < 2.2
    ) {
      diff = {
        ...diff,
        changed_pct: 0,
        mean_abs_diff: round2(Math.min(diff.mean_abs_diff, 0.4)),
        worst_block_diff: 0,
        region: null,
        regions: [],
      };
    }

    comparedCount++;
    const tAfter = aFrame.time;
    const tBefore = framesBefore[bIdx].time;
    if (diff.changed_pct > maxChangedPct) maxChangedPct = diff.changed_pct;
    if (diff.worst_block_diff > maxWorstBlockDiff) maxWorstBlockDiff = diff.worst_block_diff;
    sumChangedPct += diff.changed_pct;
    if (diff.changed_pct >= 0.5 || diff.mean_abs_diff >= 1.5 || diff.worst_block_diff >= blkThresh) {
      changedSampleCount++;
      if (diff.region) activeBoxes.push(diff.region);
    }
    if (diff.roi_metrics) {
      if (diff.roi_metrics.inside_roi_change_pct > maxInsideRoiPct) maxInsideRoiPct = diff.roi_metrics.inside_roi_change_pct;
      if (diff.roi_metrics.outside_roi_change_pct > maxOutsideRoiPct) maxOutsideRoiPct = diff.roi_metrics.outside_roi_change_pct;
      if ((diff.roi_metrics.inside_roi_worst_block_diff || 0) > maxInsideBlockDiff) {
        maxInsideBlockDiff = diff.roi_metrics.inside_roi_worst_block_diff;
      }
      if ((diff.roi_metrics.outside_roi_worst_block_diff || 0) > maxOutsideBlockDiff) {
        maxOutsideBlockDiff = diff.roi_metrics.outside_roi_worst_block_diff;
      }
      if (diff.roi_metrics.unintended_outside_change) anyUnintendedOutside = true;
    }
    series.push({
      time: tAfter,
      before_time: tBefore,
      timecode: formatTimecode(tAfter),
      frame: toFrameIndex(tAfter, safeFps),
      changed_pct: diff.changed_pct,
      mean_abs_diff: diff.mean_abs_diff,
      worst_block_diff: diff.worst_block_diff,
      region: diff.region,
      regions: diff.regions,
      ...(diff.roi_metrics ? { roi_metrics: diff.roi_metrics } : {}),
    });
  }

  const changedSegments = groupChangedSegments(series, {
    scanFps: plan.scanFps,
    minBlockDiff: blkThresh,
  });
  const unionBbox = unionBoxes(activeBoxes);
  const verdict = classifyDiffVerdict({
    changedSegments,
    maxChangedPct,
    maxWorstBlockDiff,
    blockThreshold: blkThresh,
    unionBbox,
    hasRoi: Boolean(roi),
    maxInsideRoiPct,
    maxOutsideRoiPct,
    maxInsideBlockDiff,
    maxOutsideBlockDiff,
    unintendedOutside: anyUnintendedOutside,
    retimesCount: retimes.length,
  });

  // Select up to topK visual proof rows for the stacked diff sheet
  const clampedTopK = Math.max(1, Math.min(VISION_DEFAULTS.maxDiffTopK, Math.trunc(Number(topK) || VISION_DEFAULTS.diffTopK)));
  let pickedRows = [];
  if (Array.isArray(timestamps) && timestamps.length > 0) {
    for (const rawT of timestamps.slice(0, clampedTopK)) {
      const t = clampSeekSec(Number(rawT), metaAfter.duration, safeFps);
      let nearest = series[0] || null;
      for (const s of series) {
        if (!nearest || Math.abs(s.time - t) < Math.abs(nearest.time - t)) nearest = s;
      }
      const alignedOffset = nearest ? nearest.time - nearest.before_time : curOffset;
      const tBefore = clampSeekSec(Math.max(0, t - alignedOffset), metaBefore.duration, metaBefore.fps);
      let measured = nearest
        ? {
            changed_pct: nearest.changed_pct,
            mean_abs_diff: nearest.mean_abs_diff,
            worst_block_diff: nearest.worst_block_diff,
            region: nearest.region,
            regions: nearest.regions,
            roi_metrics: nearest.roi_metrics,
          }
        : null;
      if (!nearest || Math.abs(nearest.time - t) > 0.5 / Math.max(plan.scanFps, 0.25)) {
        const [rgbB, rgbA] = await Promise.all([
          extractSingleScanRgb(ffmpegBin, realBefore, tBefore, plan.scanW, plan.scanH),
          extractSingleScanRgb(ffmpegBin, realAfter, t, plan.scanW, plan.scanH),
        ]);
        const exact = measureRgbFrameDiff(rgbB, rgbA, plan.scanW, plan.scanH, {
          pixelThreshold,
          blockThreshold: blkThresh,
          roiBox: roi,
        });
        if (exact) measured = exact;
      }
      pickedRows.push({
        time: round3(t),
        before_time: round3(tBefore),
        timecode: formatTimecode(t),
        frame: toFrameIndex(t, safeFps),
        changed_pct: measured ? measured.changed_pct : 0,
        mean_abs_diff: measured ? measured.mean_abs_diff : 0,
        worst_block_diff: measured ? measured.worst_block_diff : 0,
        region_bbox: measured?.region || null,
        regions: measured?.regions || [],
        ...(measured?.roi_metrics ? { roi_metrics: measured.roi_metrics } : {}),
      });
    }
  } else {
    const spreadGap = (overlapEnd - overlapStart) / Math.max(clampedTopK + 1, 2);
    const gap = Math.max(1 / plan.scanFps, Math.max(VISION_DEFAULTS.minPeakGapSec, spreadGap));
    const peaks = detectChangePeaks(series, {
      minGapSec: gap,
      maxPeaks: clampedTopK,
      minChangedPct: 0.5,
      minMeanDiff: 1.5,
      minBlockDiff: blkThresh,
    });
    if (peaks.length > 0) {
      peaks.sort((a, b) => a.time - b.time);
      pickedRows = peaks.map((p) => ({
        time: p.time,
        before_time: p.before_time,
        timecode: p.timecode,
        frame: p.frame,
        changed_pct: p.changed_pct,
        mean_abs_diff: p.mean_abs_diff,
        worst_block_diff: p.worst_block_diff,
        region_bbox: p.region || null,
        regions: p.regions || [],
        ...(p.roi_metrics ? { roi_metrics: p.roi_metrics } : {}),
      }));
    } else if (series.length > 0) {
      // Identical or retime-only pair: render up to 2 spot-check confirmation rows (25% and 75%)
      const idxs = series.length === 1 ? [0] : [Math.floor(series.length * 0.25), Math.floor(series.length * 0.75)];
      const uniq = [...new Set(idxs)].slice(0, clampedTopK);
      pickedRows = uniq.map((idx) => {
        const s = series[idx];
        return {
          time: s.time,
          before_time: s.before_time,
          timecode: s.timecode,
          frame: s.frame,
          changed_pct: s.changed_pct,
          mean_abs_diff: s.mean_abs_diff,
          worst_block_diff: s.worst_block_diff,
          region_bbox: s.region || null,
          ...(s.roi_metrics ? { roi_metrics: s.roi_metrics } : {}),
        };
      });
    }
  }

  let diffSheetPath = null;
  let diffSheetFormat = null;
  let diffSheetMime = null;
  let diffSheetDims = null;
  if (pickedRows.length > 0) {
    const beforeStem = basename(realBefore, extname(realBefore)).replace(/[^A-Za-z0-9_-]/g, '_');
    const cleanAfter = afterStem.replace(/[^A-Za-z0-9_-]/g, '_');
    const beforeStat = safeRegularFileStat(realBefore);
    const afterStat = safeRegularFileStat(realAfter);
    const diffHash = createHash('sha256')
      .update(
        `${realBefore}|${beforeStat ? `${beforeStat.size}:${Math.trunc(beforeStat.mtimeMs)}` : ''}|` +
        `${realAfter}|${afterStat ? `${afterStat.size}:${Math.trunc(afterStat.mtimeMs)}` : ''}|` +
        `${offset}|${round3(overlapStart)}|${round3(overlapEnd)}|${roi ? JSON.stringify(roi) : ''}`
      )
      .digest('hex')
      .slice(0, 8);
    const rawDiffPng = join(outDir, `${beforeStem}_vs_${cleanAfter}_${diffHash}_diff_sheet.png`);
    const rendered = await renderDiffSheetImage(
      ffmpegBin,
      realBefore,
      realAfter,
      metaBefore,
      metaAfter,
      pickedRows,
      rawDiffPng,
      maxWidth,
      roi
    );
    const { path: finalDiffPath, format, mime_type, ...restDims } = rendered;
    diffSheetPath = finalDiffPath;
    diffSheetFormat = format;
    diffSheetMime = mime_type;
    diffSheetDims = restDims;
  }

  const keyFrames = pickedRows.map((row, i) => ({
    row: i + 1,
    time: row.time,
    before_time: row.before_time,
    timecode: row.timecode,
    frame: row.frame,
    changed_pct: row.changed_pct,
    mean_abs_diff: row.mean_abs_diff,
    worst_block_diff: row.worst_block_diff,
    ...(row.region_bbox ? { region_bbox: row.region_bbox } : {}),
    ...(Array.isArray(row.regions) && row.regions.length > 1 ? { regions: row.regions } : {}),
    ...(row.roi_metrics ? { roi_metrics: row.roi_metrics } : {}),
  }));

  return {
    verdict,
    identical: verdict === 'identical',
    ...(retimes.length > 0 && changedSegments.length === 0 ? { content_identical_after_retime: true } : {}),
    duration_or_format_changed:
      metadataDiff.resolution_changed || Math.abs(metadataDiff.duration_delta_sec) > 0.25,
    metadata_diff: metadataDiff,
    summary: {
      overlap_sec: round3(overlapEnd - overlapStart),
      scanned_frames: comparedCount,
      scan_fps: plan.scanFps,
      changed_timeline_pct: comparedCount > 0 ? round1((changedSampleCount / comparedCount) * 100) : 0,
      max_changed_pct: round2(maxChangedPct),
      mean_changed_pct: comparedCount > 0 ? round2(sumChangedPct / comparedCount) : 0,
      max_worst_block_diff: round2(maxWorstBlockDiff),
      changed_segments_count: changedSegments.length,
      retimes_count: retimes.length,
      ...(unionBbox ? { union_changed_bbox: unionBbox } : {}),
      ...(roi
        ? {
            roi_box: roi,
            max_inside_roi_change_pct: maxInsideRoiPct,
            max_outside_roi_change_pct: maxOutsideRoiPct,
            max_inside_roi_worst_block_diff: round2(maxInsideBlockDiff),
            max_outside_roi_worst_block_diff: round2(maxOutsideBlockDiff),
            unintended_outside_change: anyUnintendedOutside,
          }
        : {}),
    },
    retimes,
    changed_segments: changedSegments,
    diff_sheet_path: diffSheetPath,
    ...(diffSheetFormat ? { diff_sheet_format: diffSheetFormat, diff_sheet_mime_type: diffSheetMime } : {}),
    ...(diffSheetDims ? { diff_sheet_dimensions: diffSheetDims } : {}),
    key_frames: keyFrames,
  };
}
