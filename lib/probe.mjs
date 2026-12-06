/**
 * Display-oriented video metadata probing via ffprobe with in-memory (realpath, size, mtimeMs) cache.
 */
import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AUGMENTED_ENV, binaryShimHint, expandTilde, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);
const PROBE_CACHE = new Map();

export function normalizeVideoMetadata(data = {}) {
  return {
    path: String(data.path || ''),
    name: String(data.name || basename(String(data.path || ''))),
    width: Math.max(0, Math.trunc(Number(data.width) || 0)),
    height: Math.max(0, Math.trunc(Number(data.height) || 0)),
    fps: Number.isFinite(Number(data.fps)) && Number(data.fps) > 0 ? Number(data.fps) : 30.0,
    fps_rational: String(data.fps_rational || '30/1'),
    duration: Number.isFinite(Number(data.duration)) && Number(data.duration) > 0 ? Number(data.duration) : 0.0,
    total_frames: Math.max(0, Math.trunc(Number(data.total_frames) || 0)),
    codec: String(data.codec || 'unknown'),
    has_audio: Boolean(data.has_audio),
    size_bytes: Math.max(0, Math.trunc(Number(data.size_bytes) || 0)),
    fps_estimated: Boolean(data.fps_estimated),
    mse_mime: String(data.mse_mime || ''),
    // Timeline origin, in seconds. `start_time` is the container's format.start_time — the zero
    // ffmpeg's `-ss` and the MSE segments use — and `start_offset` is how far the video track's
    // first frame sits after it (0 on an ordinary file; positive when the audio leads the picture,
    // e.g. an MPEG-TS remux). Frame N of the video track is at start_offset + N / fps on that
    // timeline, which is what every annotation `time` and `frame` in the project refers to.
    start_time: Number.isFinite(Number(data.start_time)) ? Number(data.start_time) : 0.0,
    start_offset: Number.isFinite(Number(data.start_offset)) ? Number(data.start_offset) : 0.0,
    // ffprobe's format_name for the file's real container ("mov,mp4,m4a,3gp,3g2,mj2",
    // "matroska,webm", "mpegts"…): what the bytes are, not what the extension says. A .mp4 that
    // holds an MPEG-TS stream is one the exporter must not input-seek into (lib/exporter.mjs).
    container: String(data.container || ''),
  };
}

export function parseFpsWithFlag(rateStr) {
  if (!rateStr || rateStr === '0/0' || rateStr === 'N/A') {
    return [30.0, true];
  }
  const s = String(rateStr).trim();
  let val = NaN;
  if (s.includes('/')) {
    const [numStr, denStr] = s.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) {
      val = num / den;
    }
  } else {
    val = Number(s);
  }
  // Reject >= 1000 so Matroska/WebM 1/1000 timebase ('1000/1') falls back cleanly
  if (!Number.isFinite(val) || val <= 0 || val >= 1000) {
    return [30.0, true];
  }
  return [Math.round(val * 1e6) / 1e6, false];
}

export function parseFps(rateStr) {
  return parseFpsWithFlag(rateStr)[0];
}

function parsePositiveDuration(raw) {
  if (raw === null || raw === undefined) return 0.0;
  const s = String(raw).trim();
  if (!s || s.toUpperCase() === 'N/A') return 0.0;
  const direct = Number(s);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (m) {
    const val = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 0.0;
}

/** A start_time in seconds, sign kept (a priming audio track can start before 0); 0 when absent. */
function parseStartSeconds(raw) {
  if (raw === null || raw === undefined) return 0.0;
  const s = String(raw).trim();
  if (!s || s.toUpperCase() === 'N/A') return 0.0;
  const val = Number(s);
  return Number.isFinite(val) ? val : 0.0;
}

function extractRotationDegrees(videoStream) {
  for (const sd of videoStream?.side_data_list || []) {
    if (sd && typeof sd === 'object' && sd.rotation !== undefined && sd.rotation !== null) {
      const r = Number(sd.rotation);
      if (Number.isFinite(r)) return Math.round(Math.abs(r)) % 360;
    }
  }
  const tags = videoStream?.tags;
  if (tags && typeof tags === 'object') {
    const rotTag = tags.rotate ?? tags.ROTATE;
    if (rotTag !== undefined && rotTag !== null) {
      const r = Number(rotTag);
      if (Number.isFinite(r)) return Math.round(Math.abs(r)) % 360;
    }
  }
  return 0;
}

async function probePacketDurationFallback(ffprobeBin, filePath, sizeBytes, signal = null) {
  if (sizeBytes > 512 * 1024 * 1024) return [0.0, 0];
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', filePath],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 15000, ...(signal ? { signal } : {}) }
    );
    let maxEnd = 0.0;
    let pktCount = 0;
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const parts = line.trim().split(',');
      if (!parts[0]) continue;
      pktCount += 1;
      const pts = parsePositiveDuration(parts[0]);
      const dur = parts.length > 1 ? parsePositiveDuration(parts[1]) : 0.0;
      if (pts + dur > maxEnd) maxEnd = pts + dur;
    }
    return [maxEnd, pktCount];
  } catch (err) {
    // A cancelled caller must not be told "duration unknown" and carry on.
    if (signal?.aborted) throw err;
    return [0.0, 0];
  }
}

function deriveMseMime(videoStream, audioStream) {
  let vCodec = String(videoStream?.mime_codec_string || '').trim();
  const vName = String(videoStream?.codec_name || '').toLowerCase();
  if (!vCodec) {
    if (vName === 'h264') {
      const prof = String(videoStream?.profile || '').toLowerCase();
      const profHex = prof.includes('baseline')
        ? '42E0'
        : prof.includes('main')
          ? '4D40'
          : prof.includes('high 10')
            ? '6E00'
            : '6400';
      const lvl = Math.max(10, Math.min(62, Math.trunc(Number(videoStream?.level) || 40)));
      vCodec = `avc1.${profHex}${lvl.toString(16).padStart(2, '0')}`;
    } else if (vName === 'hevc' || vName === 'h265') {
      vCodec = 'hvc1.1.6.L150.B0';
    } else if (vName === 'vp9') {
      vCodec = 'vp09.00.10.08';
    } else if (vName === 'av1') {
      vCodec = 'av01.0.04M.08';
    }
  }
  if (!vCodec) return '';

  let aCodec = '';
  if (audioStream) {
    aCodec = String(audioStream.mime_codec_string || '').trim();
    const aName = String(audioStream.codec_name || '').toLowerCase();
    if (!aCodec) {
      if (aName === 'aac') aCodec = 'mp4a.40.2';
      else if (aName === 'opus') aCodec = 'opus';
      else if (aName === 'mp3') aCodec = 'mp3';
    }
    // An audio track the codecs parameter cannot describe (PCM, ALAC, MP2, DTS…) is still muxed into
    // every segment by lib/segment.mjs, and Chrome removes the SourceBuffer when an appended init
    // segment carries an undeclared track. Report "no MSE" so the player takes the Range stream.
    if (!aCodec) return '';
  }
  return `video/mp4; codecs="${aCodec ? `${vCodec}, ${aCodec}` : vCodec}"`;
}

export async function probeVideo(videoPath, { force = false, signal = null } = {}) {
  const expanded = resolve(expandTilde(videoPath));
  let lst;
  try {
    lst = lstatSync(expanded);
  } catch {
    throw new Error(`Video file not found: ${expanded}`);
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing to probe symbolic link as video file: ${expanded}`);
  }
  if (!lst.isFile()) {
    throw new Error(`Video file not found: ${expanded}`);
  }
  const real = realpathSync(expanded);
  const cacheKey = `${real}:${lst.size}:${lst.mtimeMs}`;
  if (!force && PROBE_CACHE.has(cacheKey)) {
    return { ...PROBE_CACHE.get(cacheKey) };
  }

  const ffprobeBin = whichBin('ffprobe');
  if (!ffprobeBin) {
    throw new Error(`ffprobe not found in PATH. Please install ffmpeg.${binaryShimHint('ffprobe')}`);
  }

  let stdout;
  try {
    const res = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', real],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 30000, ...(signal ? { signal } : {}) }
    );
    stdout = res.stdout;
  } catch (err) {
    // An aborted signal kills the child with an AbortError; pass it through unchanged.
    if (signal?.aborted) throw err;
    throw new Error(`ffprobe failed: ${String(err?.stderr || err?.message || err).trim()}`);
  }

  const data = JSON.parse(stdout || '{}');
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const fmt = data.format && typeof data.format === 'object' ? data.format : {};

  const videoStream =
    streams.find((s) => s?.codec_type === 'video' && !s?.disposition?.attached_pic) ||
    streams.find((s) => s?.codec_type === 'video');
  if (!videoStream) {
    throw new Error(`No video stream found in: ${real}`);
  }

  const audioStream = streams.find((s) => s?.codec_type === 'audio') || null;
  const hasAudio = Boolean(audioStream);
  const mseMime = deriveMseMime(videoStream, audioStream);
  const avgRaw = videoStream.avg_frame_rate;
  const rRaw = videoStream.r_frame_rate;
  let [fps, estAvg] = parseFpsWithFlag(avgRaw);
  let fpsEstimated = false;
  let fpsRaw = avgRaw;
  if (estAvg) {
    const [rFps, estR] = parseFpsWithFlag(rRaw);
    fps = rFps;
    fpsEstimated = estR;
    fpsRaw = !estR ? rRaw : avgRaw || rRaw || '0/0';
  }

  const vTags = videoStream.tags && typeof videoStream.tags === 'object' ? videoStream.tags : {};
  const fTags = fmt.tags && typeof fmt.tags === 'object' ? fmt.tags : {};
  // Timeline origin. format.start_time is the zero ffmpeg's `-ss` works from, and the video
  // track's first frame sits startOffset seconds after it; `duration` below is the END of that
  // timeline (the player's duration), not the video track's own span.
  const fmtStart = parseStartSeconds(fmt.start_time);
  const startOffset = Math.max(0.0, parseStartSeconds(videoStream.start_time) - fmtStart);
  // A stream duration is the track's own span, so the timeline ends startOffset later. format.duration
  // and the Matroska DURATION tags are absolute end timestamps (Matroska reports no stream duration,
  // and its format.duration is the END of the segment: a 10 s recording whose timestamps start at
  // 3 s has format.duration 13.02), so they have to lose the container's start to become a span.
  // The timeline is as long as its longest track: a file whose audio outlasts its picture (a capture
  // stopped on the video source, a clip trimmed without its audio) is played — and so laid out by
  // the player, the waveform and the SRT — for the whole audio span, and measuring it by the video
  // track alone stretched the waveform over five times its real width and reported a duration the
  // player never shows.
  const streamDuration = parsePositiveDuration(videoStream.duration);
  const videoEnd = streamDuration > 0 ? streamDuration + startOffset : 0.0;
  const audioEnd = audioStream
    ? parsePositiveDuration(audioStream.duration) +
      Math.max(0.0, parseStartSeconds(audioStream.start_time) - fmtStart)
    : 0.0;
  let duration =
    Math.max(videoEnd, audioEnd, Math.max(0.0, parsePositiveDuration(fmt.duration) - fmtStart)) ||
    Math.max(0.0, parsePositiveDuration(vTags.DURATION || vTags.duration) - fmtStart) ||
    Math.max(0.0, parsePositiveDuration(fTags.DURATION || fTags.duration) - fmtStart);

  let pktCount = 0;
  if (duration <= 0.0) {
    [duration, pktCount] = await probePacketDurationFallback(ffprobeBin, real, lst.size, signal);
    duration = Math.max(0.0, duration - fmtStart);
  }

  const nbFramesRaw = String(videoStream.nb_frames || '');
  let totalFrames;
  if (/^\d+$/.test(nbFramesRaw) && Number(nbFramesRaw) > 0) {
    totalFrames = parseInt(nbFramesRaw, 10);
  } else if (pktCount > 0) {
    totalFrames = pktCount;
  } else {
    // The video track's own span, not the timeline's: the audio pre-roll in front of a late-starting
    // picture holds no frames, and an audio track that outlasts the picture adds none either.
    const videoSpan = streamDuration > 0 ? streamDuration : Math.max(0.0, duration - startOffset);
    totalFrames = Math.max(0, Math.round(videoSpan * fps));
  }

  let width = Math.trunc(Number(videoStream.width) || 0);
  let height = Math.trunc(Number(videoStream.height) || 0);
  if (extractRotationDegrees(videoStream) % 180 === 90) {
    [width, height] = [height, width];
  }

  const meta = normalizeVideoMetadata({
    path: real,
    name: basename(real),
    width,
    height,
    fps,
    fps_rational: String(fpsRaw || '30/1'),
    duration: Math.round(duration * 1e6) / 1e6,
    total_frames: totalFrames,
    codec: String(videoStream.codec_name || 'unknown'),
    has_audio: hasAudio,
    size_bytes: lst.size,
    fps_estimated: fpsEstimated,
    mse_mime: mseMime,
    start_time: Math.round(fmtStart * 1e6) / 1e6,
    start_offset: Math.round(startOffset * 1e6) / 1e6,
    container: String(fmt.format_name || ''),
  });

  if (PROBE_CACHE.size > 256) {
    const firstKey = PROBE_CACHE.keys().next().value;
    PROBE_CACHE.delete(firstKey);
  }
  PROBE_CACHE.set(cacheKey, meta);
  return { ...meta };
}
