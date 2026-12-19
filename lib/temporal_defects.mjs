/**
 * Deterministic temporal UI defect detector (pure Node.js 20+ ESM, zero npm deps, local FFmpeg).
 *
 * Detects three classes of real defects that static screenshots and 1fps sampling routinely miss:
 *   1. aba_flicker  — 1-to-3 frame localized flash/blip where frame t differs from t-1 and returns to t-1.
 *   2. motion_stall — >= minStallFrames nearly-identical frames strictly sandwiched between active motion.
 *   3. instant_jump — single-frame localized layout shift / teleport with no ramp before or after.
 *
 * Renders 3-panel `t-1 | t | t+1` proof strip PNGs with exact `F<n> MM:SS.ms` labels and a red bbox
 * on frame `t`, using pure-Node RGBA compositing + local FFmpeg encoding (compatible with FFmpeg 4.1-9.x).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { confineToParent } from './exporter.mjs';
import { resolveMediaBin } from './ffmpeg_installer.mjs';
import { atomicReplaceSync, AUGMENTED_ENV, expandTilde } from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { formatTimecode } from './timecode.mjs';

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
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
});

const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function clampEven(val, minVal, maxVal) {
  const clamped = Math.max(minVal, Math.min(maxVal, Math.round(val)));
  return Math.max(minVal, clamped - (clamped % 2));
}

function chooseScanDims(srcW, srcH, scanWidth = 240) {
  const maxW = clampEven(Math.max(32, Math.min(640, Number(scanWidth) || 240)), 32, 640);
  const w0 = Math.max(1, Math.trunc(Number(srcW) || maxW));
  const h0 = Math.max(1, Math.trunc(Number(srcH) || Math.round((maxW * 9) / 16)));
  if (w0 <= maxW) {
    return { width: clampEven(w0, 2, maxW), height: clampEven(h0, 2, 1080) };
  }
  const scaledW = maxW;
  const scaledH = clampEven((scaledW * h0) / w0, 2, 1080);
  return { width: scaledW, height: scaledH };
}

function chooseBlockSize(width, height) {
  const m = Math.min(width, height);
  if (m >= 96) return 4;
  if (m >= 32) return 2;
  return 1;
}

/**
 * Downsample an rgb24 frame into a block-mean RGB Float32Array (suppresses DCT / mosquito noise).
 */
function computeBlockMeans(rgb, width, height, blockSize) {
  const gw = Math.max(1, Math.floor(width / blockSize));
  const gh = Math.max(1, Math.floor(height / blockSize));
  const total = gw * gh;
  const out = new Float32Array(total * 3);
  const area = blockSize * blockSize;

  for (let by = 0; by < gh; by++) {
    const py0 = by * blockSize;
    for (let bx = 0; bx < gw; bx++) {
      const px0 = bx * blockSize;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let dy = 0; dy < blockSize; dy++) {
        let off = ((py0 + dy) * width + px0) * 3;
        for (let dx = 0; dx < blockSize; dx++) {
          sr += rgb[off];
          sg += rgb[off + 1];
          sb += rgb[off + 2];
          off += 3;
        }
      }
      const bi = (by * gw + bx) * 3;
      out[bi] = sr / area;
      out[bi + 1] = sg / area;
      out[bi + 2] = sb / area;
    }
  }
  return out;
}

function blockDiffMap(bA, bB, totalBlocks) {
  const map = new Float32Array(totalBlocks);
  let sum = 0;
  for (let k = 0; k < totalBlocks; k++) {
    const i = k * 3;
    const d = (Math.abs(bA[i] - bB[i]) + Math.abs(bA[i + 1] - bB[i + 1]) + Math.abs(bA[i + 2] - bB[i + 2])) / 3;
    map[k] = d;
    sum += d;
  }
  return { map, meanDiff: totalBlocks > 0 ? sum / totalBlocks : 0 };
}

function regionMeanDiff(bA, bB, activeIndices) {
  if (!activeIndices.length) return 0;
  let sum = 0;
  for (let n = 0; n < activeIndices.length; n++) {
    const i = activeIndices[n] * 3;
    sum += (Math.abs(bA[i] - bB[i]) + Math.abs(bA[i + 1] - bB[i + 1]) + Math.abs(bA[i + 2] - bB[i + 2])) / 3;
  }
  return sum / activeIndices.length;
}

function regionActiveFraction(bA, bB, activeIndices, thresh) {
  if (!activeIndices.length) return 0;
  let hits = 0;
  for (let n = 0; n < activeIndices.length; n++) {
    const i = activeIndices[n] * 3;
    const d = (Math.abs(bA[i] - bB[i]) + Math.abs(bA[i + 1] - bB[i + 1]) + Math.abs(bA[i + 2] - bB[i + 2])) / 3;
    if (d >= thresh) hits++;
  }
  return hits / activeIndices.length;
}

/**
 * Measure block-diff statistics with optional isolated single-block noise suppression.
 */
function measureBlockPair(bA, bB, gw, gh, blockSize, width, height, threshold) {
  const total = gw * gh;
  const { map, meanDiff } = blockDiffMap(bA, bB, total);
  const rawActive = new Uint8Array(total);
  for (let k = 0; k < total; k++) {
    if (map[k] >= threshold) rawActive[k] = 1;
  }

  // On larger grids suppress isolated 1-block compression spikes (require >= 1 active 8-neighbor).
  const suppressIsolated = total >= 64;
  const activeIndices = [];
  let minBx = gw;
  let maxBx = -1;
  let minBy = gh;
  let maxBy = -1;
  let activeDiffSum = 0;
  let maxDiff = 0;

  for (let by = 0; by < gh; by++) {
    for (let bx = 0; bx < gw; bx++) {
      const k = by * gw + bx;
      const d = map[k];
      if (d > maxDiff) maxDiff = d;
      if (!rawActive[k]) continue;

      if (suppressIsolated) {
        let hasNeighbor = false;
        for (let ny = Math.max(0, by - 1); ny <= Math.min(gh - 1, by + 1) && !hasNeighbor; ny++) {
          for (let nx = Math.max(0, bx - 1); nx <= Math.min(gw - 1, bx + 1); nx++) {
            if (nx === bx && ny === by) continue;
            if (rawActive[ny * gw + nx]) {
              hasNeighbor = true;
              break;
            }
          }
        }
        if (!hasNeighbor) continue;
      }

      activeIndices.push(k);
      activeDiffSum += d;
      if (bx < minBx) minBx = bx;
      if (bx > maxBx) maxBx = bx;
      if (by < minBy) minBy = by;
      if (by > maxBy) maxBy = by;
    }
  }

  const activeCount = activeIndices.length;
  const activeRatio = total > 0 ? activeCount / total : 0;
  const activeMeanDiff = activeCount > 0 ? activeDiffSum / activeCount : 0;

  let bboxNorm = null;
  let bboxAreaRatio = 0;
  if (activeCount > 0) {
    const x0 = Math.max(0, minBx * blockSize);
    const y0 = Math.max(0, minBy * blockSize);
    const x1 = Math.min(width, (maxBx + 1) * blockSize);
    const y1 = Math.min(height, (maxBy + 1) * blockSize);
    const nw = (x1 - x0) / width;
    const nh = (y1 - y0) / height;
    bboxNorm = {
      x: round4(x0 / width),
      y: round4(y0 / height),
      w: round4(nw),
      h: round4(nh),
    };
    bboxAreaRatio = nw * nh;
  }

  return {
    meanDiff,
    maxDiff,
    activeIndices,
    activeCount,
    activeRatio,
    activeMeanDiff,
    bboxNorm,
    bboxAreaRatio,
  };
}

function bboxNormToPx(bboxNorm, srcWidth, srcHeight) {
  if (!bboxNorm) return null;
  return {
    x: Math.max(0, Math.round(bboxNorm.x * srcWidth)),
    y: Math.max(0, Math.round(bboxNorm.y * srcHeight)),
    w: Math.max(1, Math.round(bboxNorm.w * srcWidth)),
    h: Math.max(1, Math.round(bboxNorm.h * srcHeight)),
  };
}

function severityFromScore(kind, score) {
  if (kind === 'aba_flicker') return score >= 45 ? 'high' : score >= 24 ? 'medium' : 'low';
  if (kind === 'instant_jump') return score >= 50 ? 'high' : score >= 28 ? 'medium' : 'low';
  if (kind === 'motion_stall') return score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low';
  return 'medium';
}

function buildSummary(defects) {
  const counts = { aba_flicker: 0, motion_stall: 0, instant_jump: 0 };
  let hasHigh = false;
  for (const d of defects) {
    if (d.kind in counts) counts[d.kind]++;
    if (d.severity === 'high') hasHigh = true;
  }
  const total = defects.length;
  return {
    total,
    aba_flicker: counts.aba_flicker,
    motion_stall: counts.motion_stall,
    instant_jump: counts.instant_jump,
    status: total === 0 ? 'ok' : hasHigh ? 'fail' : 'warn',
  };
}

/**
 * Pure deterministic temporal defect analyzer over an in-memory sequence of rgb24 frames.
 * Used directly by unit tests (no FFmpeg required) and by `detectTemporalDefects`.
 *
 * @param {Array<Buffer|Uint8Array>} frames - Equal-sized raw rgb24 frame buffers
 * @param {number} width
 * @param {number} height
 * @param {object} [opts]
 */
export function analyzeFrameSequenceDefects(
  frames,
  width,
  height,
  {
    fps = 30,
    srcWidth = width,
    srcHeight = height,
    flickerThreshold = 14,
    jumpThreshold = 18,
    stallEps = 0.35,
    minStallFrames = 2,
    motionActiveFloor = 2.2,
    maxDefects = 16,
  } = {}
) {
  const safeFps = Number.isFinite(Number(fps)) && Number(fps) > 0 ? Number(fps) : 30;
  const n = Array.isArray(frames) ? frames.length : 0;
  const durationSec = round3(n / safeFps);
  const w = Math.max(1, Math.trunc(Number(width) || 0));
  const h = Math.max(1, Math.trunc(Number(height) || 0));
  const expectedBytes = w * h * 3;
  const cap = Math.max(1, Math.trunc(Number(maxDefects) || 16));

  if (n < 3 || w < 1 || h < 1) {
    return {
      width: w,
      height: h,
      fps: round3(safeFps),
      frames_scanned: n,
      duration_sec: durationSec,
      summary: buildSummary([]),
      defects: [],
    };
  }

  for (let i = 0; i < n; i++) {
    if (!frames[i] || frames[i].length < expectedBytes) {
      throw new Error(`Frame ${i} buffer too small: expected ${expectedBytes} bytes, got ${frames[i]?.length || 0}.`);
    }
  }

  const blockSize = chooseBlockSize(w, h);
  const gw = Math.max(1, Math.floor(w / blockSize));
  const gh = Math.max(1, Math.floor(h / blockSize));
  const totalBlocks = gw * gh;
  const minActiveBlocks = totalBlocks >= 64 ? 2 : 1;

  const blocks = frames.map((rgb) => computeBlockMeans(rgb, w, h, blockSize));
  const pairMeans = new Float32Array(n); // pairMeans[i] = meanDiff(i-1, i)
  for (let i = 1; i < n; i++) {
    let sum = 0;
    const bA = blocks[i - 1];
    const bB = blocks[i];
    for (let k = 0; k < totalBlocks; k++) {
      const off = k * 3;
      sum += (Math.abs(bA[off] - bB[off]) + Math.abs(bA[off + 1] - bB[off + 1]) + Math.abs(bA[off + 2] - bB[off + 2])) / 3;
    }
    pairMeans[i] = totalBlocks > 0 ? sum / totalBlocks : 0;
  }

  const rawDefects = [];
  const flickerClaimed = new Uint8Array(n);

  // 1. ABA Flicker (1-to-3 frame localized blip returning closely to t-1)
  for (let t = 1; t < n - 1; t++) {
    if (flickerClaimed[t]) continue;
    const pAB = measureBlockPair(blocks[t - 1], blocks[t], gw, gh, blockSize, w, h, flickerThreshold);
    if (pAB.activeCount < minActiveBlocks) continue;
    if (pAB.activeRatio < 0.002) continue;
    if (pAB.bboxAreaRatio >= 0.85) continue; // full-frame scene cut guard

    let matchedEnd = -1;
    let bestReturnDiff = Infinity;
    let bestBlipDiff = pAB.activeMeanDiff;

    const maxRet = Math.min(n - 1, t + 3);
    for (let ret = t + 1; ret <= maxRet; ret++) {
      // Every intermediate frame in the blip must stay elevated over baseline t-1 in the same region.
      let stayHigh = true;
      let minBlip = pAB.activeMeanDiff;
      for (let m = t; m < ret; m++) {
        const md = regionMeanDiff(blocks[t - 1], blocks[m], pAB.activeIndices);
        if (md < flickerThreshold) {
          stayHigh = false;
          break;
        }
        if (md < minBlip) minBlip = md;
      }
      if (!stayHigh) break;

      const returnRegionDiff = regionMeanDiff(blocks[t - 1], blocks[ret], pAB.activeIndices);
      const returnRatioLimit = 0.45 * minBlip;
      if (returnRegionDiff < returnRatioLimit && returnRegionDiff < flickerThreshold) {
        const returnActiveFrac = regionActiveFraction(blocks[t - 1], blocks[ret], pAB.activeIndices, flickerThreshold);
        if (returnActiveFrac < 0.25) {
          matchedEnd = ret - 1;
          bestReturnDiff = returnRegionDiff;
          bestBlipDiff = minBlip;
          break;
        }
      }
    }

    if (matchedEnd >= t) {
      const blipLen = matchedEnd - t + 1;
      for (let m = t; m <= matchedEnd; m++) flickerClaimed[m] = 1;
      rawDefects.push({
        kind: 'aba_flicker',
        frame: t,
        end_frame: matchedEnd,
        time: round3(t / safeFps),
        end_time: round3((matchedEnd + 1) / safeFps),
        bbox_norm: pAB.bboxNorm,
        bbox_px: bboxNormToPx(pAB.bboxNorm, srcWidth, srcHeight),
        score: round2(bestBlipDiff),
        severity: severityFromScore('aba_flicker', bestBlipDiff),
        description: `${blipLen}-frame localized flicker (diff ${round2(bestBlipDiff)} -> return ${round2(bestReturnDiff)}, area ${round2(pAB.bboxAreaRatio * 100)}%)`,
      });
      t = matchedEnd + 1; // jump past the returning frame to avoid re-triggering on trailing edge
    }
  }

  // 2. Motion Stall (>= minStallFrames nearly-identical consecutive frames sandwiched between active motion)
  const reqStallTransitions = Math.max(1, Math.trunc(Number(minStallFrames) || 2));
  let i = 1;
  while (i < n) {
    if (pairMeans[i] <= stallEps) {
      const rStart = i;
      while (i < n && pairMeans[i] <= stallEps) i++;
      const rEnd = i - 1;
      const runTransitions = rEnd - rStart + 1;
      // Note: runTransitions == K means K+1 identical consecutive frames (frame rStart-1 .. rEnd).
      if (runTransitions >= reqStallTransitions) {
        // Require active motion strictly before AND after, and exclude isolated single-frame cuts/jumps/flickers
        // so normal static UI holds between discrete transitions are never misclassified as motion stalls.
        const preLo = Math.max(1, rStart - 2);
        const preHi = rStart - 1;
        const postLo = rEnd + 1;
        const postHi = Math.min(n - 1, rEnd + 2);

        let preDiff = 0;
        let preIdx = -1;
        for (let k = preLo; k <= preHi; k++) {
          if (flickerClaimed[k] || flickerClaimed[k - 1]) continue;
          if (pairMeans[k] > preDiff) {
            preDiff = pairMeans[k];
            preIdx = k;
          }
        }
        let postDiff = 0;
        let postIdx = -1;
        for (let k = postLo; k <= postHi; k++) {
          if (flickerClaimed[k] || flickerClaimed[k - 1]) continue;
          if (pairMeans[k] > postDiff) {
            postDiff = pairMeans[k];
            postIdx = k;
          }
        }

        const isSustainedSide = (from, to) => {
          let active = 0;
          for (let k = Math.max(1, from); k <= Math.min(n - 1, to); k++) {
            if (flickerClaimed[k] || flickerClaimed[k - 1]) continue;
            if (pairMeans[k] >= 0.8) active++;
          }
          return active >= 2;
        };
        const preSustained = isSustainedSide(rStart - 3, rStart - 1);
        const postSustained = isSustainedSide(rEnd + 1, rEnd + 3);

        // Must be strictly sandwiched between sustained active motion; excludes static holds/intros/outros/cuts.
        if (preDiff >= motionActiveFloor && postDiff >= motionActiveFloor && preSustained && postSustained) {
          let bboxNorm = { x: 0, y: 0, w: 1, h: 1 };
          if (preIdx >= 1) {
            const pPre = measureBlockPair(blocks[preIdx - 1], blocks[preIdx], gw, gh, blockSize, w, h, Math.max(4, motionActiveFloor));
            const pPost = postIdx >= 1
              ? measureBlockPair(blocks[postIdx - 1], blocks[postIdx], gw, gh, blockSize, w, h, Math.max(4, motionActiveFloor))
              : null;
            if (pPre.bboxNorm && pPost?.bboxNorm) {
              const x0 = Math.min(pPre.bboxNorm.x, pPost.bboxNorm.x);
              const y0 = Math.min(pPre.bboxNorm.y, pPost.bboxNorm.y);
              const x1 = Math.max(pPre.bboxNorm.x + pPre.bboxNorm.w, pPost.bboxNorm.x + pPost.bboxNorm.w);
              const y1 = Math.max(pPre.bboxNorm.y + pPre.bboxNorm.h, pPost.bboxNorm.y + pPost.bboxNorm.h);
              bboxNorm = { x: round4(x0), y: round4(y0), w: round4(x1 - x0), h: round4(y1 - y0) };
            } else if (pPre.bboxNorm) {
              bboxNorm = pPre.bboxNorm;
            }
          }
          const stallStartFrame = rStart - 1;
          const stallEndFrame = rEnd;
          rawDefects.push({
            kind: 'motion_stall',
            frame: stallStartFrame,
            end_frame: stallEndFrame,
            time: round3(stallStartFrame / safeFps),
            end_time: round3((stallEndFrame + 1) / safeFps),
            bbox_norm: bboxNorm,
            bbox_px: bboxNormToPx(bboxNorm, srcWidth, srcHeight),
            score: round2(runTransitions),
            severity: severityFromScore('motion_stall', runTransitions),
            description: `${runTransitions + 1}-frame motion stall (${runTransitions} duplicate transitions, pre=${round2(preDiff)}, post=${round2(postDiff)})`,
          });
        }
      }
    } else {
      i++;
    }
  }

  // 3. Instant Jump (single-frame localized layout shift / teleport with no ramp before or after)
  const calmGlobalMax = Math.min(3.5, jumpThreshold * 0.22);
  for (let t = 2; t < n - 1; t++) {
    if (flickerClaimed[t] || flickerClaimed[t - 1] || flickerClaimed[t + 1]) continue;

    const pCurr = measureBlockPair(blocks[t - 1], blocks[t], gw, gh, blockSize, w, h, jumpThreshold);
    if (pCurr.activeCount < minActiveBlocks) continue;
    if (pCurr.bboxAreaRatio < 0.01 || pCurr.bboxAreaRatio > 0.70) continue;
    if (pCurr.activeRatio < 0.005 || pCurr.activeRatio > 0.70) continue;
    if (pCurr.activeMeanDiff < jumpThreshold) continue;

    const prevGlobal = pairMeans[t - 1];
    const nextGlobal = pairMeans[t + 1];
    if (prevGlobal > calmGlobalMax || nextGlobal > calmGlobalMax) continue;

    const prevRegion = regionMeanDiff(blocks[t - 2], blocks[t - 1], pCurr.activeIndices);
    const nextRegion = regionMeanDiff(blocks[t], blocks[t + 1], pCurr.activeIndices);
    if (prevRegion >= jumpThreshold * 0.35 || prevRegion >= 0.25 * pCurr.activeMeanDiff) continue;
    if (nextRegion >= jumpThreshold * 0.35 || nextRegion >= 0.25 * pCurr.activeMeanDiff) continue;

    rawDefects.push({
      kind: 'instant_jump',
      frame: t,
      end_frame: t,
      time: round3(t / safeFps),
      end_time: round3((t + 1) / safeFps),
      bbox_norm: pCurr.bboxNorm,
      bbox_px: bboxNormToPx(pCurr.bboxNorm, srcWidth, srcHeight),
      score: round2(pCurr.activeMeanDiff),
      severity: severityFromScore('instant_jump', pCurr.activeMeanDiff),
      description: `Single-frame localized jump (diff ${round2(pCurr.activeMeanDiff)}, area ${round2(pCurr.bboxAreaRatio * 100)}%, pre=${round2(prevRegion)}, post=${round2(nextRegion)})`,
    });
  }

  rawDefects.sort((a, b) => (a.frame !== b.frame ? a.frame - b.frame : b.score - a.score));
  const defects = rawDefects.slice(0, cap).map((d, idx) => ({
    id: `D${String(idx + 1).padStart(2, '0')}`,
    ...d,
    strip_path: null,
  }));

  return {
    width: w,
    height: h,
    fps: round3(safeFps),
    frames_scanned: n,
    duration_sec: durationSec,
    summary: buildSummary(defects),
    defects,
  };
}

async function decodeVideoFramesRgb24(ffmpegBin, videoPath, scanW, scanH, maxFrames) {
  const frameBytes = scanW * scanH * 3;
  const maxBytes = maxFrames * frameBytes;
  const vf = `scale=${scanW}:${scanH}:flags=area:force_original_aspect_ratio=decrease,setsar=1,pad=${scanW}:${scanH}:(ow-iw)/2:(oh-ih)/2:color=black`;
  const args = [
    '-v', 'error',
    '-i', videoPath,
    '-vf', vf,
    '-frames:v', String(maxFrames),
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-',
  ];

  const rawBuf = await new Promise((resolveDone, rejectDone) => {
    const child = spawn(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let total = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 90000);
    child.stdout.on('data', (chunk) => {
      if (total >= maxBytes) return;
      const need = maxBytes - total;
      const slice = chunk.length > need ? chunk.subarray(0, need) : chunk;
      chunks.push(slice);
      total += slice.length;
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 || total >= frameBytes) resolveDone(Buffer.concat(chunks, total));
      else rejectDone(new Error(stderr.trim() || `ffmpeg decode exited ${code}`));
    });
  });

  const count = Math.floor(rawBuf.length / frameBytes);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const off = i * frameBytes;
    frames.push(rawBuf.subarray(off, off + frameBytes));
  }
  return frames;
}

async function decodeSpecificFramesRgb24(ffmpegBin, videoPath, frameIndices, tileW, tileH) {
  const uniqueSorted = [...new Set(frameIndices.map((f) => Math.max(0, Math.trunc(f))))].sort((a, b) => a - b);
  const selectExpr = uniqueSorted.map((f) => `eq(n\\,${f})`).join('+');
  const vf = `select='${selectExpr}',scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,setsar=1,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=black`;
  const frameBytes = tileW * tileH * 3;
  const maxBytes = uniqueSorted.length * frameBytes;

  const rawBuf = await new Promise((resolveDone, rejectDone) => {
    const child = spawn(
      ffmpegBin,
      ['-v', 'error', '-i', videoPath, '-vf', vf, '-frames:v', String(uniqueSorted.length), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { env: AUGMENTED_ENV, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    const chunks = [];
    let total = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 60000);
    child.stdout.on('data', (chunk) => {
      if (total >= maxBytes) return;
      const need = maxBytes - total;
      chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
      total += Math.min(chunk.length, need);
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 || total >= frameBytes) resolveDone(Buffer.concat(chunks, total));
      else rejectDone(new Error(stderr.trim() || `ffmpeg select exited ${code}`));
    });
  });

  const byFrame = new Map();
  for (let i = 0; i < uniqueSorted.length; i++) {
    const off = i * frameBytes;
    if (off + frameBytes <= rawBuf.length) {
      byFrame.set(uniqueSorted[i], rawBuf.subarray(off, off + frameBytes));
    }
  }
  return byFrame;
}

function drawRectOnRgb(buf, width, height, x, y, w, h, rgb, alpha = 1.0) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(width, Math.round(x + w));
  const y1 = Math.min(height, Math.round(y + h));
  const inv = 1 - alpha;
  for (let py = y0; py < y1; py++) {
    let off = (py * width + x0) * 3;
    for (let px = x0; px < x1; px++) {
      if (alpha >= 1) {
        buf[off] = rgb[0];
        buf[off + 1] = rgb[1];
        buf[off + 2] = rgb[2];
      } else {
        buf[off] = Math.round(buf[off] * inv + rgb[0] * alpha);
        buf[off + 1] = Math.round(buf[off + 1] * inv + rgb[1] * alpha);
        buf[off + 2] = Math.round(buf[off + 2] * inv + rgb[2] * alpha);
      }
      off += 3;
    }
  }
}

function strokeRectOnRgb(buf, width, height, x, y, w, h, rgb, thickness = 2) {
  const t = Math.max(1, Math.trunc(thickness));
  drawRectOnRgb(buf, width, height, x, y, w, t, rgb);
  drawRectOnRgb(buf, width, height, x, y + h - t, w, t, rgb);
  drawRectOnRgb(buf, width, height, x, y, t, h, rgb);
  drawRectOnRgb(buf, width, height, x + w - t, y, t, h, rgb);
}

function drawBadgeOnRgb(buf, width, height, ox, oy, maxW, rawText, accentRgb = [239, 68, 68], scale = 1) {
  const text = String(rawText || '').toUpperCase();
  const s = Math.max(1, Math.trunc(scale));
  const charW = 6 * s;
  const padX = 4 * s;
  const padY = 2 * s;
  const maxChars = Math.max(1, Math.floor((maxW - padX * 2) / charW));
  const clipped = text.length > maxChars ? text.slice(0, maxChars) : text;
  const bw = Math.min(maxW, clipped.length * charW + padX * 2);
  const bh = 7 * s + padY * 2;
  drawRectOnRgb(buf, width, height, ox, oy, bw, bh, [10, 13, 20], 0.85);
  drawRectOnRgb(buf, width, height, ox, oy, Math.max(2, 2 * s), bh, accentRgb, 1.0);

  for (let c = 0; c < clipped.length; c++) {
    const glyph = PIXEL_FONT_5X7[clipped[c]] || PIXEL_FONT_5X7[' '];
    const gx = ox + padX + c * charW;
    const gy = oy + padY;
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] !== '1') continue;
        drawRectOnRgb(buf, width, height, gx + col * s, gy + row * s, s, s, [248, 250, 252], 1.0);
      }
    }
  }
}

async function encodeRgb24ToPng(ffmpegBin, rgbBuf, width, height, outPath) {
  const tmpPath = join(dirname(outPath), `.tmp_strip_${process.pid}_${Math.random().toString(16).slice(2)}.png`);
  try {
    await new Promise((resolveDone, rejectDone) => {
      const child = spawn(
        ffmpegBin,
        ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', '-', '-frames:v', '1', tmpPath],
        { env: AUGMENTED_ENV, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }
      );
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 30000);
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectDone(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolveDone();
        else rejectDone(new Error(stderr.trim() || `ffmpeg png encode exited ${code}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(rgbBuf);
    });
    atomicReplaceSync(tmpPath, outPath);
  } finally {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
  }
}

async function renderDefectProofStrip(ffmpegBin, videoPath, defect, meta, framesScanned, outPath) {
  const tileW = clampEven(Math.min(420, Math.max(200, meta.width || 320)), 160, 480);
  const tileH = clampEven((tileW * Math.max(meta.height || 180, 1)) / Math.max(meta.width || 320, 1), 90, 480);
  const gap = 2;
  const sheetW = tileW * 3 + gap * 2;
  const sheetH = tileH;

  const fPrev = Math.max(0, defect.frame - 1);
  const fCurr = Math.min(framesScanned - 1, Math.max(0, defect.frame));
  const fNext = Math.min(framesScanned - 1, defect.end_frame + 1);
  const panelFrames = [fPrev, fCurr, fNext];
  const panelTags = [
    `F${fPrev} ${formatTimecode(fPrev / meta.fps)}`,
    `F${fCurr} ${formatTimecode(fCurr / meta.fps)} ${defect.kind.toUpperCase()}`,
    `F${fNext} ${formatTimecode(fNext / meta.fps)}`,
  ];

  const byFrame = await decodeSpecificFramesRgb24(ffmpegBin, videoPath, panelFrames, tileW, tileH);
  const canvas = Buffer.alloc(sheetW * sheetH * 3, 24);

  for (let p = 0; p < 3; p++) {
    const ox = p * (tileW + gap);
    const frameRgb = byFrame.get(panelFrames[p]);
    if (frameRgb) {
      for (let y = 0; y < tileH; y++) {
        const srcOff = y * tileW * 3;
        const dstOff = (y * sheetW + ox) * 3;
        frameRgb.copy(canvas, dstOff, srcOff, srcOff + tileW * 3);
      }
    }
    if (p === 1 && defect.bbox_norm) {
      const bx = ox + Math.floor(defect.bbox_norm.x * tileW);
      const by = Math.floor(defect.bbox_norm.y * tileH);
      const bw = Math.max(6, Math.ceil(defect.bbox_norm.w * tileW));
      const bh = Math.max(6, Math.ceil(defect.bbox_norm.h * tileH));
      strokeRectOnRgb(canvas, sheetW, sheetH, bx - 1, by - 1, bw + 2, bh + 2, [239, 68, 68], 2);
    }
    const accent = p === 1 ? [239, 68, 68] : [56, 189, 248];
    drawBadgeOnRgb(canvas, sheetW, sheetH, ox + 5, 5, tileW - 10, panelTags[p], accent, 1);
  }

  await encodeRgb24ToPng(ffmpegBin, canvas, sheetW, sheetH, outPath);
}

/**
 * Scan a video file once via FFmpeg and deterministically detect temporal UI defects.
 *
 * @param {string} videoPath
 * @param {object} [opts]
 */
export async function detectTemporalDefects(
  videoPath,
  {
    scanWidth = 240,
    maxFrames = 600,
    flickerThreshold = 14,
    jumpThreshold = 18,
    stallEps = 0.35,
    minStallFrames = 2,
    maxDefects = 16,
    outputDir = null,
    renderStrips = true,
    allowExternalOutput = false,
  } = {}
) {
  const realVideo = realpathSync(resolve(expandTilde(String(videoPath || ''))));
  const meta = await probeVideo(realVideo);
  const ffmpegBin = await resolveMediaBin('ffmpeg');

  const { width: scanW, height: scanH } = chooseScanDims(meta.width, meta.height, scanWidth);
  const cappedFrames = Math.max(3, Math.min(3600, Math.trunc(Number(maxFrames) || 600)));

  const frames = await decodeVideoFramesRgb24(ffmpegBin, realVideo, scanW, scanH, cappedFrames);
  const analysis = analyzeFrameSequenceDefects(frames, scanW, scanH, {
    fps: meta.fps,
    srcWidth: meta.width,
    srcHeight: meta.height,
    flickerThreshold,
    jumpThreshold,
    stallEps,
    minStallFrames,
    maxDefects,
  });

  if (renderStrips && analysis.defects.length > 0) {
    const parentDir = dirname(realVideo);
    const stem = basename(realVideo, extname(realVideo));
    const defaultDir = join(parentDir, '.va_defects');
    const outDir = !outputDir
      ? defaultDir
      : allowExternalOutput
        ? resolve(expandTilde(outputDir))
        : confineToParent(outputDir, parentDir);
    mkdirSync(outDir, { recursive: true });

    for (const d of analysis.defects) {
      const stripName = `${stem}_${d.id}_${d.kind}_f${d.frame}.png`;
      const stripPath = join(outDir, stripName);
      try {
        await renderDefectProofStrip(ffmpegBin, realVideo, d, meta, analysis.frames_scanned, stripPath);
        d.strip_path = stripPath;
      } catch {
        d.strip_path = null;
      }
    }
  }

  return {
    video_path: realVideo,
    ...analysis,
  };
}
