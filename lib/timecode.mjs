/**
 * Dependency-free timecode formatters (shared by exporter and the PreInvocation hook).
 */
function splitTimeMs(seconds) {
  const totalMs = Math.round(Math.max(0.0, Number(seconds) || 0.0) * 1000.0);
  const totalS = Math.floor(totalMs / 1000);
  const totalM = Math.floor(totalS / 60);
  return [Math.floor(totalM / 60), totalM % 60, totalS % 60, totalMs % 1000];
}

const pad2 = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');

export function formatTimecode(seconds) {
  const [h, m, s, ms] = splitTimeMs(seconds);
  if (h > 0) return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
  return `${pad2(m)}:${pad2(s)}.${pad3(ms)}`;
}

export function formatSrtTime(seconds) {
  const [h, m, s, ms] = splitTimeMs(seconds);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

export function formatSmpteTimecode(seconds, fps = 30, startHour = 0) {
  const nominalFps = Math.max(1, Math.round(Number(fps) || 30));
  const totalFrames = Math.max(0, Math.round(Math.max(0, Number(seconds) || 0) * nominalFps));
  const frames = totalFrames % nominalFps;
  const totalSec = Math.floor(totalFrames / nominalFps);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60) + Math.max(0, Math.trunc(Number(startHour) || 0));
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}:${pad2(frames)}`;
}
