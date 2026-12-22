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
import { resolveMediaBin } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV, expandTilde, safeRegularFileStat } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

export const TRANSCODE_VIDEO_MIME = 'video/mp4; codecs="avc1.42E029"';
export const TRANSCODE_AV_MIME = 'video/mp4; codecs="avc1.42E029, mp4a.40.2"';
export const MAX_SEGMENT_CACHE_ENTRIES = 24;
export const MAX_SEGMENT_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_SINGLE_SEGMENT_CACHE_BYTES = 12 * 1024 * 1024;

const SEGMENT_LRU = new Map();
const STREAM_START_CACHE = new Map();
let segmentCacheBytes = 0;

export function clearMseSegmentCache() {
  SEGMENT_LRU.clear();
  STREAM_START_CACHE.clear();
  segmentCacheBytes = 0;
}

export function getMseSegmentCacheStats() {
  return { entries: SEGMENT_LRU.size, bytes: segmentCacheBytes };
}

function buildSegmentFileKey(videoPath, transcode, hasAudio, track = 'both') {
  try {
    const expanded = resolve(expandTilde(videoPath));
    const st = safeRegularFileStat(expanded);
    if (!st) return '';
    const real = realpathSync(expanded);
    return `${real}:${st.size}:${st.mtimeMs}:${transcode ? 1 : 0}:${hasAudio ? 1 : 0}:${track}`;
  } catch {
    return '';
  }
}

function buildStreamStartKey(videoPath) {
  try {
    const expanded = resolve(expandTilde(videoPath));
    const st = safeRegularFileStat(expanded);
    if (!st) return '';
    return `${realpathSync(expanded)}:${st.size}:${st.mtimeMs}`;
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
        tsOffset: entry.tsOffset,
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
      'stream=start_time:packet=pts_time,dts_time,flags',
      '-of',
      'json',
      videoPath,
    ],
    { env: AUGMENTED_ENV, maxBuffer: 4 * 1024 * 1024, timeout: 10000, signal }
  );

  let parsed = null;
  try {
    parsed = JSON.parse(String(stdout || '{}'));
  } catch {
    parsed = null;
  }
  const stRaw = parsed?.streams?.[0]?.start_time;
  const streamStart = Number.isFinite(Number(stRaw)) ? Number(stRaw) : 0;
  const packets = Array.isArray(parsed?.packets) ? parsed.packets : [];
  if (!packets.length) {
    return { kfPts: safeT, kfDts: safeT, streamStart };
  }
  const keyPkt = packets.find((p) => String(p?.flags || '').includes('K')) || packets[0];
  const kfPts = Number.isFinite(Number(keyPkt?.pts_time)) ? Number(keyPkt.pts_time) : safeT;
  const kfDts = Number.isFinite(Number(keyPkt?.dts_time)) ? Number(keyPkt.dts_time) : kfPts;
  return { kfPts, kfDts, streamStart };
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
    track = 'both',
    signal = undefined,
  } = {}
) {
  const [ffmpegBin, ffprobeBin] = await Promise.all([resolveMediaBin('ffmpeg'), resolveMediaBin('ffprobe')]);

  const normTrack = track === 'video' || track === 'audio' ? track : 'both';
  const reqStart = Math.max(0, Number(startSec) || 0);
  let targetDur = Math.max(2, Math.min(12, Number(durSec) || 6));
  const rawDur = Math.max(0.5, Number(durSec) || 6);
  const fileKey = buildSegmentFileKey(videoPath, transcode, hasAudio, normTrack);
  const startKey = buildStreamStartKey(videoPath);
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
    args.push('-write_tmcd', '0', '-muxpreload', '0', '-muxdelay', '0', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');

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
        tsOffset: reqStart,
        approxEnd,
        transcoded: true,
      });
    }
    return {
      buffer,
      kfPts: reqStart,
      kfDts: reqStart,
      tsOffset: reqStart,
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

  if (normTrack === 'audio') {
    const cachedStart = startKey && STREAM_START_CACHE.has(startKey) ? STREAM_START_CACHE.get(startKey) : null;
    let streamStart = cachedStart !== null ? cachedStart : 0;
    if (cachedStart === null) {
      const p0 = await probeKeyframeAt(ffprobeBin, videoPath, 0, signal);
      streamStart = p0.streamStart || 0;
      if (startKey) {
        if (STREAM_START_CACHE.size > 128) STREAM_START_CACHE.clear();
        STREAM_START_CACHE.set(startKey, streamStart);
      }
    }
    const audioStartRel = Math.max(0, reqStart - 0.15);
    const spanAudio = targetDur + (reqStart - audioStartRel) + 0.25;
    const clampedDur =
      totalDuration > 0 ? Math.min(spanAudio, Math.max(1, totalDuration - audioStartRel + 0.5)) : spanAudio;
    const aCacheKey = fileKey ? `${fileKey}:a:${audioStartRel.toFixed(3)}:${clampedDur.toFixed(2)}` : '';
    if (aCacheKey && SEGMENT_LRU.has(aCacheKey)) {
      const hit = SEGMENT_LRU.get(aCacheKey);
      promoteSegmentLru(aCacheKey, hit);
      return {
        buffer: hit.buffer,
        kfPts: hit.kfPts,
        kfDts: hit.kfDts,
        tsOffset: hit.tsOffset,
        reqStart,
        approxEnd: hit.approxEnd,
        transcoded: false,
        fromCache: true,
      };
    }
    const tsPad = Math.max(2, Math.ceil(Math.max(0, -streamStart) + 1));
    const tsOffset = -(tsPad + streamStart);
    const toSec = streamStart + audioStartRel + clampedDur;
    const args = [
      '-v', 'error',
      '-ss', audioStartRel.toFixed(6),
      '-i', videoPath,
      '-to', toSec.toFixed(3),
      '-copyts',
      '-avoid_negative_ts', 'disabled',
      '-output_ts_offset', tsPad.toFixed(3),
      '-use_editlist', '0',
      '-map', '0:a:0',
      '-c:a', 'copy',
      '-write_tmcd', '0',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont',
      '-f', 'mp4',
      'pipe:1',
    ];
    const { stdout } = await execFileAsync(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 20000,
      signal,
    });
    const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
    if (buffer.length === 0) {
      throw new Error(`Empty audio MSE segment at ${reqStart.toFixed(3)}s`);
    }
    const approxEnd = Math.min(totalDuration || audioStartRel + clampedDur, audioStartRel + clampedDur);
    if (aCacheKey) {
      storeSegmentCache(aCacheKey, {
        fileKey,
        buffer,
        kfPts: audioStartRel,
        kfDts: audioStartRel,
        tsOffset,
        approxEnd,
        transcoded: false,
      });
    }
    return {
      buffer,
      kfPts: audioStartRel,
      kfDts: audioStartRel,
      tsOffset,
      reqStart,
      approxEnd,
      transcoded: false,
      fromCache: false,
    };
  }

  const cachedStart = startKey && STREAM_START_CACHE.has(startKey) ? STREAM_START_CACHE.get(startKey) : null;
  let probeRes = await probeKeyframeAt(
    ffprobeBin,
    videoPath,
    cachedStart !== null ? Math.max(0, cachedStart + reqStart) : reqStart,
    signal
  );
  const streamStart = probeRes.streamStart || 0;
  if (startKey) {
    if (STREAM_START_CACHE.size > 128) STREAM_START_CACHE.clear();
    STREAM_START_CACHE.set(startKey, streamStart);
  }
  if (cachedStart === null && Math.abs(streamStart) > 0.05 && reqStart > 0) {
    probeRes = await probeKeyframeAt(ffprobeBin, videoPath, Math.max(0, streamStart + reqStart), signal);
  }
  const { kfPts: rawKfPts, kfDts: rawKfDts } = probeRes;
  const kfRel = Math.max(0, rawKfPts - streamStart);
  const kfDtsRel = rawKfDts - streamStart;
  const spanFromKf = Math.max(targetDur, reqStart - kfRel + targetDur);
  const clampedDur =
    totalDuration > 0 ? Math.min(spanFromKf, Math.max(1, totalDuration - kfRel + 0.5)) : spanFromKf;
  const kfCacheKey = fileKey ? `${fileKey}:kf:${kfRel.toFixed(3)}:${clampedDur.toFixed(2)}` : '';
  if (kfCacheKey && SEGMENT_LRU.has(kfCacheKey)) {
    const hit = SEGMENT_LRU.get(kfCacheKey);
    promoteSegmentLru(kfCacheKey, hit);
    return {
      buffer: hit.buffer,
      kfPts: hit.kfPts,
      kfDts: hit.kfDts,
      tsOffset: hit.tsOffset,
      reqStart,
      approxEnd: hit.approxEnd,
      transcoded: false,
      fromCache: true,
    };
  }

  // Preserve original per-stream PTS/DTS verbatim across B-frame GOPs and audio:
  // pad all timestamps by positive `tsPad` so negative B-frame DTS stays valid inside unsigned
  // ISO BMFF `tfdt` (`frag_discont`), disable edit-list re-shifting (`-use_editlist 0`), and
  // cancel `tsPad + streamStart` on the client via MSE `SourceBuffer.timestampOffset`.
  const tsPad = Math.max(2, Math.ceil(Math.max(0, -rawKfDts, -rawKfPts, -streamStart) + 1));
  const tsOffset = -(tsPad + streamStart);
  const toSec = rawKfPts + clampedDur;

  const args = [
    '-v',
    'error',
    '-ss',
    kfRel.toFixed(6),
    '-i',
    videoPath,
    '-to',
    toSec.toFixed(3),
    '-copyts',
    '-avoid_negative_ts',
    'disabled',
    '-output_ts_offset',
    tsPad.toFixed(3),
    '-use_editlist',
    '0',
    '-map',
    '0:v:0',
  ];
  if (hasAudio && normTrack === 'both') {
    args.push('-map', '0:a:0?');
  }
  args.push(
    '-c',
    'copy',
    '-write_tmcd',
    '0',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof+frag_discont',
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

  const approxEnd = Math.min(totalDuration || kfRel + clampedDur, kfRel + clampedDur);
  if (kfCacheKey) {
    storeSegmentCache(kfCacheKey, {
      fileKey,
      buffer,
      kfPts: kfRel,
      kfDts: kfDtsRel,
      tsOffset,
      approxEnd,
      transcoded: false,
    });
  }
  return {
    buffer,
    kfPts: kfRel,
    kfDts: kfDtsRel,
    tsOffset,
    reqStart,
    approxEnd,
    transcoded: false,
    fromCache: false,
  };
}
