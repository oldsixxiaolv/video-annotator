/**
 * On-demand zero-reencode fMP4 segmenter for MediaSource Extensions (MSE) playback of huge (>96 MiB) videos.
 * Every HTTP request completes in ~40-60ms and immediately frees the socket — zero persistent HTTP streams!
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AUGMENTED_ENV, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

/** Hard cap on one segment's stdout; also the bound the fail-fast span estimate below is checked against. */
const MSE_MAX_SEGMENT_BYTES = 96 * 1024 * 1024;

/**
 * Measure the first video packet `ffmpeg -ss <seekSec>` will actually emit, in the source timeline.
 *
 * This must be asked of ffmpeg itself, with exactly the seek the remux below uses: ffprobe's
 * `-read_intervals` seeks by pts while ffmpeg's input seek is dts-based and, for demuxers without
 * AVFMT_SEEK_TO_PTS that carry B-frames (Matroska), backs the target off by ~130 ms before searching
 * the cue index. A seek to a keyframe's own pts therefore lands on the PREVIOUS keyframe, one GOP
 * early, so trusting ffprobe put every MKV segment a GOP behind the timeline. The returned kfDts is
 * what the player must add to the segment's timestamps: the mp4 muxer rebases each track's first dts
 * to 0, so the first frame's local pts is (pts - dts) and only kfDts places it back on its source pts.
 */
async function measureSegmentStart(ffmpegBin, videoPath, seekSec, signal) {
  const { stdout } = await execFileAsync(
    ffmpegBin,
    [
      '-v',
      'error',
      '-ss',
      seekSec.toFixed(6),
      '-i',
      videoPath,
      '-map',
      '0:v:0',
      '-c',
      'copy',
      '-frames:v',
      '1',
      '-f',
      'framecrc',
      '-',
    ],
    { env: AUGMENTED_ENV, maxBuffer: 4 * 1024 * 1024, timeout: 10000, signal }
  );

  const lines = String(stdout || '').split(/\r?\n/);
  let timebase = 0;
  for (const line of lines) {
    const tb = /^#tb 0: (\d+)\/(\d+)/.exec(line);
    if (tb) {
      const value = Number(tb[1]) / Number(tb[2]);
      if (Number.isFinite(value) && value > 0) timebase = value;
      continue;
    }
    if (!line || line.startsWith('#') || !timebase) continue;
    const cols = line.split(',');
    if (cols.length < 4) continue;
    const num = (raw) => {
      const s = String(raw || '').trim();
      return s && s.toUpperCase() !== 'N/A' && Number.isFinite(Number(s)) ? Number(s) : null;
    };
    const dts = num(cols[1]);
    const pts = num(cols[2]);
    if (dts === null && pts === null) continue;
    const localDts = dts !== null ? dts * timebase : pts * timebase;
    const localPts = pts !== null ? pts * timebase : localDts;
    return { kfPts: seekSec + localPts, kfDts: seekSec + localDts };
  }
  // Nothing at or after the seek point: let the remux decide (it yields an empty segment, which
  // hasMediaFragment() below turns into the terminal SEG_EMPTY error).
  return { kfPts: seekSec, kfDts: seekSec };
}

/**
 * True when the buffer holds at least one media fragment (`moof`). ffmpeg exits 0 and writes only
 * `ftyp`+`moov` when the seek point is past the end of the data, and such a segment appends without
 * moving the player's buffered range forward. Top-level boxes are walked rather than searching the
 * bytes, so media payload that happens to contain "moof" cannot mask a segment with no media.
 */
function hasMediaFragment(buffer) {
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (size === 1) {
      if (offset + 16 > buffer.length) return false;
      size = Number(buffer.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      return false;
    }
    if (!Number.isFinite(size) || size < 8 || offset + size > buffer.length) return false;
    if (type === 'moof') return true;
    offset += size;
  }
  return false;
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
  if (!ffmpegBin) {
    throw new Error('ffmpeg not found in PATH');
  }

  const reqStart = Math.max(0, Number(startSec) || 0);
  let targetDur = Math.max(2, Math.min(12, Number(durSec) || 6));
  let bytesPerSec = 0;
  if (sizeBytes > 0 && totalDuration > 0) {
    bytesPerSec = sizeBytes / totalDuration;
    if (bytesPerSec > 0) {
      const safeDur = Math.floor((24 * 1024 * 1024) / bytesPerSec);
      targetDur = Math.max(2, Math.min(targetDur, safeDur || 2));
    }
  }

  // Seek where the caller asked, not at a probed keyframe: only the seek target decides which packet
  // ffmpeg starts on, and measureSegmentStart() reports that packet for this exact target.
  const { kfPts, kfDts } = await measureSegmentStart(ffmpegBin, videoPath, reqStart, signal);
  // Guarantee the segment covers from the first packet ffmpeg emits through reqStart + targetDur even
  // on wide GOPs (kfDts is where the remux really starts, one GOP before the seek target at worst).
  const spanFromKf = Math.max(targetDur, reqStart - kfDts + targetDur);
  const clampedDur =
    totalDuration > 0 ? Math.min(spanFromKf, Math.max(1, totalDuration - kfDts + 0.5)) : spanFromKf;
  // `-t` bounds the remux's output timestamps, which are relative to the seek target, so the span
  // from the first packet is clampedDur only once the distance back to it is added.
  const outDur = Math.max(1, clampedDur - (reqStart - kfDts));

  // The 24 MiB budget above only bounds targetDur, while the remuxed span starts at the previous
  // keyframe: on a wide GOP it can exceed the child's stdout cap, Node then kills ffmpeg mid-stream
  // and the client re-requests the same doomed segment forever. Fail fast with a typed error so the
  // caller can answer 413 and the player can fall back to the Range stream.
  if (bytesPerSec > 0 && clampedDur * bytesPerSec > MSE_MAX_SEGMENT_BYTES) {
    const err = new Error(
      `Segment from keyframe ${kfPts.toFixed(3)}s (+${clampedDur.toFixed(3)}s) would be ~${Math.round(
        (clampedDur * bytesPerSec) / 1048576
      )} MiB, above the ${Math.round(MSE_MAX_SEGMENT_BYTES / 1048576)} MiB cap`
    );
    err.code = 'SEG_TOO_LARGE';
    throw err;
  }

  const args = [
    '-v',
    'error',
    '-ss',
    reqStart.toFixed(6),
    '-i',
    videoPath,
    '-t',
    outDur.toFixed(3),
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
    maxBuffer: MSE_MAX_SEGMENT_BYTES,
    timeout: 25000,
    signal,
  });

  const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
  if (buffer.length === 0) {
    throw new Error(`Empty MSE segment at ${reqStart.toFixed(3)}s`);
  }
  if (!hasMediaFragment(buffer)) {
    // ffmpeg exits 0 with just `ftyp`+`moov` when the seek point is past the end of the data (a
    // partially copied/downloaded file whose moov is intact). The client would append it, see the
    // buffered range unchanged and re-request it at full speed, spawning ffmpeg forever.
    const err = new Error(`MSE segment at ${reqStart.toFixed(3)}s carries no media (seek past the end of the data?)`);
    err.code = 'SEG_EMPTY';
    throw err;
  }

  return {
    buffer,
    kfPts,
    kfDts,
    reqStart,
    approxEnd: Math.min(totalDuration || kfDts + clampedDur, kfDts + clampedDur),
  };
}
