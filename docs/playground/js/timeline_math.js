/**
 * Pure waveform downsampling, Premiere-style continuous zoom math, and timecode formatting.
 * Zero DOM dependencies — directly importable in Node unit tests.
 */

export function fmtTime(sec) {
  const totalMs = Math.round(Math.max(0, Number(sec) || 0) * 1000);
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const totalM = Math.floor(totalS / 60);
  const m = totalM % 60;
  const h = Math.floor(totalM / 60);
  const p2 = (n) => String(n).padStart(2, '0');
  const p3 = (n) => String(n).padStart(3, '0');
  return h > 0 ? `${p2(h)}:${p2(m)}:${p2(s)}.${p3(ms)}` : `${p2(m)}:${p2(s)}.${p3(ms)}`;
}

// @va-wave-math-start
export function sampleWaveformWindow(basePeaks, detail, winStart, winSpan, dur, cw, dpr = 1) {
  const safeDur = dur > 0 ? dur : 1;
  const maxBars = Math.max(1, Math.floor(cw / Math.max(1, 3 * dpr)));
  const hasBase = Array.isArray(basePeaks) && basePeaks.length > 0;
  const hasDetail = Boolean(detail && detail.data && detail.data.length > 0 && detail.rate > 0);
  if (!hasBase && !hasDetail) return { source: 'none', bars: [] };

  const baseVisiblePts = hasBase ? (winSpan / safeDur) * basePeaks.length : 0;
  const useDetail = hasDetail && (!hasBase || baseVisiblePts < maxBars);

  if (useDetail) {
    const arr = detail.data;
    const total = arr.length;
    const i0 = Math.max(0, Math.min(total - 1, Math.floor(winStart * detail.rate)));
    const i1 = Math.max(i0 + 1, Math.min(total, Math.ceil((winStart + winSpan) * detail.rate)));
    const visPts = Math.max(1, i1 - i0);
    const n = Math.min(visPts, maxBars);
    const bars = new Array(n);
    for (let i = 0; i < n; i++) {
      const s = i0 + Math.floor((i * visPts) / n);
      let e = i0 + Math.floor(((i + 1) * visPts) / n);
      if (e <= s) e = Math.min(i1, s + 1);
      let mx = 0;
      for (let j = s; j < e; j++) {
        if (arr[j] > mx) mx = arr[j];
      }
      bars[i] = mx / 255;
    }
    return { source: 'detail', bars };
  }

  const total = basePeaks.length;
  const i0 = Math.max(0, Math.min(total - 1, Math.floor((winStart / safeDur) * total)));
  const i1 = Math.max(i0 + 1, Math.min(total, Math.ceil(((winStart + winSpan) / safeDur) * total)));
  const visPts = Math.max(1, i1 - i0);
  const n = Math.min(visPts, maxBars);
  const bars = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = i0 + Math.floor((i * visPts) / n);
    let e = i0 + Math.floor(((i + 1) * visPts) / n);
    if (e <= s) e = Math.min(i1, s + 1);
    let mx = 0;
    for (let j = s; j < e; j++) {
      const v = Number(basePeaks[j]) || 0;
      if (v > mx) mx = v;
    }
    bars[i] = mx;
  }
  return { source: 'base', bars };
}
// @va-wave-math-end

// @va-zoom-math-start
export function computeMinZoomSpan(dur, fps = 30) {
  const safeDur = dur > 0 ? dur : 1;
  const safeFps = fps > 0 ? fps : 30;
  return Math.min(safeDur, Math.max(0.5, 30 / safeFps));
}

export function computeMaxZoom(dur, fps = 30) {
  const safeDur = dur > 0 ? dur : 1;
  return Math.max(1, safeDur / computeMinZoomSpan(safeDur, fps));
}

export function formatZoomLabel(zoom) {
  const z = Number.isFinite(zoom) && zoom > 1.02 ? zoom : 1;
  if (z === 1) return '1×';
  return z < 10 ? `${z.toFixed(1).replace(/\.0$/, '')}×` : `${Math.round(z)}×`;
}

export function clampZoomWindow(start, end, dur, fps = 30, fixedEdge = null) {
  const safeDur = dur > 0 ? dur : 1;
  const minSpan = computeMinZoomSpan(safeDur, fps);
  let s = Number.isFinite(start) ? start : 0;
  let e = Number.isFinite(end) ? end : safeDur;
  if (fixedEdge === 'right') {
    e = Math.max(minSpan, Math.min(safeDur, e));
    s = Math.max(0, Math.min(e - minSpan, s));
  } else if (fixedEdge === 'left') {
    s = Math.max(0, Math.min(safeDur - minSpan, s));
    e = Math.min(safeDur, Math.max(s + minSpan, e));
  } else {
    const spanReq = Math.min(safeDur, Math.max(minSpan, e - s));
    s = Math.max(0, Math.min(safeDur - spanReq, s));
    e = s + spanReq;
  }
  const span = Math.max(1e-6, e - s);
  if (span >= safeDur - 1e-5) {
    return { start: 0, end: safeDur, span: safeDur, zoom: 1 };
  }
  return { start: s, end: e, span, zoom: Math.max(1, safeDur / span) };
}

export function windowFromZoomAnchor(nextZoom, anchorTime, anchorRatio, dur, fps = 30) {
  const safeDur = dur > 0 ? dur : 1;
  const maxZ = computeMaxZoom(safeDur, fps);
  const z = Math.max(1, Math.min(maxZ, Number(nextZoom) || 1));
  if (z <= 1.005) return { start: 0, end: safeDur, span: safeDur, zoom: 1 };
  const span = safeDur / z;
  const r = Math.max(0, Math.min(1, Number.isFinite(anchorRatio) ? anchorRatio : 0.5));
  const a = Math.max(0, Math.min(safeDur, Number.isFinite(anchorTime) ? anchorTime : 0));
  const start = Math.max(0, Math.min(safeDur - span, a - r * span));
  return { start, end: start + span, span, zoom: z };
}

export function normalizeWheelPixels(delta, deltaMode = 0) {
  const d = Number(delta) || 0;
  if (deltaMode === 1) return d * 20;
  if (deltaMode === 2) return d * 240;
  return d;
}
// @va-zoom-math-end

export function parseJumpInput(raw, fps, dur, preferFrame) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fMatch = /^[fF#]\s*(\d+)$/.exec(s);
  if (fMatch) return Math.min(dur, Math.max(0, (parseInt(fMatch[1], 10) + 0.05) / fps));
  if (preferFrame && /^\d+$/.test(s)) return Math.min(dur, Math.max(0, (parseInt(s, 10) + 0.05) / fps));
  if (s.includes(':')) {
    const parts = s.split(':').map((p) => Number(p.trim()));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    let sec = 0;
    if (parts.length === 2) sec = parts[0] * 60 + parts[1];
    else if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
    else return null;
    return Math.min(dur, Math.max(0, sec));
  }
  const num = Number(s.replace(/s$/i, ''));
  if (Number.isFinite(num) && num >= 0) return Math.min(dur, num);
  return null;
}
