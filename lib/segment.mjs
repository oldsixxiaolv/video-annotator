/**
 * On-demand fMP4 segmenter for MediaSource Extensions (MSE) playback.
 * - Mode 1 (`transcode: false`, default): zero-reencode `-c copy` keyframe-aligned fMP4 in ~40-60ms.
 * - Mode 2 (`transcode: true`): universal `libx264 ultrafast + aac` fMP4 transcode in ~80-150ms for
 *   non-browser-native formats (HEVC/hev1, ProRes, 10-bit, MKV, AC3/DTS, AVI, odd dimensions).
 * Every HTTP request completes quickly and immediately frees the socket — zero persistent HTTP streams!
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { ensureFfmpeg } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV, expandTilde, safeRegularFileStat, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

export const TRANSCODE_VIDEO_MIME = 'video/mp4; codecs="avc1.42E029"';
export const TRANSCODE_AV_MIME = 'video/mp4; codecs="avc1.42E029, mp4a.40.2"';
export const MAX_SEGMENT_CACHE_ENTRIES = 24;
export const MAX_SEGMENT_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_SINGLE_SEGMENT_CACHE_BYTES = 12 * 1024 * 1024;

const SEGMENT_LRU = new Map();
let segmentCacheBytes = 0;

export function clearMseSegmentCache() {
  SEGMENT_LRU.clear();
  segmentCacheBytes = 0;
}

export function getMseSegmentCacheStats() {
  return { entries: SEGMENT_LRU.size, bytes: segmentCacheBytes };
}

function buildSegmentFileKey(videoPath, transcode, hasAudio) {
  try {
    const expanded = resolve(expandTilde(videoPath));
    const st = safeRegularFileStat(expanded);
    if (!st) return '';
    const real = realpathSync(expanded);
    return `${real}:${st.size}:${st.mtimeMs}:${transcode ? 1 : 0}:${hasAudio ? 1 : 0}`;
  } catch {
    return '';
  }
}

function promoteSegmentLru(key, entry) {
  SEGMENT_LRU.delete(key);
  SEGMENT_LRU.set(key, entry);
}

function lookupSegmentRangeHit(fileKey, reqStart, minEnd) {
  if (!fileKey) return null;
  for (const [key, entry] of SEGMENT_LRU) {
    if (entry.fileKey !== fileKey) continue;
    if (reqStart >= entry.kfPts - 0.02 && entry.approxEnd >= minEnd) {
      promoteSegmentLru(key, entry);
      return {
        buffer: entry.buffer,
        kfPts: entry.kfPts,
        kfDts: entry.kfDts,
        reqStart,
        approxEnd: entry.approxEnd,
        transcoded: entry.transcoded,
        fromCache: true,
      };
    }
  }
  return null;
}

function storeSegmentCache(cacheKey, entry) {
  const len = entry?.buffer?.length || 0;
  if (!cacheKey || len <= 0 || len > MAX_SINGLE_SEGMENT_CACHE_BYTES) return;
  const prev = SEGMENT_LRU.get(cacheKey);
  if (prev) {
    segmentCacheBytes = Math.max(0, segmentCacheBytes - prev.buffer.length);
    SEGMENT_LRU.delete(cacheKey);
  }
  while (
    SEGMENT_LRU.size > 0 &&
    (SEGMENT_LRU.size >= MAX_SEGMENT_CACHE_ENTRIES || segmentCacheBytes + len > MAX_SEGMENT_CACHE_BYTES)
  ) {
    const oldestKey = SEGMENT_LRU.keys().next().value;
    const oldest = SEGMENT_LRU.get(oldestKey);
    SEGMENT_LRU.delete(oldestKey);
    if (oldest) segmentCacheBytes = Math.max(0, segmentCacheBytes - oldest.buffer.length);
  }
  SEGMENT_LRU.set(cacheKey, entry);
  segmentCacheBytes += len;
}

async function probeKeyframeAt(ffprobeBin, videoPath, targetSec, signal) {
  const safeT = Math.max(0, Number(targetSec) || 0);
  const { stdout } = await execFileAsync(
    ffprobeBin,
    [
      '-v',
      'error',
      '-read_intervals',
      `${safeT.toFixed(3)}%+0.15`,
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=pts_time,dts_time,flags',
      '-of',
      'csv=p=0',
      videoPath,
    ],
    { env: AUGMENTED_ENV, maxBuffer: 4 * 1024 * 1024, timeout: 10000, signal }
  );

  const lines = String(stdout || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (!lines.length) {
    return { kfPts: safeT, kfDts: safeT };
  }
  const keyLine = lines.find((l) => l.includes(',K')) || lines[0];
  const [ptsStr, dtsStr] = keyLine.split(',');
  const kfPts = Number.isFinite(Number(ptsStr)) ? Number(ptsStr) : safeT;
  const kfDts = Number.isFinite(Number(dtsStr)) ? Number(dtsStr) : kfPts;
  return { kfPts, kfDts };
}

export async function extractMseSegment(
  videoPath,
  {
    startSec = 0,
    durSec = 6,
    hasAudio = true,
    totalDuration = 0,
    sizeBytes = 0,
    transcode = false,
    signal = undefined,
  } = {}
) {
  let ffmpegBin = whichBin('ffmpeg');
  let ffprobeBin = whichBin('ffprobe');
  if (!ffmpegBin || !ffprobeBin) {
    await ensureFfmpeg();
    ffmpegBin = whichBin('ffmpeg');
    ffprobeBin = whichBin('ffprobe');
  }
  if (!ffmpegBin || !ffprobeBin) {
    throw new Error('ffmpeg/ffprobe not found in PATH');
  }

  const reqStart = Math.max(0, Number(startSec) || 0);
  let targetDur = Math.max(2, Math.min(12, Number(durSec) || 6));
  const rawDur = Math.max(0.5, Number(durSec) || 6);
  const fileKey = buildSegmentFileKey(videoPath, transcode, hasAudio);
  const minRunway = Math.min(2.0, rawDur * 0.5);
  const minEnd =
    totalDuration > 0 ? Math.min(Math.max(0, totalDuration - 0.05), reqStart + minRunway) : reqStart + minRunway;
  const rangeHit = lookupSegmentRangeHit(fileKey, reqStart, minEnd);
  if (rangeHit) return rangeHit;

  if (transcode) {
    // Frame-exact ultrafast baseline H.264 (no B-frames => pts === dts starting at 0, offset === reqStart)
    const txDur = Math.min(targetDur, 5);
    const clampedDur =
      totalDuration > 0 ? Math.min(txDur, Math.max(0.5, totalDuration - reqStart + 0.25)) : txDur;
    const args = [
      '-v',
      'error',
      '-ss',
      reqStart.toFixed(6),
      '-i',
      videoPath,
      '-t',
      clampedDur.toFixed(3),
      '-map',
      '0:v:0',
    ];
    if (hasAudio) args.push('-map', '0:a:0?');
    args.push(
      '-vf',
      'scale=trunc(min(1920\\,iw)/2)*2:trunc(min(1920\\,iw)/dar/2)*2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '22',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-level',
      '4.1',
      '-bf',
      '0',
      '-g',
      '30'
    );
    if (hasAudio) {
      args.push('-af', 'afade=t=in:st=0:d=0.004', '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k');
    }
    args.push('-muxpreload', '0', '-muxdelay', '0', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');

    const { stdout } = await execFileAsync(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30000,
      signal,
    });
    const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
    if (buffer.length === 0) {
      throw new Error(`Empty transcoded MSE segment at ${reqStart.toFixed(3)}s`);
    }
    const approxEnd = Math.min(totalDuration || reqStart + clampedDur, reqStart + clampedDur);
    if (fileKey) {
      storeSegmentCache(`${fileKey}:tx:${reqStart.toFixed(3)}:${clampedDur.toFixed(2)}`, {
        fileKey,
        buffer,
        kfPts: reqStart,
        kfDts: reqStart,
        approxEnd,
        transcoded: true,
      });
    }
    return {
      buffer,
      kfPts: reqStart,
      kfDts: reqStart,
      reqStart,
      approxEnd,
      transcoded: true,
      fromCache: false,
    };
  }

  if (sizeBytes > 0 && totalDuration > 0) {
    const bytesPerSec = sizeBytes / totalDuration;
    if (bytesPerSec > 0) {
      const safeDur = Math.floor((24 * 1024 * 1024) / bytesPerSec);
      targetDur = Math.max(2, Math.min(targetDur, safeDur || 2));
    }
  }

  const { kfPts, kfDts } = await probeKeyframeAt(ffprobeBin, videoPath, reqStart, signal);
  const spanFromKf = Math.max(targetDur, reqStart - kfPts + targetDur);
  const clampedDur =
    totalDuration > 0 ? Math.min(spanFromKf, Math.max(1, totalDuration - kfPts + 0.5)) : spanFromKf;
  const kfCacheKey = fileKey ? `${fileKey}:kf:${kfPts.toFixed(3)}:${clampedDur.toFixed(2)}` : '';
  if (kfCacheKey && SEGMENT_LRU.has(kfCacheKey)) {
    const hit = SEGMENT_LRU.get(kfCacheKey);
    promoteSegmentLru(kfCacheKey, hit);
    return {
      buffer: hit.buffer,
      kfPts: hit.kfPts,
      kfDts: hit.kfDts,
      reqStart,
      approxEnd: hit.approxEnd,
      transcoded: false,
      fromCache: true,
    };
  }

  const args = [
    '-v',
    'error',
    '-ss',
    Math.max(0, kfPts).toFixed(6),
    '-i',
    videoPath,
    '-t',
    clampedDur.toFixed(3),
    '-map',
    '0:v:0',
  ];
  if (hasAudio) {
    args.push('-map', '0:a:0?');
  }
  args.push(
    '-c',
    'copy',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1'
  );

  const { stdout } = await execFileAsync(ffmpegBin, args, {
    env: AUGMENTED_ENV,
    encoding: 'buffer',
    maxBuffer: 96 * 1024 * 1024,
    timeout: 25000,
    signal,
  });

  const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
  if (buffer.length === 0) {
    throw new Error(`Empty MSE segment at ${reqStart.toFixed(3)}s`);
  }

  const approxEnd = Math.min(totalDuration || kfPts + clampedDur, kfPts + clampedDur);
  if (kfCacheKey) {
    storeSegmentCache(kfCacheKey, {
      fileKey,
      buffer,
      kfPts,
      kfDts,
      approxEnd,
      transcoded: false,
    });
  }
  return {
    buffer,
    kfPts,
    kfDts,
    reqStart,
    approxEnd,
    transcoded: false,
    fromCache: false,
  };
}
