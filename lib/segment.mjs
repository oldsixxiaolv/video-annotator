/**
 * On-demand zero-reencode fMP4 segmenter for MediaSource Extensions (MSE) playback of huge (>96 MiB) videos.
 * Every HTTP request completes in ~40-60ms and immediately frees the socket — zero persistent HTTP streams!
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AUGMENTED_ENV, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

/**
 * Find the exact keyframe (pts_time, dts_time) that `ffmpeg -ss <targetSec>` will land on.
 */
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

/**
 * Remux a keyframe-aligned fragmented MP4 segment via `-c copy` (no transcoding) covering [targetSec, targetSec + durSec].
 * Returns `{ buffer, kfPts, kfDts, reqStart, segDuration }`.
 */
export async function extractMseSegment(
  videoPath,
  { startSec = 0, durSec = 6, hasAudio = true, totalDuration = 0, sizeBytes = 0, signal = undefined } = {}
) {
  const ffmpegBin = whichBin('ffmpeg');
  const ffprobeBin = whichBin('ffprobe');
  if (!ffmpegBin || !ffprobeBin) {
    throw new Error('ffmpeg/ffprobe not found in PATH');
  }

  const reqStart = Math.max(0, Number(startSec) || 0);
  let targetDur = Math.max(2, Math.min(12, Number(durSec) || 6));
  if (sizeBytes > 0 && totalDuration > 0) {
    const bytesPerSec = sizeBytes / totalDuration;
    if (bytesPerSec > 0) {
      const safeDur = Math.floor((24 * 1024 * 1024) / bytesPerSec);
      targetDur = Math.max(2, Math.min(targetDur, safeDur || 2));
    }
  }

  const { kfPts, kfDts } = await probeKeyframeAt(ffprobeBin, videoPath, reqStart, signal);
  // Guarantee segment covers at least from kfPts through reqStart + targetDur even on wide GOPs
  const spanFromKf = Math.max(targetDur, reqStart - kfPts + targetDur);
  const clampedDur =
    totalDuration > 0 ? Math.min(spanFromKf, Math.max(1, totalDuration - kfPts + 0.5)) : spanFromKf;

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

  return {
    buffer,
    kfPts,
    kfDts,
    reqStart,
    approxEnd: Math.min(totalDuration || kfPts + clampedDur, kfPts + clampedDur),
  };
}
