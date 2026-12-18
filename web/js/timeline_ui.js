/**
 * Timeline, audio waveform, Premiere-style zoombar, timecode/frame jump input,
 * and timeline pins/segments rendering controller.
 */
import { apiFetch } from './api.js';
import {
  fmtTime,
  sampleWaveformWindow,
  computeMaxZoom,
  formatZoomLabel,
  clampZoomWindow,
  windowFromZoomAnchor,
  normalizeWheelPixels,
  parseJumpInput,
} from './timeline_math.js';

export function createTimelineController({
  dom,
  state,
  cmp,
  t,
  showToast,
  currentFrameIndex,
  seekToTime,
  syncCompareTime,
  drawOverlay,
  updateComposerControls,
  jumpToAnnotation,
}) {
  const {
    player,
    viewport,
    videoFrame,
    overlay,
    waveformCanvas,
    wfCtx,
    transportPanel,
    timeline,
    tlRangeStart,
    tlRangeEnd,
    zoombar,
    zoombarMarks,
    zbCtx,
    zoombarThumb,
    trackFill,
    pinsLayer,
    playhead,
    timeNow,
    jumpInput,
    timeTotal,
    frameNow,
    btnZoomCycle,
    btnLoopRange,
  } = dom;

  let lastWfDrawKey = '';
  let zbThumbKey = '';
  let zbMarksKey = '';
  let rangeLabelKey = '';
  const lastText = { now: '', total: '', frame: '', composer: '' };
  const layoutCache = { wfW: 0, wfH: 0, tlW: 1, zbW: 0, zbH: 0 };

  let waveformAbort = null;
  let waveformDetailAbort = null;
  let waveformDetailLoading = false;
  let jumpMode = null;

  function invalidateTimelineText(which = 'all') {
    if (which === 'all' || which === 'frame') lastText.frame = '';
    if (which === 'all' || which === 'composer') lastText.composer = '';
    if (which === 'all' || which === 'now') lastText.now = '';
    if (which === 'all' || which === 'total') lastText.total = '';
  }

  function abortWaveformFetch() {
    if (waveformAbort) {
      waveformAbort.abort();
      waveformAbort = null;
    }
  }

  function fitVideoFrame() {
    const cs = getComputedStyle(viewport);
    const barEl = dom.compareBar;
    const barActive = Boolean(barEl && barEl.classList.contains('active'));
    const barReserveH = barActive ? (barEl.offsetHeight || 22) + (parseFloat(cs.rowGap || cs.gap) || 6) : 0;
    const availW = Math.max(
      64,
      viewport.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
    );
    const availH = Math.max(
      64,
      viewport.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - barReserveH
    );
    const ar =
      player.videoWidth > 0 && player.videoHeight > 0
        ? player.videoWidth / player.videoHeight
        : state.meta.width > 0 && state.meta.height > 0
          ? state.meta.width / state.meta.height
          : 16 / 9;
    let fitW = Math.min(availW, availH * ar);
    let fitH = fitW / ar;
    if (fitH > availH) {
      fitH = availH;
      fitW = fitH * ar;
    }
    const wPx = `${Math.round(fitW)}px`;
    videoFrame.style.width = wPx;
    videoFrame.style.height = `${Math.round(fitH)}px`;
    if (barEl) barEl.style.width = wPx;
  }

  function refreshLayoutCache() {
    const wfRect = waveformCanvas.getBoundingClientRect();
    layoutCache.wfW = wfRect.width;
    layoutCache.wfH = wfRect.height;
    layoutCache.tlW = timeline.clientWidth || 1;
    layoutCache.zbW = zoombar.clientWidth || layoutCache.tlW;
    layoutCache.zbH = 12;
  }

  function resizeCanvas() {
    fitVideoFrame();
    refreshLayoutCache();
    zbThumbKey = '';
    zbMarksKey = '';
    lastWfDrawKey = '';
    const rect = overlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    state.lastDpr = dpr;
    const nw = Math.round(rect.width * dpr);
    const nh = Math.round(rect.height * dpr);
    if (overlay.width !== nw || overlay.height !== nh) {
      overlay.width = nw;
      overlay.height = nh;
    }
    drawOverlay(true);
    drawWaveform(true);
  }

  function getTimelineWindow(dur) {
    const safeDur = dur > 0 ? dur : 1;
    const maxZ = computeMaxZoom(safeDur, state.meta.fps || 30);
    state.timelineZoom = Math.max(1, Math.min(maxZ, state.timelineZoom || 1));
    const span = state.timelineZoom <= 1.005 ? safeDur : safeDur / state.timelineZoom;
    const maxStart = Math.max(0, safeDur - span);
    state.timelineViewStart = state.timelineZoom <= 1.005 ? 0 : Math.max(0, Math.min(maxStart, state.timelineViewStart));
    return { start: state.timelineViewStart, end: state.timelineViewStart + span, span };
  }

  function syncZoomUI() {
    btnZoomCycle.textContent = `🔍 ${formatZoomLabel(state.timelineZoom)}`;
    btnZoomCycle.classList.toggle('active', state.timelineZoom > 1.02);
  }

  function updateRangeLabels(win) {
    const zoomed = state.timelineZoom > 1.02;
    timeline.classList.toggle('zoomed', zoomed);
    if (!zoomed) {
      rangeLabelKey = '';
      return;
    }
    const key = `${Math.round(win.start * 10)}:${Math.round(win.end * 10)}`;
    if (key === rangeLabelKey) return;
    rangeLabelKey = key;
    tlRangeStart.textContent = fmtTime(win.start);
    tlRangeEnd.textContent = fmtTime(win.end);
  }

  function clearWaveformDetail() {
    if (waveformDetailAbort) {
      waveformDetailAbort.abort();
      waveformDetailAbort = null;
    }
    state.waveformDetail = null;
    state.waveformDetailSid = null;
    waveformDetailLoading = false;
    lastWfDrawKey = '';
  }

  async function fetchColdWaveform(sid) {
    if (waveformAbort) waveformAbort.abort();
    const ctrl = new AbortController();
    waveformAbort = ctrl;
    try {
      const res = await apiFetch(`/api/session-waveform?sid=${encodeURIComponent(sid)}`, {
        signal: ctrl.signal,
        timeoutMs: 45000,
      });
      if (!res.ok || sid !== state.sessionId) return;
      const data = await res.json();
      if (sid !== state.sessionId || data.aborted) return;
      state.waveformPeaks = Array.isArray(data.peaks) ? data.peaks : [];
      state.waveformCeilingRatio = Number(data.ceiling_ratio) || 0;
      drawWaveform(true);
    } catch {} finally {
      if (waveformAbort === ctrl) waveformAbort = null;
    }
  }

  async function maybeFetchWaveformDetail() {
    if (!state.sessionId || state.timelineZoom <= 2 || state.meta.has_audio === false) return;
    if (state.waveformDetailSid === state.sessionId && (state.waveformDetail !== null || waveformDetailLoading)) return;
    if (waveformDetailAbort) waveformDetailAbort.abort();
    const targetSid = state.sessionId;
    const ctrl = new AbortController();
    waveformDetailAbort = ctrl;
    state.waveformDetailSid = targetSid;
    waveformDetailLoading = true;
    try {
      const res = await apiFetch(`/api/session-waveform-detail?sid=${encodeURIComponent(targetSid)}`, {
        signal: ctrl.signal,
        timeoutMs: 45000,
      });
      if (!res.ok || targetSid !== state.sessionId) return;
      const data = await res.json();
      if (targetSid !== state.sessionId || data.aborted) return;
      if (data.has_audio && data.b64 && data.rate > 0) {
        const binStr = atob(data.b64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        state.waveformDetail = { rate: Number(data.rate), data: bytes };
      } else {
        state.waveformDetail = { rate: 0, data: new Uint8Array(0) };
      }
      lastWfDrawKey = '';
      drawWaveform(true);
    } catch {
      if (state.waveformDetailSid === targetSid && state.waveformDetail === null) state.waveformDetailSid = null;
    } finally {
      if (waveformDetailAbort === ctrl) waveformDetailAbort = null;
      if (state.waveformDetailSid === targetSid) waveformDetailLoading = false;
    }
  }

  function renderPins() {
    pinsLayer.replaceChildren();
    const dur = player.duration || state.meta.duration || 1;
    const win = getTimelineWindow(dur);
    if (state.qcReport && state.qcSid === state.sessionId && win.span > 0) {
      for (const sc of state.qcReport.scenes || []) {
        if (sc.time < win.start || sc.time > win.end) continue;
        const tick = document.createElement('div');
        tick.className = 'qc-scene-tick';
        tick.style.left = `${((sc.time - win.start) / win.span) * 100}%`;
        pinsLayer.appendChild(tick);
      }
      for (const iss of state.qcReport.issues || []) {
        if (iss.kind === 'loudness') continue;
        const s = Math.max(win.start, iss.time);
        const e = Math.min(win.end, iss.end_time || iss.time + 0.15);
        if (e < win.start || s > win.end) continue;
        const mark = document.createElement('div');
        mark.className = `qc-tl-mark ${iss.kind}`;
        mark.style.left = `${((s - win.start) / win.span) * 100}%`;
        mark.style.width = `${Math.max(0.8, ((Math.max(e, s + 0.08) - s) / win.span) * 100)}%`;
        mark.title = `${fmtTime(iss.time)} · ${iss.label}`;
        mark.onclick = (ev) => {
          ev.stopPropagation();
          player.pause();
          seekToTime(iss.time, { ensureVisible: true, centerView: true });
        };
        pinsLayer.appendChild(mark);
      }
    }
    if (cmp.sid && cmp.autoDiff && Array.isArray(cmp.autoDiff.changed_segments) && win.span > 0) {
      for (const seg of cmp.autoDiff.changed_segments) {
        const s = Math.max(win.start, Number(seg.start_time) || 0);
        const e = Math.min(win.end, Math.max(s + 0.08, Number(seg.end_time ?? seg.start_time) || 0));
        if (e < win.start || s > win.end) continue;
        const mark = document.createElement('div');
        mark.className = 'diff-tl-mark';
        mark.style.left = `${((s - win.start) / win.span) * 100}%`;
        mark.style.width = `${Math.max(1.0, ((e - s) / win.span) * 100)}%`;
        const rawPct = Number(seg.peak_changed_pct || 0);
        const pctLabel = rawPct > 0 && rawPct < 0.1 ? '<0.1' : rawPct.toFixed(1);
        const jumpT = Number(seg.peak_time ?? seg.start_time) || 0;
        mark.title = t('autoDiffSegmentTitle', fmtTime(jumpT), pctLabel);
        mark.onclick = (ev) => {
          ev.stopPropagation();
          player.pause();
          seekToTime(jumpT, { ensureVisible: true, centerView: true });
        };
        pinsLayer.appendChild(mark);
      }
    }
    for (const a of state.annotations) {
      if (a.time < win.start - 0.01 || a.time > win.end + 0.01) continue;
      const pin = document.createElement('div');
      const stCls = a.status === 'resolved' ? ' resolved' : a.status === 'needs_review' ? ' review' : '';
      pin.className = `pin${stCls}${a.id === state.activeId ? ' active' : ''}`;
      const pct = win.span > 0 ? ((a.time - win.start) / win.span) * 100 : 0;
      pin.style.left = `${Math.min(99.5, Math.max(0.5, pct))}%`;
      pin.title = `${fmtTime(a.time)} · ${(a.text || '').slice(0, 40)}`;
      pin.onclick = (e) => {
        e.stopPropagation();
        jumpToAnnotation(a.id);
      };
      pinsLayer.appendChild(pin);
    }
  }

  function commitTimelineView({ lockUser = false, announce = false } = {}) {
    state.userViewLock = state.timelineZoom > 1.005 ? Boolean(lockUser) : false;
    syncZoomUI();
    updateRangeLabels(getTimelineWindow(player.duration || state.meta.duration || 1));
    renderPins();
    updateComposerControls();
    lastWfDrawKey = '';
    zbThumbKey = '';
    maybeFetchWaveformDetail();
    updateTimelineVisual();
    if (announce) showToast(t('zoomToast', state.timelineZoom));
  }

  function setTimelineZoom(nextZoom, anchorTime = null, anchorRatio = 0.5, announce = false, lockUser = false) {
    const dur = player.duration || state.meta.duration || 1;
    const anchor = anchorTime !== null ? anchorTime : player.currentTime || 0;
    const w = windowFromZoomAnchor(nextZoom, anchor, anchorRatio, dur, state.meta.fps || 30);
    state.timelineZoom = w.zoom;
    state.timelineViewStart = w.start;
    commitTimelineView({ lockUser, announce });
  }

  function setTimelineWindow(start, end, fixedEdge = null, lockUser = true) {
    const dur = player.duration || state.meta.duration || 1;
    const w = clampZoomWindow(start, end, dur, state.meta.fps || 30, fixedEdge);
    state.timelineZoom = w.zoom;
    state.timelineViewStart = w.start;
    commitTimelineView({ lockUser, announce: false });
  }

  function resetTimelineView() {
    state.timelineZoom = 1;
    state.timelineViewStart = 0;
    state.userViewLock = false;
    state.lastPlayheadSec = 0;
    zbThumbKey = '';
    zbMarksKey = '';
    rangeLabelKey = '';
    clearWaveformDetail();
    timeline.classList.remove('zoomed');
    syncZoomUI();
  }

  function zoomByFactorAroundPlayhead(factor) {
    const dur = player.duration || state.meta.duration || 1;
    const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
    const win = getTimelineWindow(dur);
    const inView = tNow >= win.start && tNow <= win.end && win.span > 0;
    const ratio = inView ? (tNow - win.start) / win.span : 0.5;
    setTimelineZoom(state.timelineZoom * factor, tNow, ratio, true, true);
  }

  function ensureTimeInView(tSec, dur, center = false) {
    if (state.timelineZoom <= 1.005 || !(dur > 0)) return false;
    const win = getTimelineWindow(dur);
    if (tSec >= win.start && tSec <= win.end) return false;
    const margin = center ? 0.5 : 0.15;
    state.timelineViewStart = Math.max(0, Math.min(dur - win.span, tSec - win.span * margin));
    zbThumbKey = '';
    updateRangeLabels(getTimelineWindow(dur));
    renderPins();
    updateComposerControls();
    lastWfDrawKey = '';
    return true;
  }

  function openJumpInput(mode) {
    if (!state.sessionId) return;
    jumpMode = mode;
    timeNow.style.display = 'none';
    jumpInput.style.display = 'inline-block';
    jumpInput.value = mode === 'frame' ? String(currentFrameIndex()) : fmtTime(player.currentTime || 0);
    jumpInput.focus();
    jumpInput.select();
  }

  function closeJumpInput() {
    jumpMode = null;
    jumpInput.style.display = 'none';
    timeNow.style.display = '';
  }

  function drawWaveform(force = false) {
    if (layoutCache.wfW <= 0 || layoutCache.wfH <= 0) refreshLayoutCache();
    if (layoutCache.wfW <= 0 || layoutCache.wfH <= 0) return;
    const dpr = state.lastDpr || window.devicePixelRatio || 1;
    const cw = Math.round(layoutCache.wfW * dpr);
    const ch = Math.round(layoutCache.wfH * dpr);
    const resized = waveformCanvas.width !== cw || waveformCanvas.height !== ch;
    if (resized) {
      waveformCanvas.width = cw;
      waveformCanvas.height = ch;
    }
    const hasDetail = Boolean(
      state.waveformDetail && state.waveformDetail.data && state.waveformDetail.data.length > 0 && state.waveformDetail.rate > 0
    );
    if (!state.waveformPeaks.length && !hasDetail) {
      if (force || resized || lastWfDrawKey !== 'empty') {
        lastWfDrawKey = 'empty';
        wfCtx.clearRect(0, 0, cw, ch);
      }
      return;
    }
    const dur = player.duration || state.meta.duration || 1;
    const win = getTimelineWindow(dur);
    const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
    const visRatio = win.span > 0 ? Math.min(1, Math.max(0, (tNow - win.start) / win.span)) : 0;
    const splitPx = Math.round(visRatio * cw);
    const srcTag = hasDetail ? `d${state.waveformDetail.data.length}` : `b${state.waveformPeaks.length}`;
    const drawKey = `${cw}x${ch}|${srcTag}|${splitPx}@${state.timelineZoom.toFixed(3)}:${Math.round(win.start * 1000)}`;
    if (!force && !resized && drawKey === lastWfDrawKey) return;
    lastWfDrawKey = drawKey;

    wfCtx.clearRect(0, 0, cw, ch);
    const sampled = sampleWaveformWindow(
      state.waveformPeaks,
      state.waveformDetail,
      win.start,
      win.span,
      dur,
      cw,
      dpr
    );
    const bars = sampled.bars;
    const n = bars.length;
    if (!n) return;

    const step = cw / n;
    const barW = Math.max(1.5 * dpr, Math.min(step * 0.68, Math.max(2 * dpr, step - 1.5 * dpr)));
    const midY = ch / 2;
    const playedColor = 'rgba(96, 165, 250, 0.48)';
    const baseColor = 'rgba(255, 255, 255, 0.16)';
    const clipColor = 'rgba(244, 63, 94, 0.88)';
    let curColor = '';
    for (let i = 0; i < n; i++) {
      const rawAmp = Math.min(1, Number(bars[i]) || 0);
      const amp = Math.max(0.06, rawAmp);
      const bh = Math.max(2 * dpr, amp * ch * 0.86);
      const x = i * step + (step - barW) / 2;
      const y = midY - bh / 2;
      const isClip = state.waveformCeilingRatio > 0 && rawAmp * state.waveformCeilingRatio >= 0.89;
      const nextColor = isClip ? clipColor : x + barW * 0.5 <= splitPx ? playedColor : baseColor;
      if (nextColor !== curColor) {
        curColor = nextColor;
        wfCtx.fillStyle = curColor;
      }
      wfCtx.fillRect(x, y, barW, bh);
    }
  }

  function updateZoombar(tNow, dur) {
    const safeDur = dur > 0 ? dur : 1;
    const win = getTimelineWindow(safeDur);
    const wCss = Math.max(40, layoutCache.zbW || layoutCache.tlW || 400);
    const minThumbPct = Math.min(100, (18 / wCss) * 100);
    const widthPct = Math.min(100, Math.max(minThumbPct, (win.span / safeDur) * 100));
    const maxStart = Math.max(0, safeDur - win.span);
    const leftPct = maxStart > 1e-6 ? (win.start / maxStart) * (100 - widthPct) : 0;
    const nextThumbKey = `${leftPct.toFixed(3)}:${widthPct.toFixed(3)}`;
    if (nextThumbKey !== zbThumbKey) {
      zbThumbKey = nextThumbKey;
      zoombarThumb.style.left = `${leftPct.toFixed(3)}%`;
      zoombarThumb.style.width = `${widthPct.toFixed(3)}%`;
      const centerPct = Math.round(((win.start + win.span * 0.5) / safeDur) * 100);
      zoombar.setAttribute('aria-valuenow', String(Math.min(100, Math.max(0, centerPct))));
    }

    const dpr = state.lastDpr || window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(wCss * dpr));
    const ch = Math.max(1, Math.round(12 * dpr));
    const phPx = Math.round(Math.min(1, Math.max(0, tNow / safeDur)) * cw);
    const annSig = `${state.annVersion}:${state.activeId || ''}`;
    const nextMarksKey = `${cw}x${ch}|${phPx}|${annSig}`;
    if (nextMarksKey === zbMarksKey) return;
    zbMarksKey = nextMarksKey;

    if (zoombarMarks.width !== cw || zoombarMarks.height !== ch) {
      zoombarMarks.width = cw;
      zoombarMarks.height = ch;
    }
    zbCtx.clearRect(0, 0, cw, ch);
    const dotR = Math.max(1.6 * dpr, 2.2 * dpr);
    const midY = ch / 2;
    for (const a of state.annotations) {
      const ax = Math.min(cw - dotR, Math.max(dotR, ((a.time || 0) / safeDur) * cw));
      zbCtx.fillStyle =
        a.id === state.activeId
          ? '#f43f5e'
          : a.status === 'resolved'
            ? 'rgba(34,197,94,0.85)'
            : a.status === 'needs_review'
              ? '#38bdf8'
              : '#f59e0b';
      zbCtx.beginPath();
      zbCtx.arc(ax, midY, a.id === state.activeId ? dotR * 1.2 : dotR, 0, Math.PI * 2);
      zbCtx.fill();
    }
    zbCtx.fillStyle = '#ffffff';
    zbCtx.fillRect(Math.min(cw - Math.ceil(1.5 * dpr), Math.max(0, phPx)), 1, Math.max(1.5 * dpr, 1.5), ch - 2);
  }

  function getActiveLoopSpan() {
    if (state.spanStart !== null && state.spanEnd !== null && state.spanEnd > state.spanStart + 0.05) {
      return [state.spanStart, state.spanEnd];
    }
    if (state.activeId) {
      const a = state.annotations.find((x) => x.id === state.activeId);
      if (a && a.end_time && a.end_time > a.time + 0.05) return [a.time, a.end_time];
    }
    return null;
  }

  function updateTimelineVisual() {
    const dur = player.duration || state.meta.duration || 1;
    const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
    if (state.loopRangeEnabled && !player.paused && !player.ended) {
      const lsp = getActiveLoopSpan();
      const lead = Math.max(0.015, 0.03 * (player.playbackRate || 1));
      if (lsp && tNow >= lsp[1] - lead) {
        seekToTime(lsp[0]);
        return;
      }
    }
    if (state.timelineZoom > 1.005 && !player.paused && !player.ended && dur > 0) {
      const winBefore = getTimelineWindow(dur);
      const crossedRight = state.lastPlayheadSec <= winBefore.end + 0.05 && tNow > winBefore.end;
      if (crossedRight || (!state.userViewLock && (tNow < winBefore.start || tNow > winBefore.end))) {
        state.userViewLock = false;
        state.timelineViewStart = Math.max(0, Math.min(dur - winBefore.span, tNow));
        zbThumbKey = '';
        updateRangeLabels(getTimelineWindow(dur));
        renderPins();
        updateComposerControls();
        lastWfDrawKey = '';
      }
    }
    state.lastPlayheadSec = tNow;
    const win = getTimelineWindow(dur);
    const ratio = win.span > 0 ? Math.min(1, Math.max(0, (tNow - win.start) / win.span)) : 0;
    trackFill.style.transform = `scaleX(${ratio})`;
    playhead.style.transform = `translateX(${ratio * (layoutCache.tlW || 1)}px)`;

    const hasRealDur = Boolean(state.sessionId) && ((Number.isFinite(player.duration) && player.duration > 0) || (state.meta.duration > 0));
    const fIdx = hasRealDur ? currentFrameIndex() : 0;
    const tc = hasRealDur ? fmtTime(tNow) : '--:--.---';
    if (tc !== lastText.now) {
      lastText.now = tc;
      timeNow.textContent = tc;
    }
    const totalTxt = hasRealDur ? `/ ${fmtTime(dur)}` : '/ --:--.---';
    if (totalTxt !== lastText.total) {
      lastText.total = totalTxt;
      timeTotal.textContent = totalTxt;
    }
    const frameTxt = t('frameLabel', fIdx);
    if (frameTxt !== lastText.frame) {
      lastText.frame = frameTxt;
      frameNow.textContent = frameTxt;
    }

    if (!state.editingId) {
      const compTxt =
        state.spanStart !== null && state.spanEnd !== null
          ? `${fmtTime(state.spanStart)} → ${fmtTime(state.spanEnd)}`
          : state.spanStart !== null
            ? `${fmtTime(state.spanStart)} → ${tc}`
            : tc;
      if (compTxt !== lastText.composer) {
        lastText.composer = compTxt;
        dom.composerTc.textContent = compTxt;
      }
    }
    syncCompareTime(false);
    drawWaveform(false);
    updateZoombar(tNow, dur);
    drawOverlay(false);
  }

  // Event bindings
  timeNow.onclick = () => openJumpInput('time');
  frameNow.onclick = () => openJumpInput('frame');
  jumpInput.addEventListener('blur', closeJumpInput);
  jumpInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeJumpInput();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const dur = player.duration || state.meta.duration || 0;
      const fps = state.meta.fps || 30;
      const target = parseJumpInput(jumpInput.value, fps, dur, jumpMode === 'frame');
      if (target === null) {
        showToast(t('invalidJump'));
        return;
      }
      closeJumpInput();
      player.pause();
      seekToTime(target, { ensureVisible: true, centerView: true });
    }
  });

  btnZoomCycle.onclick = () => {
    if (state.timelineZoom > 1.02) setTimelineZoom(1, null, 0.5, true, false);
    else setTimelineZoom(4, player.currentTime || 0, 0.5, true, true);
  };
  btnLoopRange.onclick = () => {
    state.loopRangeEnabled = !state.loopRangeEnabled;
    btnLoopRange.classList.toggle('btn-compare-active', state.loopRangeEnabled);
    const lsp = getActiveLoopSpan();
    showToast(state.loopRangeEnabled ? (lsp ? t('loopRangeOn') : t('loopVideoOn')) : t('loopRangeOff'));
  };

  // Timeline scrubbing
  let scrubbing = false;
  let scrubPointerId = null;
  function scrubAt(e) {
    const r = timeline.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
    const dur = player.duration || state.meta.duration || 0;
    const win = getTimelineWindow(dur);
    state.userViewLock = false;
    seekToTime(win.start + ratio * win.span);
  }
  function endScrub(e) {
    if (!scrubbing) return;
    const pid = scrubPointerId;
    scrubbing = false;
    scrubPointerId = null;
    if (pid !== null) {
      try { timeline.releasePointerCapture(e?.pointerId ?? pid); } catch {}
    }
  }
  timeline.addEventListener('pointerdown', (e) => {
    if (e.target.classList.contains('pin')) return;
    player.pause();
    scrubbing = true;
    scrubPointerId = e.pointerId;
    try { timeline.setPointerCapture(e.pointerId); } catch {}
    scrubAt(e);
  });
  timeline.addEventListener('pointermove', (e) => {
    if (scrubbing) scrubAt(e);
  });
  timeline.addEventListener('pointerup', endScrub);
  timeline.addEventListener('pointercancel', endScrub);
  timeline.addEventListener('lostpointercapture', endScrub);

  // Premiere-style Zoombar pointer interaction
  let zbDrag = null;
  let zbMoveRaf = null;
  let zbLatestClientX = 0;

  function flushZoombarDrag() {
    zbMoveRaf = null;
    if (!zbDrag) return;
    const dx = zbLatestClientX - zbDrag.startX;
    if (zbDrag.mode === 'left') {
      const dt = (dx / (zbDrag.trackW || 1)) * zbDrag.dur;
      setTimelineWindow(zbDrag.initStart + dt, zbDrag.initEnd, 'right', true);
    } else if (zbDrag.mode === 'right') {
      const dt = (dx / (zbDrag.trackW || 1)) * zbDrag.dur;
      setTimelineWindow(zbDrag.initStart, zbDrag.initEnd + dt, 'left', true);
    } else {
      const span = zbDrag.initEnd - zbDrag.initStart;
      const maxStart = Math.max(0, zbDrag.dur - span);
      const travelPx = zbDrag.trackW - (zbDrag.thumbW || 0);
      const dt =
        travelPx >= 1 && maxStart > 0
          ? (dx / travelPx) * maxStart
          : (dx / (zbDrag.trackW || 1)) * zbDrag.dur;
      setTimelineWindow(zbDrag.initStart + dt, zbDrag.initEnd + dt, null, true);
    }
  }

  zoombar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const dur = player.duration || state.meta.duration || 0;
    if (!(dur > 0)) return;
    e.preventDefault();
    const barRect = zoombar.getBoundingClientRect();
    const thumbRect = zoombarThumb.getBoundingClientRect();
    const trackW = barRect.width || 1;
    let win = getTimelineWindow(dur);
    const edgePx = Math.min(9, Math.max(5, thumbRect.width * 0.25));
    let mode = 'pan';

    if (e.clientX >= thumbRect.left - 3 && e.clientX <= thumbRect.left + edgePx) {
      mode = 'left';
    } else if (e.clientX >= thumbRect.right - edgePx && e.clientX <= thumbRect.right + 3) {
      mode = 'right';
    } else if (e.clientX < thumbRect.left || e.clientX > thumbRect.right) {
      const clickRatio = Math.min(1, Math.max(0, (e.clientX - barRect.left) / trackW));
      const clickTime = clickRatio * dur;
      setTimelineWindow(clickTime - win.span / 2, clickTime + win.span / 2, null, true);
      win = getTimelineWindow(dur);
      mode = 'pan';
    }

    const freshThumbW = zoombarThumb.getBoundingClientRect().width || thumbRect.width;
    zbDrag = {
      pointerId: e.pointerId,
      mode,
      startX: e.clientX,
      trackW,
      thumbW: freshThumbW,
      dur,
      initStart: win.start,
      initEnd: win.end,
    };
    zbLatestClientX = e.clientX;
    state.userViewLock = true;
    zoombar.classList.add('dragging');
    zoombar.setPointerCapture(e.pointerId);
  });

  zoombar.addEventListener('pointermove', (e) => {
    if (!zbDrag) return;
    zbLatestClientX = e.clientX;
    if (zbMoveRaf === null) zbMoveRaf = requestAnimationFrame(flushZoombarDrag);
  });

  function endZoombarDrag(e) {
    if (!zbDrag) return;
    if (zbMoveRaf !== null) {
      cancelAnimationFrame(zbMoveRaf);
      zbMoveRaf = null;
      flushZoombarDrag();
    }
    const pid = zbDrag.pointerId;
    zbDrag = null;
    zoombar.classList.remove('dragging');
    try { zoombar.releasePointerCapture(e?.pointerId ?? pid); } catch {}
  }
  zoombar.addEventListener('pointerup', endZoombarDrag);
  zoombar.addEventListener('pointercancel', endZoombarDrag);
  zoombar.addEventListener('lostpointercapture', endZoombarDrag);
  zoombar.addEventListener('dblclick', (e) => {
    e.preventDefault();
    setTimelineZoom(1, null, 0.5, true, false);
  });
  zoombar.addEventListener('keydown', (e) => {
    const dur = player.duration || state.meta.duration || 0;
    if (!(dur > 0)) return;
    const win = getTimelineWindow(dur);
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      const step = win.span * (e.shiftKey ? 0.5 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1);
      setTimelineWindow(win.start + step, win.end + step, null, true);
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      setTimelineWindow(0, win.span, null, true);
    } else if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      setTimelineWindow(dur - win.span, dur, null, true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      setTimelineZoom(1, null, 0.5, true, false);
    }
  });

  // rAF-coalesced smooth wheel / trackpad / pinch zoom & pan across the entire transport panel
  let wheelAccumLogZ = 0;
  let wheelAccumPanPx = 0;
  let wheelClientX = 0;
  let wheelRafId = null;

  function flushTransportWheel() {
    wheelRafId = null;
    const dur = player.duration || state.meta.duration || 0;
    const logZ = wheelAccumLogZ;
    const panPx = wheelAccumPanPx;
    wheelAccumLogZ = 0;
    wheelAccumPanPx = 0;
    if (!(dur > 0)) return;

    const r = timeline.getBoundingClientRect();
    const width = r.width || 300;
    const ratio = Math.min(1, Math.max(0, (wheelClientX - r.left) / width));
    let win = getTimelineWindow(dur);

    if (Math.abs(logZ) > 1e-4) {
      const anchorTime = win.start + ratio * win.span;
      const w = windowFromZoomAnchor(state.timelineZoom * Math.exp(logZ), anchorTime, ratio, dur, state.meta.fps || 30);
      state.timelineZoom = w.zoom;
      state.timelineViewStart = w.start;
      win = getTimelineWindow(dur);
    }
    if (Math.abs(panPx) > 0.1 && state.timelineZoom > 1.005) {
      const dt = (panPx / width) * win.span;
      state.timelineViewStart = Math.max(0, Math.min(dur - win.span, state.timelineViewStart + dt));
    }
    commitTimelineView({ lockUser: true, announce: false });
  }

  transportPanel.addEventListener(
    'wheel',
    (e) => {
      const dur = player.duration || state.meta.duration || 0;
      if (!(dur > 0)) return;
      e.preventDefault();
      const dxPx = normalizeWheelPixels(e.deltaX, e.deltaMode);
      const dyPx = normalizeWheelPixels(e.deltaY, e.deltaMode);
      wheelClientX = e.clientX;

      if (e.ctrlKey) {
        wheelAccumLogZ += -dyPx * 0.012;
      } else if (e.shiftKey || (Math.abs(dxPx) > Math.abs(dyPx) && Math.abs(dxPx) > 0.5)) {
        const panDelta = Math.abs(dxPx) >= Math.abs(dyPx) ? dxPx : dyPx;
        wheelAccumPanPx += panDelta;
      } else if (Math.abs(dyPx) > 0.05) {
        wheelAccumLogZ += -dyPx * 0.0024;
      } else {
        return;
      }
      if (wheelRafId === null) wheelRafId = requestAnimationFrame(flushTransportWheel);
    },
    { passive: false }
  );

  return {
    fitVideoFrame,
    refreshLayoutCache,
    resizeCanvas,
    getTimelineWindow,
    syncZoomUI,
    clearWaveformDetail,
    fetchColdWaveform,
    abortWaveformFetch,
    renderPins,
    commitTimelineView,
    setTimelineZoom,
    setTimelineWindow,
    resetTimelineView,
    zoomByFactorAroundPlayhead,
    ensureTimeInView,
    openJumpInput,
    closeJumpInput,
    isJumpOpen: () => jumpMode !== null,
    drawWaveform,
    getActiveLoopSpan,
    updateTimelineVisual,
    invalidateTimelineText,
  };
}
