/**
 * Zero-dependency embedded subtitle track & opt-in local Whisper CLI transcript extractor.
 *
 * - Embedded text subtitles (`subrip`, `mov_text`, `webvtt`, `ass`, `ssa`, `text`) are extracted
 *   directly via FFmpeg with zero external tools or downloads.
 * - Optional speech transcription runs ONLY when `whisper-cli` is installed locally AND the user
 *   explicitly supplies a local model path (`VIDEO_ANNOTATOR_WHISPER_MODEL` or `whisperModelPath`).
 *   It NEVER downloads model weights from HuggingFace or any external network endpoint.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveMediaBin } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV, expandTilde, safeRegularFileStat, whichBin } from './fs_atomic.mjs';

const execFileAsync = promisify(execFile);

const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'mov_text',
  'webvtt',
  'vtt',
  'ass',
  'ssa',
  'text',
  'ttml',
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseSrtTimestamp(raw) {
  const m = String(raw || '')
    .trim()
    .match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  const hrs = m[1] ? parseInt(m[1], 10) : 0;
  const mins = parseInt(m[2], 10);
  const secs = parseInt(m[3], 10);
  const msStr = m[4].padEnd(3, '0').slice(0, 3);
  return hrs * 3600 + mins * 60 + secs + parseInt(msStr, 10) / 1000;
}

/**
 * Pure-Node SRT / WebVTT cue parser with ASS/HTML styling cleanup.
 */
export function parseSrtCues(rawText, { startSec = null, endSec = null, maxCues = 120 } = {}) {
  const text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const blocks = text.split(/\n{2,}/);
  const lo = startSec !== null && Number.isFinite(Number(startSec)) ? Number(startSec) : -Infinity;
  const hi = endSec !== null && Number.isFinite(Number(endSec)) ? Number(endSec) : Infinity;
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const arrowIdx = lines.findIndex((l) => l.includes('-->'));
    if (arrowIdx < 0) continue;
    const [rawStart, rawEndPart] = lines[arrowIdx].split('-->');
    const rawEnd = String(rawEndPart || '').trim().split(/\s+/)[0];
    const s = parseSrtTimestamp(rawStart);
    const e = parseSrtTimestamp(rawEnd);
    if (s === null || e === null) continue;
    if (e < lo || s > hi) continue;

    const body = lines
      .slice(arrowIdx + 1)
      .join(' ')
      .replace(/\{[^}]*\}/g, '') // strip ASS override tags like {\an8}
      .replace(/<[^>]+>/g, '') // strip basic HTML tags like <i>...</i>
      .replace(/\s+/g, ' ')
      .trim();
    if (!body) continue;

    cues.push({
      start: round2(s),
      end: round2(e),
      text: body,
    });
    if (cues.length >= maxCues) break;
  }
  return cues;
}

/**
 * Probe and extract the first embedded text subtitle track from a local video via FFmpeg.
 * Returns null when the container has no text subtitle stream.
 */
export async function extractEmbeddedSubtitles(
  videoPath,
  { startSec = null, endSec = null, maxCues = 120 } = {}
) {
  const realPath = resolve(expandTilde(videoPath));
  const [ffmpegBin, ffprobeBin] = await Promise.all([
    resolveMediaBin('ffmpeg'),
    resolveMediaBin('ffprobe'),
  ]);

  let streams = [];
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 's', realPath],
      { env: AUGMENTED_ENV, maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
    );
    const parsed = JSON.parse(stdout || '{}');
    streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  } catch {
    return null;
  }
  if (!streams.length) return null;

  const textStream = streams.find((s) => TEXT_SUBTITLE_CODECS.has(String(s.codec_name || '').toLowerCase()));
  if (!textStream) {
    return {
      source: 'embedded',
      bitmap_subtitle_skipped: true,
      codec: streams[0]?.codec_name || 'unknown',
      count: 0,
      cues: [],
    };
  }

  try {
    const { stdout } = await execFileAsync(
      ffmpegBin,
      ['-v', 'error', '-i', realPath, '-map', `0:${textStream.index}`, '-f', 'srt', '-'],
      { env: AUGMENTED_ENV, maxBuffer: 8 * 1024 * 1024, timeout: 30000 }
    );
    const cues = parseSrtCues(stdout, { startSec, endSec, maxCues });
    return {
      source: 'embedded',
      codec: textStream.codec_name,
      ...(textStream.tags?.language ? { language: textStream.tags.language } : {}),
      count: cues.length,
      cues,
    };
  } catch {
    return null;
  }
}

/**
 * Opt-in local speech transcription via `whisper-cli`.
 * Never downloads models; skips cleanly unless both `whisper-cli` and a local model file exist.
 */
export async function extractLocalWhisperTranscript(
  videoPath,
  {
    hasAudio = true,
    startSec = null,
    endSec = null,
    maxCues = 120,
    whisperModelPath = null,
    whisperBinPath = null,
  } = {}
) {
  if (!hasAudio) {
    return { available: false, reason: 'no_audio_stream' };
  }
  const rawModel = whisperModelPath || process.env.VIDEO_ANNOTATOR_WHISPER_MODEL || '';
  if (!rawModel.trim()) {
    return {
      available: false,
      reason: 'model_not_configured',
      hint: 'Set VIDEO_ANNOTATOR_WHISPER_MODEL=/path/to/ggml-model.bin to enable local whisper-cli transcription.',
    };
  }
  const modelPath = resolve(expandTilde(rawModel.trim()));
  if (!safeRegularFileStat(modelPath)?.size) {
    return { available: false, reason: 'model_file_not_found', model_path: modelPath };
  }
  const binCand = whisperBinPath || process.env.VIDEO_ANNOTATOR_WHISPER_BIN || 'whisper-cli';
  const resolvedBin = binCand.includes('/') || binCand.includes('\\')
    ? (safeRegularFileStat(resolve(expandTilde(binCand))) ? resolve(expandTilde(binCand)) : null)
    : whichBin(binCand);
  if (!resolvedBin) {
    return { available: false, reason: 'whisper_cli_not_found' };
  }

  const ffmpegBin = await resolveMediaBin('ffmpeg');
  const realVideo = resolve(expandTilde(videoPath));
  const workDir = mkdtempSync(join(tmpdir(), 'va-whisper-'));
  try {
    const wavPath = join(workDir, 'audio.wav');
    const outPrefix = join(workDir, 'out');
    const offsetSec = startSec !== null && Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
    const ffArgs = ['-v', 'error', '-y'];
    if (offsetSec > 0.001) ffArgs.push('-ss', offsetSec.toFixed(6));
    if (endSec !== null && Number.isFinite(Number(endSec)) && Number(endSec) > offsetSec) {
      ffArgs.push('-t', (Number(endSec) - offsetSec).toFixed(6));
    }
    ffArgs.push('-i', realVideo, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);
    await execFileAsync(ffmpegBin, ffArgs, { env: AUGMENTED_ENV, timeout: 60000 });
    if (!safeRegularFileStat(wavPath)?.size) {
      return { available: false, reason: 'empty_audio_extract' };
    }

    const whisperArgs = ['-m', modelPath, '-f', wavPath, '-osrt', '-of', outPrefix, '-np'];
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBin)) {
      const quoteCmdArg = (s) => `"${String(s).replace(/"/g, '""')}"`;
      const cmdLine = `"${[resolvedBin, ...whisperArgs].map(quoteCmdArg).join(' ')}"`;
      await execFileAsync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', cmdLine],
        {
          env: AUGMENTED_ENV,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 120000,
          windowsHide: true,
          windowsVerbatimArguments: true,
        }
      );
    } else {
      await execFileAsync(
        resolvedBin,
        whisperArgs,
        { env: AUGMENTED_ENV, maxBuffer: 8 * 1024 * 1024, timeout: 120000, windowsHide: true }
      );
    }
    const srtFile = `${outPrefix}.srt`;
    if (!existsSync(srtFile)) {
      return { available: false, reason: 'whisper_no_srt_output' };
    }
    const rawCues = parseSrtCues(readFileSync(srtFile, 'utf8'), { maxCues });
    const shifted = offsetSec > 0
      ? rawCues.map((c) => ({ start: round2(c.start + offsetSec), end: round2(c.end + offsetSec), text: c.text }))
      : rawCues;
    return {
      available: true,
      source: 'whisper-cli',
      count: shifted.length,
      cues: shifted,
    };
  } catch (err) {
    return {
      available: false,
      reason: 'whisper_execution_failed',
      detail: String(err?.message || err).slice(0, 200),
    };
  } finally {
    try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}
