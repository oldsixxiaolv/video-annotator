/**
 * On-demand fMP4 segmenter for MediaSource Extensions (MSE) playback.
 * - Mode 1 (`transcode: false`, default): zero-reencode `-c copy` keyframe-aligned fMP4 in ~40-60ms.
 * - Mode 2 (`transcode: true`): universal `libx264 ultrafast + aac` fMP4 transcode in ~80-150ms for
 *   non-browser-native formats (HEVC/hev1, ProRes, 10-bit, MKV, AC3/DTS, AVI, odd dimensions).
 * Every HTTP request completes quickly and immediately frees the socket — zero persistent HTTP streams!
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureFfmpeg } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

export const TRANSCODE_VIDEO_MIME = 'video/mp4; codecs="avc1.42E01F"';
export const TRANSCODE_AV_MIME = 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';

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
      '3.1',
      '-bf',
      '0',
      '-g',
      '30'
    );
    if (hasAudio) {
      args.push('-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k');
    }
    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');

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
    return {
      buffer,
      kfPts: reqStart,
      kfDts: reqStart,
      reqStart,
      approxEnd: Math.min(totalDuration || reqStart + clampedDur, reqStart + clampedDur),
      transcoded: true,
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
    transcoded: false,
  };
}
