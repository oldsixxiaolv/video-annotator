/**
 * Display-oriented video metadata probing via ffprobe with in-memory (realpath, size, mtimeMs) cache.
 */
import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ensureFfmpeg } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV, expandTilde, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);
const PROBE_CACHE = new Map();
const NATIVE_AUDIO_CODECS = new Set(['', 'aac', 'mp3', 'opus', 'vorbis', 'flac']);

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
    audio_codec: String(data.audio_codec || ''),
    pix_fmt: String(data.pix_fmt || ''),
    has_audio: Boolean(data.has_audio),
    size_bytes: Math.max(0, Math.trunc(Number(data.size_bytes) || 0)),
    fps_estimated: Boolean(data.fps_estimated),
    mse_mime: String(data.mse_mime || ''),
    browser_native: data.browser_native !== undefined ? Boolean(data.browser_native) : true,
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

async function probePacketDurationFallback(ffprobeBin, filePath, sizeBytes) {
  if (sizeBytes > 512 * 1024 * 1024) return [0.0, 0];
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', filePath],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }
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
  } catch {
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
  }
  return `video/mp4; codecs="${aCodec ? `${vCodec}, ${aCodec}` : vCodec}"`;
}

export async function probeVideo(videoPath, { force = false } = {}) {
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

  let ffprobeBin = whichBin('ffprobe');
  if (!ffprobeBin) {
    await ensureFfmpeg();
    ffprobeBin = whichBin('ffprobe');
  }
  if (!ffprobeBin) {
    throw new Error('ffprobe not found in PATH. Please install ffmpeg.');
  }

  let stdout;
  try {
    const res = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', real],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 30000 }
    );
    stdout = res.stdout;
  } catch (err) {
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
  const vCodecName = String(videoStream.codec_name || 'unknown').toLowerCase();
  const aCodecName = audioStream ? String(audioStream.codec_name || '').toLowerCase() : '';
  const pixFmt = String(videoStream.pix_fmt || '').toLowerCase();
  const ext = extname(real).toLowerCase();
  let width = Math.trunc(Number(videoStream.width) || 0);
  let height = Math.trunc(Number(videoStream.height) || 0);
  if (extractRotationDegrees(videoStream) % 180 === 90) {
    [width, height] = [height, width];
  }
  const evenDims = width > 0 && height > 0 && width % 2 === 0 && height % 2 === 0;
  const is8Bit420 = !pixFmt || pixFmt === 'yuv420p' || pixFmt === 'yuvj420p';
  const audioNative = !hasAudio || NATIVE_AUDIO_CODECS.has(aCodecName);
  const videoNative =
    ((ext === '.mp4' || ext === '.m4v' || ext === '.mov') && vCodecName === 'h264' && is8Bit420 && evenDims) ||
    (ext === '.webm' && (vCodecName === 'vp8' || vCodecName === 'vp9' || vCodecName === 'av1') && is8Bit420 && evenDims);
  const browserNative = Boolean(videoNative && audioNative);
  const mseMime = browserNative ? deriveMseMime(videoStream, audioStream) : '';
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
  let duration =
    parsePositiveDuration(videoStream.duration) ||
    parsePositiveDuration(fmt.duration) ||
    parsePositiveDuration(vTags.DURATION || vTags.duration) ||
    parsePositiveDuration(fTags.DURATION || fTags.duration);

  let pktCount = 0;
  if (duration <= 0.0) {
    [duration, pktCount] = await probePacketDurationFallback(ffprobeBin, real, lst.size);
  }

  const nbFramesRaw = String(videoStream.nb_frames || '');
  let totalFrames;
  if (/^\d+$/.test(nbFramesRaw) && Number(nbFramesRaw) > 0) {
    totalFrames = parseInt(nbFramesRaw, 10);
  } else if (pktCount > 0) {
    totalFrames = pktCount;
  } else {
    totalFrames = Math.max(0, Math.round(duration * fps));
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
    codec: vCodecName,
    audio_codec: aCodecName,
    pix_fmt: pixFmt,
    has_audio: hasAudio,
    size_bytes: lst.size,
    fps_estimated: fpsEstimated,
    mse_mime: mseMime,
    browser_native: browserNative,
  });

  if (PROBE_CACHE.size > 256) {
    const firstKey = PROBE_CACHE.keys().next().value;
    PROBE_CACHE.delete(firstKey);
  }
  PROBE_CACHE.set(cacheKey, meta);
  return { ...meta };
}
