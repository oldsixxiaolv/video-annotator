/**
 * Zero-orphan streaming audio waveform peak extractor in pure Node.js.
 * - Uses adaptive sample rate (800 Hz for short clips, 250 Hz for medium, 120 Hz for >10 min movies).
 * - Direct FFmpeg child process handle: aborting sends SIGKILL directly to FFmpeg (0 orphan processes).
 * - Dual RAM + disk cache so switching back to any video returns waveform peaks in 0.00ms inline!
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson, AUGMENTED_ENV, expandTilde, safeRegularFileStat, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

const MEM_WAVEFORM_CACHE = new Map();
// v4: bars are anchored to the video timeline measured from the container's start_time (an audio
// track whose stream start_time includes the container's offset used to be laid out that many
// seconds late).
const CACHE_VERSION = 'v4';

// ffmpeg demuxes the whole file for one waveform pass, so a fixed 45 s kill budget only covers a
// ~4.5 GB file on a 100 MB/s external drive (and ~1.3 GB over a 30 MB/s NAS). Everything larger was
// killed, answered `{ aborted: true }` and — an aborted pass is deliberately never cached — re-read
// from end to end on every later activation, for ever. Budget it by size instead: 60 ms per MiB
// (a 6 GB movie on a USB HDD needs ~60 s), never below the old 45 s, never above 10 minutes.
const WAVEFORM_TIMEOUT_MIN_MS = 45000;
const WAVEFORM_TIMEOUT_MAX_MS = 600000;
const WAVEFORM_MS_PER_MIB = 60;

/** Kill budget for one waveform pass over a file of `sizeBytes`, in milliseconds. */
export function waveformTimeoutMs(sizeBytes) {
  const size = Math.max(0, Number(sizeBytes) || 0);
  const scaled = Math.ceil((size / (1024 * 1024)) * WAVEFORM_MS_PER_MIB);
  return Math.min(WAVEFORM_TIMEOUT_MAX_MS, Math.max(WAVEFORM_TIMEOUT_MIN_MS, scaled));
}

function computeCacheInfo(videoPath, bars, cacheDir) {
  const expanded = resolve(expandTilde(videoPath));
  const st = safeRegularFileStat(expanded);
  if (!st) throw new Error(`Video file not found: ${expanded}`);
  const real = realpathSync(expanded);
  // CACHE_VERSION invalidates every entry written by an older build, including the
  // "no audio" results that older builds persisted when ffmpeg merely FAILED.
  const key = createHash('sha256')
    .update(`${CACHE_VERSION}:${real}:${st.size}:${st.mtimeMs}:${bars}`, 'utf-8')
    .digest('hex')
    .slice(0, 24);
  const file = cacheDir ? join(resolve(expandTilde(cacheDir)), `wf_${key}.json`) : null;
  return { real, key, file };
}

function cachePut(key, value) {
  if (MEM_WAVEFORM_CACHE.size > 128) {
    MEM_WAVEFORM_CACHE.delete(MEM_WAVEFORM_CACHE.keys().next().value);
  }
  MEM_WAVEFORM_CACHE.set(key, value);
}

function lookupCachedWaveform(key, file) {
  if (MEM_WAVEFORM_CACHE.has(key)) {
    return MEM_WAVEFORM_CACHE.get(key);
  }
  if (file && safeRegularFileStat(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.peaks) && !parsed.failed) {
      cachePut(key, parsed);
      return parsed;
    }
  }
  return null;
}

export function getCachedWaveformSync(videoPath, { numBars = 160, cacheDir = null } = {}) {
  const bars = Math.max(16, Math.min(512, Math.trunc(Number(numBars) || 160)));
  try {
    const { key, file } = computeCacheInfo(videoPath, bars, cacheDir);
    return lookupCachedWaveform(key, file);
  } catch {}
  return null;
}

/**
 * Where the audio track starts on the video's timeline. ffmpeg decodes the audio stream from its own
 * first sample, so without this the peaks would be laid out from video time 0 even when the audio
 * begins later. Both origins come from the same ffprobe call: the timeline itself is zero at the
 * container's format.start_time (what ffmpeg's `-ss`, the exporter and the player use), so a file
 * whose timestamps start at 3 s has its audio at 3 s on the file's own scale and at 0 on the
 * timeline. Returns 0 when it cannot be determined (the layout then falls back to the audio's
 * own span).
 */
async function probeAudioStart(videoPath, signal) {
  const ffprobeBin = whichBin('ffprobe');
  if (!ffprobeBin) return 0;
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'format=start_time:stream=start_time', '-of', 'json', videoPath],
      { env: AUGMENTED_ENV, maxBuffer: 1024 * 1024, timeout: 10000, signal }
    );
    const info = JSON.parse(String(stdout || '{}'));
    const stream = Array.isArray(info.streams) ? info.streams[0] : null;
    const audioRaw = Number(stream?.start_time);
    const fmtRaw = Number(info.format?.start_time);
    // A missing or unparsable format.start_time keeps the previous behaviour (the stream's own value).
    const audioStart = Number.isFinite(audioRaw) ? audioRaw : 0;
    const formatStart = Number.isFinite(fmtRaw) ? fmtRaw : 0;
    return Math.max(0, audioStart - formatStart);
  } catch {
    return 0;
  }
}

export async function extractWaveformPeaks(
  videoPath,
  { numBars = 160, duration = 0, cacheDir = null, signal = undefined, timeoutMs = WAVEFORM_TIMEOUT_MIN_MS } = {}
) {
  const bars = Math.max(16, Math.min(512, Math.trunc(Number(numBars) || 160)));
  const { real, key, file } = computeCacheInfo(videoPath, bars, cacheDir);

  try {
    const cached = lookupCachedWaveform(key, file);
    if (cached) return cached;
  } catch {}

  const ffmpegBin = whichBin('ffmpeg');
  if (!ffmpegBin) {
    return { has_audio: false, bars, peaks: [] };
  }
  if (signal?.aborted) {
    return { has_audio: false, bars, peaks: [], aborted: true };
  }

  // Adaptive PCM rate keeps total bytes < 600 KB even for 2-hour 4K films
  const durSec = Number(duration) || 0;
  const sampleRate = durSec > 600 ? 120 : durSec > 180 ? 250 : 800;
  // Deterministic fixed sample window (~25 windows/sec, independent of OS pipe chunking)
  const windowSamples = Math.max(1, Math.round(sampleRate / 25));
  // Bars are indexed by video time, so the audio track's own start has to be known before the PCM
  // blocks can be placed on the timeline.
  const audioStart = durSec > 0 ? await probeAudioStart(real, signal) : 0;

  return await new Promise((resolvePromise) => {
    const blockPeaks = [];
    let curMaxAbs = 0;
    let curSamples = 0;
    let carryByte = -1;
    let aborted = false;
    let settled = false;

    const child = spawn(
      ffmpegBin,
      ['-v', 'quiet', '-i', real, '-vn', '-sn', '-dn', '-threads', '2', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-'],
      { env: AUGMENTED_ENV, stdio: ['ignore', 'pipe', 'ignore'] }
    );

    const killChild = () => {
      aborted = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    };

    const timeoutTimer = setTimeout(killChild, Math.max(1, Number(timeoutMs) || WAVEFORM_TIMEOUT_MIN_MS));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeoutTimer);
        killChild();
        resolvePromise({ has_audio: false, bars, peaks: [], aborted: true });
        return;
      }
      signal.addEventListener('abort', killChild, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      if (aborted || !chunk || chunk.length === 0) return;
      let buf = chunk;
      if (carryByte !== -1) {
        buf = Buffer.concat([Buffer.from([carryByte]), chunk]);
        carryByte = -1;
      }
      if (buf.length % 2 === 1) {
        carryByte = buf[buf.length - 1];
        buf = buf.subarray(0, buf.length - 1);
      }
      if (buf.length < 2) return;

      for (let i = 0; i < buf.length; i += 2) {
        const sample = buf.readInt16LE(i);
        const abs = sample < 0 ? -sample : sample;
        if (abs > curMaxAbs) curMaxAbs = abs;
        curSamples++;
        if (curSamples >= windowSamples) {
          blockPeaks.push(curMaxAbs);
          curMaxAbs = 0;
          curSamples = 0;
        }
      }
    });

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (signal) {
        try { signal.removeEventListener('abort', killChild); } catch {}
      }
      if (aborted) {
        resolvePromise({ has_audio: false, bars, peaks: [], aborted: true });
        return;
      }
      if (curSamples > 0) {
        blockPeaks.push(curMaxAbs);
        curMaxAbs = 0;
        curSamples = 0;
      }

      if (code !== 0) {
        // ffmpeg failed (unreadable volume, I/O error, missing codec, spawn error...).
        // This is NOT an answer about the file, so it must never be cached: the key is
        // sha256(path:size:mtime:bars) and would keep serving the failure forever.
        // `failed: true` lets the UI retry on the next activation instead of drawing
        // a blank track it can never recover from.
        resolvePromise({ has_audio: false, bars, peaks: [], failed: true });
        return;
      }

      let result;
      if (blockPeaks.length === 0) {
        // ffmpeg succeeded and produced no samples: a real, cacheable "no audio track".
        result = { has_audio: false, bars, peaks: [] };
      } else {
        // Bar i means video time [i/bars, (i+1)/bars) * timeline; block j is audio time
        // audioStart + j * windowSamples / sampleRate. Anchoring to time instead of to the block count
        // keeps a short audio track from being stretched over the whole picture and a late-starting
        // one from being shifted to 0; blocks past the timeline are dropped and bars the audio never
        // reaches stay silent. With no known duration the audio's own span is the timeline, which is
        // exactly the previous block-count mapping.
        const total = blockPeaks.length;
        const timeline = durSec > 0 ? durSec : (total * windowSamples) / sampleRate;
        const offset = durSec > 0 ? audioStart : 0;
        const rawPeaks = new Array(bars);
        let maxRaw = 0;
        for (let i = 0; i < bars; i++) {
          const t0 = (i * timeline) / bars;
          const t1 = ((i + 1) * timeline) / bars;
          let start = Math.floor(((t0 - offset) * sampleRate) / windowSamples);
          let end = Math.floor(((t1 - offset) * sampleRate) / windowSamples);
          if (end <= start) end = start + 1;
          if (start < 0) start = 0;
          if (start >= total || end <= 0) {
            rawPeaks[i] = 0;
            continue;
          }
          if (end > total) end = total;
          let localMax = 0;
          for (let j = start; j < end; j++) {
            if (blockPeaks[j] > localMax) localMax = blockPeaks[j];
          }
          rawPeaks[i] = localMax;
          if (localMax > maxRaw) maxRaw = localMax;
        }
        const ceiling = Math.max(maxRaw, 1200);
        const peaks = rawPeaks.map((p) => Math.round(Math.min(1.0, p / ceiling) * 1000) / 1000);
        const hasSignal = peaks.some((p) => p > 0.005);
        result = { has_audio: hasSignal, bars: peaks.length, peaks: hasSignal ? peaks : [] };
      }

      cachePut(key, result);
      if (file) {
        try {
          mkdirSync(resolve(file, '..'), { recursive: true });
          // App-data cache: keep the 0600 posture of the plugin data directory.
          atomicWriteJson(file, result, { mode: 0o600 });
        } catch {}
      }
      resolvePromise(result);
    };

    child.on('error', () => finish(1));
    child.on('close', (code) => finish(code ?? 1));
  });
}
