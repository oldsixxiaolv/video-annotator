/**
 * Zero-dependency automated video QC (Quality Control) radar powered by FFmpeg.
 * Detects black flashes, freeze frames, silence gaps, scene cuts, and EBU R128 loudness (LUFS / dBTP)
 * in a single FFmpeg pass with disk caching keyed by file size + mtime.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMediaBin } from './ffmpeg_installer.mjs';
import { atomicWriteJson, AUGMENTED_ENV, safeRegularFileStat } from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { resolveDataDir, videoFileStampSync } from './registry.mjs';
import { formatTimecode } from './timecode.mjs';

const QC_CACHE_VERSION = 2;
const MAX_SCENE_CUTS = 240;
const MAX_QC_ISSUES = 80;

export const QC_DEFAULTS = Object.freeze({
  sceneThreshold: 0.35,
  blackMinSec: 0.1,
  freezeMinSec: 3.0,
  silenceMinSec: 1.5,
});

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function toFrame(sec, fps) {
  return Math.max(0, Math.floor((Number(sec) || 0) * (fps > 0 ? fps : 30) + 1e-4));
}

/**
 * Pure parser for combined FFmpeg blackdetect + freezedetect + showinfo(scene) + silencedetect + ebur128 stderr.
 */
export function parseQcStderr(stderr, { fps = 30, duration = 0, hasAudio = false } = {}) {
  const text = String(stderr || '');
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;

  const issues = [];
  const scenes = [];
  let blackCount = 0;
  let freezeCount = 0;
  let silenceCount = 0;

  // 1. Black flashes / dropped black frames
  //    Never hide a broken black first/last frame — report brief edge fades (<1.2s) as `info`
  //    so intentional fades don't trigger red alerts while a broken black frame 0 stays visible.
  const blackRe = /black_start:\s*([0-9.]+)\s+black_end:\s*([0-9.]+)\s+black_duration:\s*([0-9.]+)/g;
  let m;
  while ((m = blackRe.exec(text)) !== null) {
    const start = round3(parseFloat(m[1]));
    const end = round3(parseFloat(m[2]));
    const dur = round3(parseFloat(m[3]));
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) continue;
    const isOpening = start <= 0.35;
    const isEnding = safeDur > 0 && end >= safeDur - 0.35;
    const isBriefEdge = (isOpening || isEnding) && dur < 1.2;
    blackCount += 1;
    const f0 = toFrame(start, safeFps);
    const f1 = Math.max(f0, toFrame(end, safeFps));
    issues.push({
      id: `qc-black-${blackCount}`,
      kind: 'black',
      severity: isBriefEdge ? 'info' : 'error',
      time: start,
      end_time: end > start ? end : null,
      frame: f0,
      end_frame: end > start ? f1 : null,
      duration: dur,
      label: isBriefEdge
        ? `${isOpening ? 'Opening' : 'Ending'} black (${dur.toFixed(2)}s)`
        : `Black flash (${dur.toFixed(2)}s)`,
      suggested_note: isBriefEdge
        ? `${isOpening ? 'Opening' : 'Ending'} black frame(s) from ${formatTimecode(start)} to ${formatTimecode(end)} (${dur.toFixed(2)}s) — verify if intentional fade or broken black frame.`
        : `Unexpected black frame(s) from ${formatTimecode(start)} to ${formatTimecode(end)} (${dur.toFixed(2)}s) — check transition or missing render frame.`,
    });
  }

  // 2. Static holds / frozen frames (advisory info — may be intentional title card or pause)
  const freezeRe = /freeze_(start|end):\s*([0-9.]+)/g;
  let pendingFreeze = null;
  while ((m = freezeRe.exec(text)) !== null) {
    const kind = m[1];
    const val = round3(parseFloat(m[2]));
    if (!Number.isFinite(val)) continue;
    if (kind === 'start') {
      pendingFreeze = val;
    } else if (kind === 'end' && pendingFreeze !== null) {
      const start = pendingFreeze;
      const end = val;
      pendingFreeze = null;
      const dur = round3(end - start);
      if (dur <= 0) continue;
      freezeCount += 1;
      const f0 = toFrame(start, safeFps);
      const f1 = Math.max(f0, toFrame(end, safeFps));
      issues.push({
        id: `qc-freeze-${freezeCount}`,
        kind: 'freeze',
        severity: 'info',
        time: start,
        end_time: end,
        frame: f0,
        end_frame: f1,
        duration: dur,
        label: `Static hold (${dur.toFixed(1)}s)`,
        suggested_note: `Video stays static from ${formatTimecode(start)} to ${formatTimecode(end)} (${dur.toFixed(1)}s) — verify animation did not stall (ignore if intentional hold).`,
      });
    }
  }
  if (pendingFreeze !== null && safeDur > pendingFreeze + 1.5) {
    const start = pendingFreeze;
    const end = round3(safeDur);
    const dur = round3(end - start);
    freezeCount += 1;
    issues.push({
      id: `qc-freeze-${freezeCount}`,
      kind: 'freeze',
      severity: 'info',
      time: start,
      end_time: end,
      frame: toFrame(start, safeFps),
      end_frame: toFrame(end, safeFps),
      duration: dur,
      label: `Static tail (${dur.toFixed(1)}s)`,
      suggested_note: `Video stays static from ${formatTimecode(start)} until the end (${dur.toFixed(1)}s) — verify ending animation or trim tail.`,
    });
  }

  // 3. Silence gaps (only when audio stream exists)
  if (hasAudio) {
    const silRe = /silence_(start|end):\s*(-?[0-9.]+)/g;
    let pendingSil = null;
    while ((m = silRe.exec(text)) !== null) {
      const kind = m[1];
      const val = round3(Math.max(0, parseFloat(m[2])));
      if (!Number.isFinite(val)) continue;
      if (kind === 'start') {
        pendingSil = val;
      } else if (kind === 'end' && pendingSil !== null) {
        const start = pendingSil;
        const end = val;
        pendingSil = null;
        const dur = round3(end - start);
        if (dur <= 0) continue;
        silenceCount += 1;
        issues.push({
          id: `qc-silence-${silenceCount}`,
          kind: 'silence',
          severity: 'warning',
          time: start,
          end_time: end,
          frame: toFrame(start, safeFps),
          end_frame: toFrame(end, safeFps),
          duration: dur,
          label: `Silence gap (${dur.toFixed(2)}s)`,
          suggested_note: `Audio drops to silence from ${formatTimecode(start)} to ${formatTimecode(end)} (${dur.toFixed(2)}s) — check voiceover/music sync.`,
        });
      }
    }
    if (pendingSil !== null && safeDur > pendingSil + 0.8) {
      const start = pendingSil;
      const end = round3(safeDur);
      const dur = round3(end - start);
      silenceCount += 1;
      issues.push({
        id: `qc-silence-${silenceCount}`,
        kind: 'silence',
        severity: 'warning',
        time: start,
        end_time: end,
        frame: toFrame(start, safeFps),
        end_frame: toFrame(end, safeFps),
        duration: dur,
        label: `Silent tail (${dur.toFixed(2)}s)`,
        suggested_note: `Audio is silent from ${formatTimecode(start)} to the end (${dur.toFixed(2)}s) — check audio track length.`,
      });
    }
  }

  // 4. Scene cuts from showinfo after select='gt(scene, ...)'
  //    Match either the [Parsed_showinfo ...] prefix OR the atomic `n:<int> pts:<int> pts_time:<float>`
  //    payload (concurrent FFmpeg filter threads such as ebur128 can clear global `print_prefix`
  //    and strip the [Parsed_showinfo ...] tag on multi-core Linux builds).
  const sceneRe = /(?:\[Parsed_showinfo[^\]]*\][^\n]*?|\bn:\s*\d+\s+pts:\s*-?\d+\s+)pts_time:\s*([0-9.]+)/g;
  let lastSceneT = -1;
  while ((m = sceneRe.exec(text)) !== null) {
    const t = round3(parseFloat(m[1]));
    if (!Number.isFinite(t) || t < 0.05) continue;
    if (lastSceneT >= 0 && t - lastSceneT < 0.25) continue;
    lastSceneT = t;
    scenes.push({ time: t, frame: toFrame(t, safeFps) });
    if (scenes.length >= MAX_SCENE_CUTS) break;
  }

  // 5. EBU R128 loudness summary
  let loudnessLufs = null;
  let loudnessRangeLu = null;
  let truePeakDbtp = null;
  if (hasAudio) {
    const sumIdx = text.lastIndexOf('Summary:');
    const tail = sumIdx >= 0 ? text.slice(sumIdx) : text;
    const iMatch = tail.match(/Integrated loudness:[\s\S]*?I:\s*(-?[0-9.]+)\s*LUFS/i);
    const lraMatch = tail.match(/Loudness range:[\s\S]*?LRA:\s*(-?[0-9.]+)\s*LU/i);
    const peakMatch = tail.match(/True peak:[\s\S]*?Peak:\s*(-?[0-9.]+)\s*dBFS/i);
    if (iMatch) {
      const v = parseFloat(iMatch[1]);
      if (Number.isFinite(v) && v > -69.5) loudnessLufs = Math.round(v * 10) / 10;
    }
    if (lraMatch) {
      const v = parseFloat(lraMatch[1]);
      if (Number.isFinite(v)) loudnessRangeLu = Math.round(v * 10) / 10;
    }
    if (peakMatch) {
      const v = parseFloat(peakMatch[1]);
      if (Number.isFinite(v) && v > -120) truePeakDbtp = Math.round(v * 10) / 10;
    }
  }

  let loudnessStatus = hasAudio ? 'unknown' : 'no_audio';
  if (hasAudio && (loudnessLufs !== null || truePeakDbtp !== null)) {
    if ((loudnessLufs !== null && loudnessLufs > -10.0) || (truePeakDbtp !== null && truePeakDbtp > -0.5)) {
      loudnessStatus = 'too_loud';
      issues.push({
        id: 'qc-loudness-hot',
        kind: 'loudness',
        severity: 'warning',
        time: 0,
        end_time: null,
        frame: 0,
        end_frame: null,
        duration: 0,
        label: `Audio too loud (${loudnessLufs ?? '?'} LUFS, Peak ${truePeakDbtp ?? '?'} dBTP)`,
        suggested_note: `Overall audio is hot (${loudnessLufs ?? '?'} LUFS, True Peak ${truePeakDbtp ?? '?'} dBTP). Normalize near -14 LUFS with true peak <= -1.0 dBTP to avoid clipping.`,
      });
    } else if (loudnessLufs !== null && loudnessLufs < -22.0) {
      loudnessStatus = 'too_quiet';
      issues.push({
        id: 'qc-loudness-quiet',
        kind: 'loudness',
        severity: 'warning',
        time: 0,
        end_time: null,
        frame: 0,
        end_frame: null,
        duration: 0,
        label: `Audio too quiet (${loudnessLufs} LUFS)`,
        suggested_note: `Overall audio loudness is low (${loudnessLufs} LUFS). Raise gain / normalize toward -14 LUFS for web playback.`,
      });
    } else {
      loudnessStatus = 'ok';
    }
  }

  issues.sort((a, b) => a.time - b.time || a.kind.localeCompare(b.kind));
  const trimmedIssues = issues.slice(0, MAX_QC_ISSUES);
  const alertCount = trimmedIssues.filter((i) => i.severity !== 'info').length;
  const infoCount = trimmedIssues.length - alertCount;

  return {
    summary: {
      status: alertCount > 0 ? 'warn' : 'ok',
      issue_count: trimmedIssues.length,
      alert_count: alertCount,
      info_count: infoCount,
      black_frames: blackCount,
      freeze_frames: freezeCount,
      silence_gaps: silenceCount,
      scene_cuts: scenes.length,
      loudness_lufs: loudnessLufs,
      loudness_range_lu: loudnessRangeLu,
      true_peak_dbtp: truePeakDbtp,
      loudness_status: loudnessStatus,
    },
    issues: trimmedIssues,
    scenes,
  };
}

function runFfmpegScan(ffmpegBin, args, timeoutMs = 60000) {
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const MAX_STDERR = 4 * 1024 * 1024;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectOut(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveOut(stderr);
      else rejectOut(new Error(`ffmpeg QC scan exited ${code}: ${stderr.slice(-500).trim()}`));
    });
  });
}

export async function analyzeVideoQC(
  videoPath,
  {
    forceRefresh = false,
    blackMinSec = QC_DEFAULTS.blackMinSec,
    freezeMinSec = QC_DEFAULTS.freezeMinSec,
    silenceMinSec = QC_DEFAULTS.silenceMinSec,
    sceneThreshold = QC_DEFAULTS.sceneThreshold,
    dataDir = null,
  } = {}
) {
  const meta = await probeVideo(videoPath);
  const stamp = videoFileStampSync(meta.path);
  const resolvedDir = dataDir || resolveDataDir();
  const cacheDir = join(resolvedDir, 'qc_cache');
  mkdirSync(cacheDir, { recursive: true });
  const cacheKey = createHash('sha256')
    .update(`${meta.path}|${blackMinSec}|${freezeMinSec}|${silenceMinSec}|${sceneThreshold}`)
    .digest('hex')
    .slice(0, 16);
  const cacheFile = join(cacheDir, `${cacheKey}.json`);

  if (!forceRefresh && stamp) {
    const st = safeRegularFileStat(cacheFile);
    if (st) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        if (cached && cached.cache_version === QC_CACHE_VERSION && cached.video_stamp === stamp) {
          return { ...cached.report, cached: true };
        }
      } catch {}
    }
  }

  const ffmpegBin = await resolveMediaBin('ffmpeg');
  const bMin = Math.max(0.04, Math.min(5, Number(blackMinSec) || 0.1)).toFixed(2);
  const fMin = Math.max(0.3, Math.min(30, Number(freezeMinSec) || 3.0)).toFixed(2);
  const sMin = Math.max(0.3, Math.min(30, Number(silenceMinSec) || 1.5)).toFixed(2);
  const scTh = Math.max(0.1, Math.min(0.9, Number(sceneThreshold) || 0.35)).toFixed(2);

  const vf = `blackdetect=d=${bMin}:pic_th=0.99:pix_th=0.05,freezedetect=n=-60dB:d=${fMin},select='gt(scene,${scTh})',showinfo`;
  const args = ['-hide_banner', '-nostats', '-i', meta.path, '-vf', vf];
  if (meta.has_audio) {
    args.push('-af', `silencedetect=n=-50dB:d=${sMin},ebur128=peak=true`);
  } else {
    args.push('-an');
  }
  args.push('-f', 'null', '-');

  let stderr;
  try {
    stderr = await runFfmpegScan(ffmpegBin, args, 60000);
  } catch (err) {
    // Fallback without freezedetect in case an unusually old FFmpeg build lacks it
    if (/No such filter.*freezedetect/i.test(String(err?.message || ''))) {
      const vfFallback = `blackdetect=d=${bMin}:pic_th=0.99:pix_th=0.05,select='gt(scene,${scTh})',showinfo`;
      const fallbackArgs = ['-hide_banner', '-nostats', '-i', meta.path, '-vf', vfFallback];
      if (meta.has_audio) fallbackArgs.push('-af', `silencedetect=n=-50dB:d=${sMin},ebur128=peak=true`);
      else fallbackArgs.push('-an');
      fallbackArgs.push('-f', 'null', '-');
      stderr = await runFfmpegScan(ffmpegBin, fallbackArgs, 60000);
    } else {
      throw err;
    }
  }

  const parsed = parseQcStderr(stderr, {
    fps: meta.fps,
    duration: meta.duration,
    hasAudio: Boolean(meta.has_audio),
  });

  const report = {
    ok: true,
    video: {
      name: meta.name,
      path: meta.path,
      duration: meta.duration,
      fps: meta.fps,
      width: meta.width,
      height: meta.height,
      has_audio: Boolean(meta.has_audio),
    },
    analyzed_at: new Date().toISOString(),
    ...parsed,
  };

  if (stamp) {
    try {
      atomicWriteJson(cacheFile, { cache_version: QC_CACHE_VERSION, video_stamp: stamp, report });
    } catch {}
  }

  return { ...report, cached: false };
}
