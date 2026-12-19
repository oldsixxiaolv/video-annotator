/**
 * Shared low-level media execution and numeric helpers (pure Node.js 20+ ESM, zero deps).
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveMediaBin } from './ffmpeg_installer.mjs';
import { AUGMENTED_ENV } from './fs_atomic.mjs';

export const execFileAsync = promisify(execFile);

export function roundN(n, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((Number(n) || 0) * factor) / factor;
}

export function clampEven(val, minVal, maxVal) {
  const clamped = Math.max(minVal, Math.min(maxVal, Math.round(val)));
  return Math.max(minVal, clamped - (clamped % 2));
}

export async function requireFfmpeg() {
  return await resolveMediaBin('ffmpeg');
}

/**
 * Spawn FFmpeg, collect stdout into a Buffer up to `maxBytes` with timeout kill,
 * and reject with a clear stderr message on failure.
 */
export function runFfmpegRaw(
  ffmpegBin,
  args,
  { timeoutMs = 60000, maxBytes = Infinity, minPartialBytes = 0, label = 'ffmpeg' } = {}
) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(ffmpegBin, args, {
      env: AUGMENTED_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let total = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (total >= maxBytes) return;
      const need = maxBytes - total;
      const slice = chunk.length > need ? chunk.subarray(0, need) : chunk;
      chunks.push(slice);
      total += slice.length;
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 || (minPartialBytes > 0 && total >= minPartialBytes)) {
        resolveDone(Buffer.concat(chunks, total));
      } else {
        rejectDone(new Error(stderr.trim() || `${label} exited ${code}`));
      }
    });
  });
}
