/**
 * Video Annotator Workbench — main browser entrypoint (zero-build native ES module).
 */
import { I18N, detectInitialLang, createTranslator } from './i18n.js';
import {
  fmtTime,
  sampleWaveformWindow,
  computeMinZoomSpan,
  computeMaxZoom,
  formatZoomLabel,
  clampZoomWindow,
  windowFromZoomAnchor,
  normalizeWheelPixels,
  parseJumpInput,
} from './timeline_math.js';
import { $, el, sidecarMode, getSidecarToken, createRequestSignal, apiFetch, apiFetchBuffer } from './api.js';
import { BLOB_VIDEO_MAX_BYTES, createMediaStreamController } from './media_stream.js';
import { hitTestBoxHandles, createCanvasDrawer } from './canvas_draw.js';
import { createFfmpegBannerController } from './ffmpeg_banner.js';
import { createPickerController } from './picker.js';

let lang = detectInitialLang();
const t = createTranslator(() => lang);

// ── DOM References ──────────────────────────────────────────────────
// Viewport & A/B Compare
const player = $('player'), comparePlayer = $('comparePlayer'), compareHud = $('compareHud'),
  compareDivider = $('compareDivider'), compareTagA = $('compareTagA'), compareTagB = $('compareTagB'),
  btnExitCompare = $('btnExitCompare'), btnCompareDiff = $('btnCompareDiff'),
  btnOffsetMinus = $('btnOffsetMinus'), btnOffsetReset = $('btnOffsetReset'), btnOffsetPlus = $('btnOffsetPlus'),
  viewport = $('viewport'), videoFrame = $('videoFrame'), overlay = $('overlay'), ctx = overlay.getContext('2d');
// Timeline, Waveform & Transport
const waveformCanvas = $('waveformCanvas'), wfCtx = waveformCanvas.getContext('2d'),
  transportPanel = $('transportPanel'), timeline = $('timeline'), tlRangeStart = $('tlRangeStart'), tlRangeEnd = $('tlRangeEnd'),
  zoombar = $('zoombar'), zoombarMarks = $('zoombarMarks'), zbCtx = zoombarMarks.getContext('2d'), zoombarThumb = $('zoombarThumb'),
  trackFill = $('trackFill'), trackRange = $('trackRange'), pinsLayer = $('pinsLayer'), playhead = $('playhead'),
  iconPlay = $('iconPlay'), iconPause = $('iconPause'), timeNow = $('timeNow'), jumpInput = $('jumpInput'),
  timeTotal = $('timeTotal'), frameNow = $('frameNow'), btnZoomCycle = $('btnZoomCycle'),
  btnLoopRange = $('btnLoopRange'), btnSpeedCycle = $('btnSpeedCycle');
// Header, Export & Banners
const liveDot = $('liveDot'), sessionSelect = $('sessionSelect'), btnOpenPicker = $('btnOpenPicker'),
  openPickerLabel = $('openPickerLabel'), btnCompare = $('btnCompare'), compareBtnLabel = $('compareBtnLabel'),
  btnRefresh = $('btnRefresh'), refreshBtnLabel = $('refreshBtnLabel'), exportWrap = $('exportWrap'),
  btnExport = $('btnExport'), exportBtnLabel = $('exportBtnLabel'), exportMenu = $('exportMenu'),
  btnShortcuts = $('btnShortcuts'), sendWrap = $('sendWrap'), btnSendToAI = $('btnSendToAI'),
  sendAILabel = $('sendAILabel'), btnSendModeCaret = $('btnSendModeCaret'), sendModeMenu = $('sendModeMenu'),
  codexModePrefillLabel = $('codexModePrefillLabel'), codexModeAutoLabel = $('codexModeAutoLabel'),
  ffmpegBanner = $('ffmpegBanner'),
  corruptBanner = $('corruptBanner'), parentReviewBanner = $('parentReviewBanner'), toastEl = $('toast');
// Composer & Comments Rail
const composerTc = $('composerTc'), btnToolBox = $('btnToolBox'), btnToolMove = $('btnToolMove'), btnToolArrow = $('btnToolArrow'),
  btnToolPen = $('btnToolPen'), btnToolEye = $('btnToolEye'), btnGridMode = $('btnGridMode'), btnRefAttach = $('btnRefAttach'), refFileInput = $('refFileInput'),
  refPreviewRow = $('refPreviewRow'), refPreviewThumb = $('refPreviewThumb'), refPreviewName = $('refPreviewName'), btnRemoveRef = $('btnRemoveRef'),
  btnQc = $('btnQc'), qcBtnLabel = $('qcBtnLabel'), qcPanel = $('qcPanel'),
  btnSpanToggle = $('btnSpanToggle'), btnClearSelection = $('btnClearSelection'), commentInput = $('commentInput'),
  composerHint = $('composerHint'), btnCancelEdit = $('btnCancelEdit'), btnSubmit = $('btnSubmit'),
  submitLabel = $('submitLabel'), railTitleText = $('railTitleText'), countPill = $('countPill'), commentsList = $('commentsList');
// Picker & Shortcuts Modals
const shortcutsBackdrop = $('shortcutsBackdrop'), shortcutsTitleText = $('shortcutsTitleText'),
  shortcutsGrid = $('shortcutsGrid'), btnCloseShortcuts = $('btnCloseShortcuts'),
  btnToggleLang = $('btnToggleLang'), btnToggleSingleKeys = $('btnToggleSingleKeys'),
  pickerBackdrop = $('pickerBackdrop'), pickerTitleText = $('pickerTitleText'), btnBrowseFinder = $('btnBrowseFinder'),
  browseNativeLabel = $('browseNativeLabel'), btnClosePicker = $('btnClosePicker'),
  tabRecentVideos = $('tabRecentVideos'), tabBrowseFolders = $('tabBrowseFolders'), folderShortcuts = $('folderShortcuts'),
  pickerPathInput = $('pickerPathInput'), btnLoadPath = $('btnLoadPath'), pickerSubhead = $('pickerSubhead'), pickerList = $('pickerList'),
  dropOverlay = $('dropOverlay'), dropOverlayLabel = $('dropOverlayLabel');


// ── Single-Source Application State ─────────────────────────────────
let currentConvId =
  (window.sidecar && window.sidecar.conversationId) ||
  new URLSearchParams(window.location.search).get('conversationId') ||
  '';

function getCurrentConvId() {
  const live = window.sidecar && typeof window.sidecar.conversationId === 'string'
    ? window.sidecar.conversationId.trim()
    : '';
  if (live && live !== currentConvId) currentConvId = live;
  return currentConvId;
}

// 1) Session, Revisions & Banners
let sessionId = null, sessionsList = [], annotations = [], serverBaseStates = {};
let meta = { name: '', fps: 30, duration: 0, width: 1920, height: 1080, size_bytes: 0, mtime_ms: 0 };
let lastKnownRev = '', pendingHotReloadStamp = '', annVersion = 0;
let sidecarCorruptMsg = '', parentReview = null, prevSnapshot = null, activeParentAnnId = null;
let aiWaiter = { active: false, host: '' }, hostTarget = { host: '', thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' }, lastTargetSessionSeq = 0;
let accessibilitySettingsPrompted = false;
const HOST_SEND_LS_KEYS = {
  Codex: 'va.codexSendMode',
  Claude: 'va.claudeSendMode',
  Cursor: 'va.cursorSendMode',
  'VS Code': 'va.vscodeSendMode',
  Windsurf: 'va.windsurfSendMode',
};
const hostSendModes = Object.fromEntries(
  Object.entries(HOST_SEND_LS_KEYS).map(([host, lsKey]) => [
    host,
    (() => {
      try { return localStorage.getItem(lsKey) === 'auto_send' ? 'auto_send' : 'prefill'; } catch { return 'prefill'; }
    })(),
  ])
);
function getActiveHostSendMode(host = hostTarget?.host) {
  return hostSendModes[host] === 'auto_send' ? 'auto_send' : 'prefill';
}
function setActiveHostSendMode(host, mode) {
  const clean = mode === 'auto_send' ? 'auto_send' : 'prefill';
  const key = HOST_SEND_LS_KEYS[host] ? host : 'Codex';
  hostSendModes[key] = clean;
  try {
    localStorage.setItem(HOST_SEND_LS_KEYS[key], clean);
  } catch {}
}
const transcodeSessions = new Set();

// 2) A/B Split Compare (single cohesive state object + atomic reset)
const cmp = { sid: null, name: '', split: 0.5, dragging: false, peekHidden: false, diffMode: false, offsetSec: 0, lastSeekAt: 0 };
function resetCompareState() {
  Object.assign(cmp, { sid: null, name: '', dragging: false, peekHidden: false, diffMode: false, offsetSec: 0, lastSeekAt: 0 });
}

// 3) Timeline, Playback & Waveform
let timelineZoom = 1, timelineViewStart = 0, userViewLock = false, lastPlayheadSec = 0;
let loopRangeEnabled = false, selectedBaseRate = 1.0;
let waveformPeaks = [], waveformCeilingRatio = 0, waveformDetail = null, waveformDetailSid = null;
let waveformDetailLoading = false, waveformDetailAbort = null;

// 4) Composer, Draft Shapes & Pointer Drag
let filterMode = 'all', activeId = null, editingId = null, reopenOnSubmit = false, drawTool = 'box';
let draftBox = null, draftBoxFrame = null, draftTargetBox = null, draftTargetBoxFrame = null;
let draftArrow = null, draftArrowFrame = null, draftStrokes = [], draftStrokesFrame = null, activePenStroke = null;
let draftColorSample = null, draftRefImage = null, draftRefPreviewUrl = '';
let qcReport = null, qcSid = null, qcInFlight = false, qcPanelOpen = false;
const qcDismissedIds = new Set();
let gridMode = (() => {
  try {
    const v = localStorage.getItem('va.gridMode');
    return ['auto', 'fine', 'thirds', 'off'].includes(v) ? v : 'auto';
  } catch { return 'auto'; }
})();
let hoverOverlayPt = null;
let spanStart = null, spanEnd = null;
let boxDragging = false, dragOrigin = null, dragPointerId = null, dragEditMode = null;

// 5) Undo / Redo Stack
const MAX_UNDO = 30;
let undoStack = [], redoStack = [], dragUndoSnap = null;

// 6) Async Requests, Timers & Layout Cache
let activateSeq = 0, compareSeq = 0, lastActivateStatus = 0;
let activateAbort = null, waveformAbort = null;
let persistInFlight = false, persistPending = false, exportInFlight = false;
let revPollTimer = null, revCheckInFlight = false, mediaAutoRetryKey = '', rafId = null, toastTimer = null;
let lastDpr = window.devicePixelRatio || 1;
// Layout sizes cached by ResizeObserver so the rAF path never forces a synchronous reflow.
const layoutCache = { wfW: 0, wfH: 0, tlW: 1, zbW: 0, zbH: 0 };

let singleKeyShortcutsEnabled = (() => {
  try { return localStorage.getItem('va_single_keys') !== '0'; } catch { return true; }
})();


// ── Modular Controllers (Media, Canvas Draw, FFmpeg Consent, Picker) ──
const {
  videoControllers,
  disposeVideoController,
  resolveMseMime,
  attachVideoMedia,
} = createMediaStreamController({
  player,
  transcodeSessions,
  resetPlayerStream: (vEl) => resetPlayerStream(vEl),
  updateTimelineVisual: () => updateTimelineVisual(),
  showToast: (msg, ms) => showToast(msg, ms),
  t,
});

const {
  traceRoundedRect,
  drawBox,
  drawArrow,
  isFrameInAnn,
  formatMoveBadge,
  drawTargetMove,
  drawStrokes,
  drawAlignmentGrid,
  relCoords,
  sampleVideoPixelHex,
} = createCanvasDrawer({
  ctx,
  overlay,
  player,
  getMeta: () => meta,
  getDrawState: () => ({ boxDragging, draftBox, draftTargetBox, hoverOverlayPt, drawTool, gridMode }),
  t,
});

const {
  renderFfmpegBanner,
  requestPortableFfmpegInstall,
  handleFfmpegStatus,
  setPendingActivate: setPendingFfmpegActivate,
} = createFfmpegBannerController({
  ffmpegBanner,
  showToast: (msg, ms) => showToast(msg, ms),
  t,
  activateSession: (opts) => activateSession(opts),
  getSessionId: () => sessionId,
  getCurrentTime: () => player.currentTime || 0,
});

const { openVideoPicker, closePicker, isFinderBusy } = createPickerController({
  dom: {
    btnOpenPicker, btnBrowseFinder, browseNativeLabel, btnClosePicker,
    pickerBackdrop, pickerTitleText, tabRecentVideos, tabBrowseFolders,
    folderShortcuts, pickerPathInput, btnLoadPath, pickerSubhead, pickerList,
    dropOverlay, dropOverlayLabel,
  },
  t,
  showToast: (msg, ms) => showToast(msg, ms),
  activateSession: (opts) => activateSession(opts),
  activateCompareVideo: (sid, name, vMeta) => activateCompareVideo(sid, name, vMeta),
  getCurrentConvId,
  getMeta: () => meta,
  nextCompareSeq: () => ++compareSeq,
  getCompareSeq: () => compareSeq,
});


// ── Helpers, Transport, Compare & Canvas ────────────────────────────

function setLiveDot(mode) {
  liveDot.classList.toggle('saving', mode === 'saving');
  liveDot.classList.toggle('offline', mode === 'offline');
}

function showToast(msg, durationMs = 2100) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), Math.max(1200, Number(durationMs) || 2100));
}

let decodedMediaTime = null;
let pendingFrameStep = null;
let frameStepSeq = 0;

function maybeResolvePendingFrameStep(actualMediaTime) {
  const st = pendingFrameStep;
  if (!st || !player.paused) return;
  const dur = player.duration || meta.duration || 0;
  const fps = meta.fps || 30;
  const eps = 1e-4;
  const moved =
    st.dir > 0 ? actualMediaTime > st.fromTime + eps : actualMediaTime < st.fromTime - eps;
  if (moved || st.attempt >= 12) {
    pendingFrameStep = null;
    updateTimelineVisual();
    return;
  }
  const nextTarget = st.targetTime + (st.dir / fps);
  if ((st.dir > 0 && dur > 0 && nextTarget >= dur - 1e-3) || (st.dir < 0 && nextTarget <= 0)) {
    pendingFrameStep = null;
    updateTimelineVisual();
    return;
  }
  st.attempt += 1;
  st.targetTime = nextTarget;
  decodedMediaTime = null;
  lastPlayheadSec = nextTarget;
  try { player.currentTime = nextTarget; } catch { pendingFrameStep = null; }
  syncCompareTime(true);
  updateTimelineVisual();
}

if (typeof player.requestVideoFrameCallback === 'function') {
  const onDecodedFrame = (_now, frameMeta) => {
    if (frameMeta && Number.isFinite(frameMeta.mediaTime)) {
      decodedMediaTime = frameMeta.mediaTime;
      if (pendingFrameStep) {
        maybeResolvePendingFrameStep(frameMeta.mediaTime);
      } else if (player.paused) {
        updateTimelineVisual();
      }
    }
    player.requestVideoFrameCallback(onDecodedFrame);
  };
  player.requestVideoFrameCallback(onDecodedFrame);
}
player.addEventListener('seeking', () => { decodedMediaTime = null; });
player.addEventListener('emptied', () => { decodedMediaTime = null; pendingFrameStep = null; });

function currentMediaTime() {
  if (player.paused && decodedMediaTime !== null && Math.abs(decodedMediaTime - (player.currentTime || 0)) < 0.25) {
    return decodedMediaTime;
  }
  return player.currentTime || 0;
}

function syncServerBaseStates(list) {
  const next = {};
  for (const a of list || []) {
    if (a && a.id) next[a.id] = { status: a.status, resolution_note: a.resolution_note || '' };
  }
  serverBaseStates = next;
}

function currentFrameIndex() {
  return Math.floor(currentMediaTime() * (meta.fps || 30) + 1e-4);
}

function hasDirtyDraft() {
  return Boolean(commentInput.value.trim() || draftBox || draftArrow || spanStart !== null || editingId !== null);
}

// ── Transport & Media Stream Lifecycle ──────────────────────────────
function syncTransportUI() {
  const isPlaying = Boolean(!player.paused && !player.ended && player.readyState >= 1);
  iconPlay.style.display = isPlaying ? 'none' : 'block';
  iconPause.style.display = isPlaying ? 'block' : 'none';
}

function resetPlayerStream(el) {
  if (!el) return;
  disposeVideoController(el);
  try { el.pause(); } catch {}
  el.removeAttribute('src');
  try { el.load(); } catch {}
  if (el === player) syncTransportUI();
}

function togglePlayPause() {
  if (!player.src && !player.currentSrc) {
    syncTransportUI();
    return;
  }
  if (player.paused || player.ended) {
    if (player.ended) {
      try { player.currentTime = 0; } catch {}
    }
    player.play().catch(() => syncTransportUI());
  } else {
    player.pause();
    if (player.playbackRate > 2) setPlaybackSpeed(selectedBaseRate, false);
    syncTransportUI();
  }
}

function setPlaybackSpeed(rate, updateBase = true) {
  player.playbackRate = rate;
  if (cmp.sid) comparePlayer.playbackRate = rate;
  if (updateBase && rate <= 2) selectedBaseRate = rate;
  btnSpeedCycle.textContent = `${rate}×`;
}

function seekToTime(sec, { ensureVisible = false, centerView = false, keepPendingStep = false } = {}) {
  const dur = player.duration || meta.duration || 0;
  const clamped = dur > 0 ? Math.min(dur, Math.max(0, sec)) : Math.max(0, sec);
  if (!keepPendingStep) pendingFrameStep = null;
  decodedMediaTime = null;
  if (ensureVisible) {
    userViewLock = false;
    ensureTimeInView(clamped, dur, centerView);
  }
  lastPlayheadSec = clamped;
  try { player.currentTime = clamped; } catch {}
  syncCompareTime(true);
  updateTimelineVisual();
}

function seekToFrame(frameIdx, opts = {}) {
  player.pause();
  const fps = meta.fps || 30;
  // Land at frame midpoint (+0.5 / fps) for +/-50% PTS tolerance on both CFR and VFR videos.
  seekToTime((Math.max(0, frameIdx) + 0.5) / fps, { ensureVisible: true, ...opts });
}

function stepFrame(delta) {
  player.pause();
  const fps = meta.fps || 30;
  const dur = player.duration || meta.duration || 0;
  const prevDecoded = decodedMediaTime;
  const curMedia = currentMediaTime();
  const curPt = player.currentTime || 0;
  // Always advance monotonically even on rapid clicks or VFR gaps where decodedMediaTime lagged behind.
  const baseSec =
    delta > 0 ? Math.max(curMedia, curPt) : delta < 0 ? Math.min(curMedia, curPt) : curMedia;
  const curFrame = Math.floor(baseSec * fps + 1e-4);
  const maxFrame = dur > 0 ? Math.max(0, Math.ceil(dur * fps) - 1) : curFrame + Math.max(0, delta);
  const targetFrame = Math.min(maxFrame, Math.max(0, curFrame + delta));
  const targetTime = dur > 0 ? Math.min(Math.max(0, dur - 1e-3), (targetFrame + 0.5) / fps) : (targetFrame + 0.5) / fps;
  if (Math.abs(delta) === 1 && prevDecoded !== null) {
    pendingFrameStep = {
      seq: ++frameStepSeq,
      dir: delta > 0 ? 1 : -1,
      fromTime: prevDecoded,
      targetTime,
      attempt: 0,
    };
  } else {
    pendingFrameStep = null;
  }
  seekToTime(targetTime, { ensureVisible: true, keepPendingStep: Boolean(pendingFrameStep) });
}

function stepSeconds(deltaSec) {
  player.pause();
  seekToTime((player.currentTime || 0) + deltaSec, { ensureVisible: true });
}

function startRafLoop() {
  if (rafId !== null) return;
  const tick = () => {
    updateTimelineVisual();
    if (!player.paused && !player.ended) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
      syncTransportUI();
    }
  };
  rafId = requestAnimationFrame(tick);
}

// Self-healing media error recovery: auto-promote unsupported codecs to ultrafast H.264 MSE transcode
function attachMediaErrorHandler(el, slot) {
  el.addEventListener('error', () => {
    if (el === player) syncTransportUI();
    const st = videoControllers.get(el);
    if (!st || st.disposed || !st.sid) return;
    const tNow = Number(el.currentTime || 0);
    if (!st.transcode) {
      transcodeSessions.add(st.sid);
      attachVideoMedia(el, st.sid, st.vMeta, { slot, restoreTime: tNow, forceTranscode: true });
      return;
    }
    const dur = Number(el.duration || st.vMeta?.duration || 0);
    const retryKey = `${st.sid}:${slot}:${Math.floor(tNow)}`;
    if (dur > 0 && tNow > 0 && tNow < dur - 0.5 && mediaAutoRetryKey !== retryKey) {
      mediaAutoRetryKey = retryKey;
      attachVideoMedia(el, st.sid, st.vMeta, { slot, restoreTime: tNow, forceTranscode: st.transcode });
    }
  });
}
attachMediaErrorHandler(player, 'main');
attachMediaErrorHandler(comparePlayer, 'compare');

player.addEventListener('loadedmetadata', () => {
  syncTransportUI();
  resizeCanvas();
  renderAll();
});
player.addEventListener('loadeddata', syncTransportUI);
player.addEventListener('playing', syncTransportUI);
player.addEventListener('emptied', syncTransportUI);
function clearShapes() {
  draftBox = null;
  draftBoxFrame = null;
  draftTargetBox = null;
  draftTargetBoxFrame = null;
  draftArrow = null;
  draftArrowFrame = null;
  draftStrokes = [];
  draftStrokesFrame = null;
  activePenStroke = null;
  draftColorSample = null;
}

function clearDraftRefImage() {
  draftRefImage = null;
  draftRefPreviewUrl = '';
  if (refPreviewRow) refPreviewRow.classList.remove('visible');
  if (refPreviewThumb) refPreviewThumb.src = '';
  if (refPreviewName) refPreviewName.textContent = '';
}

function hasAnyDraftShape() {
  return Boolean(draftBox || draftTargetBox || draftArrow || draftStrokes.length);
}

player.addEventListener('play', () => {
  pendingFrameStep = null;
  syncTransportUI();
  if (!(loopRangeEnabled && getActiveLoopSpan())) activeId = null;
  if (!editingId && spanStart === null && hasAnyDraftShape()) {
    clearShapes();
    updateComposerControls();
  }
  if (cmp.sid && comparePlayer.style.display !== 'none') {
    syncCompareTime(true);
    comparePlayer.playbackRate = player.playbackRate || 1;
    comparePlayer.play().catch(() => {});
  }
  startRafLoop();
});
const onPlayerStopped = () => {
  syncTransportUI();
  if (cmp.sid) comparePlayer.pause();
  updateTimelineVisual();
};
player.addEventListener('pause', onPlayerStopped);
player.addEventListener('ended', () => {
  if (loopRangeEnabled) {
    const lsp = getActiveLoopSpan();
    seekToTime(lsp ? lsp[0] : 0);
    player.play().catch(() => {});
    return;
  }
  onPlayerStopped();
});
player.addEventListener('seeked', () => {
  syncCompareTime(true);
  clearStaleDraftOnNavigate();
  updateTimelineVisual();
  if (pendingFrameStep && player.paused) {
    const seqSnap = pendingFrameStep.seq;
    const attemptSnap = pendingFrameStep.attempt;
    setTimeout(() => {
      if (pendingFrameStep && pendingFrameStep.seq === seqSnap && pendingFrameStep.attempt === attemptSnap && player.paused) {
        maybeResolvePendingFrameStep(decodedMediaTime !== null ? decodedMediaTime : pendingFrameStep.fromTime);
      }
    }, 45);
  }
});
player.addEventListener('timeupdate', () => {
  if (player.paused) updateTimelineVisual();
});

document.getElementById('btnPlay').onclick = togglePlayPause;
document.getElementById('btnPrevFrame').onclick = () => stepFrame(-1);
document.getElementById('btnNextFrame').onclick = () => stepFrame(1);
btnSpeedCycle.onclick = () => {
  const order = [1, 1.5, 2, 0.5];
  const cur = player.playbackRate || 1;
  const idx = order.findIndex((r) => Math.abs(r - cur) < 0.05);
  setPlaybackSpeed(order[(idx + 1) % order.length], true);
};

// ── A/B Split Compare ───────────────────────────────────────────────
function updateCompareClip() {
  if (cmp.diffMode) {
    comparePlayer.style.mixBlendMode = 'difference';
    comparePlayer.style.clipPath = 'none';
    compareDivider.style.display = 'none';
  } else {
    comparePlayer.style.mixBlendMode = 'normal';
    const pct = Math.min(98, Math.max(2, cmp.split * 100));
    comparePlayer.style.clipPath = `inset(0 0 0 ${pct}%)`;
    compareDivider.style.left = `${pct}%`;
    compareDivider.style.display = 'flex';
  }
  btnCompareDiff.classList.toggle('active', cmp.diffMode);
}

function updateCompareOffsetUI() {
  const frames = Math.round(cmp.offsetSec * (meta.fps || 30));
  if (Math.abs(cmp.offsetSec) < 1e-4) {
    btnOffsetReset.style.display = 'none';
  } else {
    btnOffsetReset.style.display = 'inline-flex';
    btnOffsetReset.textContent = `${frames > 0 ? '+' : ''}${frames}f`;
  }
}

function stepCompareOffset(deltaSec) {
  cmp.offsetSec = Math.round((cmp.offsetSec + deltaSec) * 1e6) / 1e6;
  updateCompareOffsetUI();
  syncCompareTime(true);
}

function syncCompareTime(force = false) {
  if (!cmp.sid || comparePlayer.style.display === 'none') return;
  const target = Math.max(0, (player.currentTime || 0) + cmp.offsetSec);
  if (Number.isFinite(comparePlayer.duration) && comparePlayer.duration > 0 && target >= comparePlayer.duration) {
    if (!comparePlayer.paused) comparePlayer.pause();
    return;
  }
  const drift = Math.abs((comparePlayer.currentTime || 0) - target);
  const now = performance.now();
  if (force || (drift > 0.22 && now - cmp.lastSeekAt >= 250)) {
    cmp.lastSeekAt = now;
    try { comparePlayer.currentTime = target; } catch {}
  }
  if (!player.paused && comparePlayer.paused) {
    comparePlayer.play().catch(() => {});
  }
}

function activateCompareVideo(sid, name, vMeta = {}) {
  cmp.sid = sid;
  cmp.name = name || 'B';
  cmp.peekHidden = false;
  comparePlayer.style.display = 'block';
  compareHud.classList.add('active');
  btnCompare.classList.add('btn-compare-active');
  compareBtnLabel.textContent = t('comparing');
  compareTagB.textContent = t('compareB', cmp.name);
  comparePlayer.playbackRate = player.playbackRate || 1;
  updateCompareClip();
  comparePlayer.onloadedmetadata = () => {
    syncCompareTime(true);
    if (!player.paused) comparePlayer.play().catch(() => {});
  };
  attachVideoMedia(comparePlayer, sid, vMeta, { slot: 'compare', restoreTime: player.currentTime || 0 });
}

function exitCompareMode() {
  resetCompareState();
  updateCompareOffsetUI();
  resetPlayerStream(comparePlayer);
  comparePlayer.style.mixBlendMode = 'normal';
  comparePlayer.style.display = 'none';
  compareHud.classList.remove('active');
  btnCompare.classList.remove('btn-compare-active');
  compareBtnLabel.textContent = t('compare');
}

btnCompareDiff.onclick = (e) => {
  e.stopPropagation();
  cmp.diffMode = !cmp.diffMode;
  updateCompareClip();
  showToast(cmp.diffMode ? t('compareDiffOn') : t('compareDiffOff'));
};
btnOffsetMinus.onclick = (e) => {
  e.stopPropagation();
  stepCompareOffset(e.shiftKey ? -0.5 : -1 / (meta.fps || 30));
};
btnOffsetPlus.onclick = (e) => {
  e.stopPropagation();
  stepCompareOffset(e.shiftKey ? 0.5 : 1 / (meta.fps || 30));
};
btnOffsetReset.onclick = (e) => {
  e.stopPropagation();
  cmp.offsetSec = 0;
  updateCompareOffsetUI();
  syncCompareTime(true);
};
btnLoopRange.onclick = () => {
  loopRangeEnabled = !loopRangeEnabled;
  btnLoopRange.classList.toggle('btn-compare-active', loopRangeEnabled);
  const lsp = getActiveLoopSpan();
  showToast(loopRangeEnabled ? (lsp ? t('loopRangeOn') : t('loopVideoOn')) : t('loopRangeOff'));
};

function toggleComparePeek() {
  if (!cmp.sid) {
    if (prevSnapshot?.session_id) {
      activateCompareVideo(prevSnapshot.session_id, prevSnapshot.name, prevSnapshot.meta || {});
      showToast(t('compareBToast', prevSnapshot.name));
      return;
    }
    openVideoPicker('compare');
    return;
  }
  cmp.peekHidden = !cmp.peekHidden;
  if (cmp.peekHidden) {
    comparePlayer.pause();
    comparePlayer.style.display = 'none';
    compareHud.classList.remove('active');
    showToast(t('peekAOnly'));
  } else {
    comparePlayer.style.display = 'block';
    compareHud.classList.add('active');
    syncCompareTime(true);
    if (!player.paused) comparePlayer.play().catch(() => {});
    showToast(t('peekRestored'));
  }
}

btnCompare.onclick = () => {
  if (cmp.sid) { exitCompareMode(); return; }
  openVideoPicker('compare');
};
btnExitCompare.onclick = (e) => { e.stopPropagation(); exitCompareMode(); };
compareDivider.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  cmp.dragging = true;
  try { compareDivider.setPointerCapture(e.pointerId); } catch {}
});
window.addEventListener('pointermove', (e) => {
  if (!cmp.dragging) return;
  const rect = videoFrame.getBoundingClientRect();
  if (rect.width > 0) {
    cmp.split = Math.min(0.98, Math.max(0.02, (e.clientX - rect.left) / rect.width));
    updateCompareClip();
  }
});
const endCompareDrag = (e) => {
  if (!cmp.dragging) return;
  cmp.dragging = false;
  try { compareDivider.releasePointerCapture(e.pointerId); } catch {}
};
window.addEventListener('pointerup', endCompareDrag);
window.addEventListener('pointercancel', endCompareDrag);

// ── Canvas Overlay & Waveform Rendering ─────────────────────────────
function fitVideoFrame() {
  const cs = getComputedStyle(viewport);
  const availW = Math.max(64, viewport.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
  const availH = Math.max(64, viewport.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0));
  const ar = player.videoWidth > 0 && player.videoHeight > 0
    ? player.videoWidth / player.videoHeight
    : meta.width > 0 && meta.height > 0 ? meta.width / meta.height : 16 / 9;
  let fitW = Math.min(availW, availH * ar);
  let fitH = fitW / ar;
  if (fitH > availH) { fitH = availH; fitW = fitH * ar; }
  videoFrame.style.width = `${Math.round(fitW)}px`;
  videoFrame.style.height = `${Math.round(fitH)}px`;
}

let lastWfDrawKey = '';
let lastOverlayKey = '';
let zbThumbKey = '';
let zbMarksKey = '';
let rangeLabelKey = '';
const lastText = { now: '', total: '', frame: '', composer: '' };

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
  lastDpr = dpr;
  const nw = Math.round(rect.width * dpr);
  const nh = Math.round(rect.height * dpr);
  if (overlay.width !== nw || overlay.height !== nh) {
    overlay.width = nw; overlay.height = nh;
  }
  drawOverlay(true);
  drawWaveform(true);
}


function getTimelineWindow(dur) {
  const safeDur = dur > 0 ? dur : 1;
  const maxZ = computeMaxZoom(safeDur, meta.fps || 30);
  timelineZoom = Math.max(1, Math.min(maxZ, timelineZoom || 1));
  const span = timelineZoom <= 1.005 ? safeDur : safeDur / timelineZoom;
  const maxStart = Math.max(0, safeDur - span);
  timelineViewStart = timelineZoom <= 1.005 ? 0 : Math.max(0, Math.min(maxStart, timelineViewStart));
  return { start: timelineViewStart, end: timelineViewStart + span, span };
}

function syncZoomUI() {
  btnZoomCycle.textContent = formatZoomLabel(timelineZoom);
  btnZoomCycle.classList.toggle('active', timelineZoom > 1.02);
}

function updateRangeLabels(win) {
  const zoomed = timelineZoom > 1.02;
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
  if (waveformDetailAbort) { waveformDetailAbort.abort(); waveformDetailAbort = null; }
  waveformDetail = null;
  waveformDetailSid = null;
  waveformDetailLoading = false;
  lastWfDrawKey = '';
}

async function maybeFetchWaveformDetail() {
  if (!sessionId || timelineZoom <= 2 || meta.has_audio === false) return;
  if (waveformDetailSid === sessionId && (waveformDetail !== null || waveformDetailLoading)) return;
  if (waveformDetailAbort) waveformDetailAbort.abort();
  const targetSid = sessionId;
  const ctrl = new AbortController();
  waveformDetailAbort = ctrl;
  waveformDetailSid = targetSid;
  waveformDetailLoading = true;
  try {
    const res = await apiFetch(`/api/session-waveform-detail?sid=${encodeURIComponent(targetSid)}`, {
      signal: ctrl.signal,
      timeoutMs: 45000,
    });
    if (!res.ok || targetSid !== sessionId) return;
    const data = await res.json();
    if (targetSid !== sessionId || data.aborted) return;
    if (data.has_audio && data.b64 && data.rate > 0) {
      const binStr = atob(data.b64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      waveformDetail = { rate: Number(data.rate), data: bytes };
    } else {
      waveformDetail = { rate: 0, data: new Uint8Array(0) };
    }
    lastWfDrawKey = '';
    drawWaveform(true);
  } catch {
    if (waveformDetailSid === targetSid && waveformDetail === null) waveformDetailSid = null;
  } finally {
    if (waveformDetailAbort === ctrl) waveformDetailAbort = null;
    if (waveformDetailSid === targetSid) waveformDetailLoading = false;
  }
}

function commitTimelineView({ lockUser = false, announce = false } = {}) {
  userViewLock = timelineZoom > 1.005 ? Boolean(lockUser) : false;
  syncZoomUI();
  updateRangeLabels(getTimelineWindow(player.duration || meta.duration || 1));
  renderPins();
  updateComposerControls();
  lastWfDrawKey = '';
  zbThumbKey = '';
  maybeFetchWaveformDetail();
  updateTimelineVisual();
  if (announce) showToast(t('zoomToast', timelineZoom));
}

function setTimelineZoom(nextZoom, anchorTime = null, anchorRatio = 0.5, announce = false, lockUser = false) {
  const dur = player.duration || meta.duration || 1;
  const anchor = anchorTime !== null ? anchorTime : (player.currentTime || 0);
  const w = windowFromZoomAnchor(nextZoom, anchor, anchorRatio, dur, meta.fps || 30);
  timelineZoom = w.zoom;
  timelineViewStart = w.start;
  commitTimelineView({ lockUser, announce });
}

function setTimelineWindow(start, end, fixedEdge = null, lockUser = true) {
  const dur = player.duration || meta.duration || 1;
  const w = clampZoomWindow(start, end, dur, meta.fps || 30, fixedEdge);
  timelineZoom = w.zoom;
  timelineViewStart = w.start;
  commitTimelineView({ lockUser, announce: false });
}

function resetTimelineView() {
  timelineZoom = 1;
  timelineViewStart = 0;
  userViewLock = false;
  lastPlayheadSec = 0;
  zbThumbKey = '';
  zbMarksKey = '';
  rangeLabelKey = '';
  clearWaveformDetail();
  timeline.classList.remove('zoomed');
  syncZoomUI();
}

function zoomByFactorAroundPlayhead(factor) {
  const dur = player.duration || meta.duration || 1;
  const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
  const win = getTimelineWindow(dur);
  const inView = tNow >= win.start && tNow <= win.end && win.span > 0;
  const ratio = inView ? (tNow - win.start) / win.span : 0.5;
  setTimelineZoom(timelineZoom * factor, tNow, ratio, true, true);
}

function ensureTimeInView(tSec, dur, center = false) {
  if (timelineZoom <= 1.005 || !(dur > 0)) return false;
  const win = getTimelineWindow(dur);
  if (tSec >= win.start && tSec <= win.end) return false;
  const margin = center ? 0.5 : 0.15;
  timelineViewStart = Math.max(0, Math.min(dur - win.span, tSec - win.span * margin));
  zbThumbKey = '';
  updateRangeLabels(getTimelineWindow(dur));
  renderPins();
  updateComposerControls();
  lastWfDrawKey = '';
  return true;
}

// ── Undo / Redo History Stack (Canvas & Annotations) ────────────────
function captureUndoState() {
  return {
    annotations: structuredClone(annotations),
    draftBox: draftBox ? { ...draftBox } : null,
    draftBoxFrame,
    draftTargetBox: draftTargetBox ? { ...draftTargetBox } : null,
    draftTargetBoxFrame,
    draftArrow: draftArrow ? { ...draftArrow } : null,
    draftArrowFrame,
    draftStrokes: structuredClone(draftStrokes),
    draftStrokesFrame,
    draftColorSample: draftColorSample ? { ...draftColorSample } : null,
    draftRefImage,
    draftRefPreviewUrl,
    spanStart,
    spanEnd,
  };
}

function pushUndo(customSnap = null) {
  undoStack.push(customSnap || captureUndoState());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
}

function clearUndoHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  dragUndoSnap = null;
}

function applyHistoryState(snap, labelKey) {
  const prevAnnJson = JSON.stringify(annotations);
  annotations = structuredClone(snap.annotations);
  draftBox = snap.draftBox ? { ...snap.draftBox } : null;
  draftBoxFrame = snap.draftBoxFrame;
  draftTargetBox = snap.draftTargetBox ? { ...snap.draftTargetBox } : null;
  draftTargetBoxFrame = snap.draftTargetBoxFrame ?? null;
  draftArrow = snap.draftArrow ? { ...snap.draftArrow } : null;
  draftArrowFrame = snap.draftArrowFrame;
  draftStrokes = Array.isArray(snap.draftStrokes) ? structuredClone(snap.draftStrokes) : [];
  draftStrokesFrame = snap.draftStrokesFrame ?? null;
  draftColorSample = snap.draftColorSample ? { ...snap.draftColorSample } : null;
  draftRefImage = snap.draftRefImage || null;
  draftRefPreviewUrl = snap.draftRefPreviewUrl || '';
  renderRefPreview();
  spanStart = snap.spanStart;
  spanEnd = snap.spanEnd;
  if (activeId && !annotations.some((a) => a.id === activeId)) activeId = null;
  if (editingId && !annotations.some((a) => a.id === editingId)) {
    editingId = null;
    reopenOnSubmit = false;
    submitLabel.textContent = t('addComment');
    btnCancelEdit.style.display = 'none';
  }
  renderAll();
  if (JSON.stringify(annotations) !== prevAnnJson) persistAnnotations();
  showToast(t(labelKey));
}

function performUndo() {
  if (!undoStack.length) return false;
  redoStack.push(captureUndoState());
  if (redoStack.length > MAX_UNDO) redoStack.shift();
  applyHistoryState(undoStack.pop(), 'undone');
  return true;
}

function performRedo() {
  if (!redoStack.length) return false;
  undoStack.push(captureUndoState());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  applyHistoryState(redoStack.pop(), 'redone');
  return true;
}

// ── Direct Timecode / Frame Jump ────────────────────────────────────
let jumpMode = null;


function openJumpInput(mode) {
  if (!sessionId) return;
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
    const dur = player.duration || meta.duration || 0;
    const fps = meta.fps || 30;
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
  if (timelineZoom > 1.02) setTimelineZoom(1, null, 0.5, true, false);
  else setTimelineZoom(4, player.currentTime || 0, 0.5, true, true);
};

function drawWaveform(force = false) {
  if (layoutCache.wfW <= 0 || layoutCache.wfH <= 0) refreshLayoutCache();
  if (layoutCache.wfW <= 0 || layoutCache.wfH <= 0) return;
  const dpr = lastDpr || window.devicePixelRatio || 1;
  const cw = Math.round(layoutCache.wfW * dpr);
  const ch = Math.round(layoutCache.wfH * dpr);
  const resized = waveformCanvas.width !== cw || waveformCanvas.height !== ch;
  if (resized) {
    waveformCanvas.width = cw;
    waveformCanvas.height = ch;
  }
  const hasDetail = Boolean(waveformDetail && waveformDetail.data && waveformDetail.data.length > 0 && waveformDetail.rate > 0);
  if (!waveformPeaks.length && !hasDetail) {
    if (force || resized || lastWfDrawKey !== 'empty') {
      lastWfDrawKey = 'empty';
      wfCtx.clearRect(0, 0, cw, ch);
    }
    return;
  }
  const dur = player.duration || meta.duration || 1;
  const win = getTimelineWindow(dur);
  const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
  const visRatio = win.span > 0 ? Math.min(1, Math.max(0, (tNow - win.start) / win.span)) : 0;
  const splitPx = Math.round(visRatio * cw);
  const srcTag = hasDetail ? `d${waveformDetail.data.length}` : `b${waveformPeaks.length}`;
  const drawKey = `${cw}x${ch}|${srcTag}|${splitPx}@${timelineZoom.toFixed(3)}:${Math.round(win.start * 1000)}`;
  if (!force && !resized && drawKey === lastWfDrawKey) return;
  lastWfDrawKey = drawKey;

  wfCtx.clearRect(0, 0, cw, ch);
  const sampled = sampleWaveformWindow(waveformPeaks, waveformDetail, win.start, win.span, dur, cw, dpr);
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
    const isClip = waveformCeilingRatio > 0 && rawAmp * waveformCeilingRatio >= 0.89;
    const nextColor = isClip ? clipColor : (x + barW * 0.5 <= splitPx ? playedColor : baseColor);
    if (nextColor !== curColor) {
      curColor = nextColor;
      wfCtx.fillStyle = curColor;
    }
    wfCtx.fillRect(x, y, barW, bh);
  }
}

function drawOverlay(force = false) {
  if ((window.devicePixelRatio || 1) !== lastDpr) { resizeCanvas(); return; }
  const fIdx = currentFrameIndex();
  const pLen = parentReview?.items?.length || 0;
  const hoverKey = hoverOverlayPt && (drawTool === 'box' || drawTool === 'move')
    ? `${Math.round(hoverOverlayPt.x * 200)},${Math.round(hoverOverlayPt.y * 200)}`
    : '';
  const key = `${fIdx}|${overlay.width}x${overlay.height}|${activeId || ''}|${activeParentAnnId || ''}:${pLen}|${editingId || ''}|${spanStart ?? ''}|${draftBox ? 1 : 0}|${draftTargetBox ? 1 : 0}|${draftArrow ? 1 : 0}|${draftStrokes.length}|${annotations.length}|${gridMode}|${drawTool}|${hoverKey}`;
  if (!force && !boxDragging && key === lastOverlayKey) return;
  lastOverlayKey = key;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const activeGuideBox = draftTargetBox || draftBox || null;
  drawAlignmentGrid(gridMode, activeGuideBox, hoverOverlayPt);
  for (const a of annotations) {
    const hasVisual = Boolean(a.box || a.target_box || a.arrow || (Array.isArray(a.strokes) && a.strokes.length));
    if (a.id === editingId || !hasVisual || !isFrameInAnn(a, fIdx)) continue;
    const sel = a.id === activeId;
    const stroke = sel ? '#f43f5e' : a.status === 'resolved' ? '#22c55e' : a.status === 'needs_review' ? '#38bdf8' : '#f59e0b';
    const fill = sel ? 'rgba(244,63,94,0.14)' : a.status === 'resolved' ? 'rgba(34,197,94,0.10)' : a.status === 'needs_review' ? 'rgba(56,189,248,0.12)' : 'rgba(245,158,11,0.12)';
    if (a.box) drawBox(a.box, stroke, fill, fmtTime(a.time));
    if (a.target_box) drawTargetMove(a.box, a.target_box, '#22c55e', 'rgba(34,197,94,0.12)');
    if (a.arrow) drawArrow(a.arrow, stroke, a.box ? '' : fmtTime(a.time));
    if (Array.isArray(a.strokes) && a.strokes.length) drawStrokes(a.strokes, stroke);
  }
  if (activeParentAnnId && parentReview?.items) {
    const pa = parentReview.items.find((x) => x.id === activeParentAnnId);
    if (pa && (pa.box || pa.target_box || pa.arrow || pa.strokes?.length) && isFrameInAnn(pa, fIdx)) {
      const dpr = window.devicePixelRatio || 1;
      ctx.save();
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      if (pa.box) drawBox(pa.box, '#38bdf8', 'rgba(56,189,248,0.10)', fmtTime(pa.time));
      if (pa.target_box) drawTargetMove(pa.box, pa.target_box, '#22c55e', 'rgba(34,197,94,0.08)');
      if (pa.arrow) drawArrow(pa.arrow, '#38bdf8', pa.box ? '' : fmtTime(pa.time));
      if (pa.strokes?.length) drawStrokes(pa.strokes, '#38bdf8');
      ctx.restore();
    }
  }
  if (draftBox && (editingId !== null || draftBoxFrame === null || fIdx === draftBoxFrame || spanStart !== null)) {
    const vw = meta.width || 1920, vh = meta.height || 1080;
    const dimTag = draftBox.w > 0.005 && draftBox.h > 0.005
      ? `${t('draftTag')} · ${Math.round(draftBox.w * vw)}×${Math.round(draftBox.h * vh)}px`
      : t('draftTag');
    drawBox(draftBox, '#3b82f6', 'rgba(59,130,246,0.14)', dimTag);
    const dpr = window.devicePixelRatio || 1, hs = 6 * dpr;
    ctx.save();
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#3b82f6'; ctx.lineWidth = 1.6 * dpr;
    for (const [hx, hy] of [
      [draftBox.x, draftBox.y],
      [draftBox.x + draftBox.w, draftBox.y],
      [draftBox.x, draftBox.y + draftBox.h],
      [draftBox.x + draftBox.w, draftBox.y + draftBox.h],
    ]) {
      ctx.fillRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
      ctx.strokeRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
    }
    ctx.restore();
  }
  if (draftTargetBox && (editingId !== null || draftTargetBoxFrame === null || fIdx === draftTargetBoxFrame || spanStart !== null)) {
    drawTargetMove(draftBox, draftTargetBox, '#22c55e', 'rgba(34,197,94,0.14)');
    const dpr = window.devicePixelRatio || 1, hs = 6 * dpr;
    ctx.save();
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#22c55e'; ctx.lineWidth = 1.6 * dpr;
    for (const [hx, hy] of [
      [draftTargetBox.x, draftTargetBox.y],
      [draftTargetBox.x + draftTargetBox.w, draftTargetBox.y],
      [draftTargetBox.x, draftTargetBox.y + draftTargetBox.h],
      [draftTargetBox.x + draftTargetBox.w, draftTargetBox.y + draftTargetBox.h],
    ]) {
      ctx.fillRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
      ctx.strokeRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
    }
    ctx.restore();
  }
  if (draftArrow && (editingId !== null || draftArrowFrame === null || fIdx === draftArrowFrame || spanStart !== null)) {
    drawArrow(draftArrow, '#3b82f6', draftBox ? '' : t('draftTag'));
    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#3b82f6'; ctx.lineWidth = 1.6 * dpr;
    for (const [hx, hy] of [[draftArrow.x1, draftArrow.y1], [draftArrow.x2, draftArrow.y2]]) {
      ctx.beginPath(); ctx.arc(hx * overlay.width, hy * overlay.height, 3.6 * dpr, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }
  if (draftStrokes.length && (editingId !== null || draftStrokesFrame === null || fIdx === draftStrokesFrame || spanStart !== null)) {
    drawStrokes(draftStrokes, '#f97316');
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

  const dpr = lastDpr || window.devicePixelRatio || 1;
  const cw = Math.max(1, Math.round(wCss * dpr));
  const ch = Math.max(1, Math.round(12 * dpr));
  const phPx = Math.round(Math.min(1, Math.max(0, tNow / safeDur)) * cw);
  const annSig = `${annVersion}:${activeId || ''}`;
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
  for (const a of annotations) {
    const ax = Math.min(cw - dotR, Math.max(dotR, ((a.time || 0) / safeDur) * cw));
    zbCtx.fillStyle =
      a.id === activeId ? '#f43f5e'
      : a.status === 'resolved' ? 'rgba(34,197,94,0.85)'
      : a.status === 'needs_review' ? '#38bdf8' : '#f59e0b';
    zbCtx.beginPath();
    zbCtx.arc(ax, midY, a.id === activeId ? dotR * 1.2 : dotR, 0, Math.PI * 2);
    zbCtx.fill();
  }
  zbCtx.fillStyle = '#ffffff';
  zbCtx.fillRect(Math.min(cw - Math.ceil(1.5 * dpr), Math.max(0, phPx)), 1, Math.max(1.5 * dpr, 1.5), ch - 2);
}

function getActiveLoopSpan() {
  if (spanStart !== null && spanEnd !== null && spanEnd > spanStart + 0.05) return [spanStart, spanEnd];
  if (activeId) {
    const a = annotations.find((x) => x.id === activeId);
    if (a && a.end_time && a.end_time > a.time + 0.05) return [a.time, a.end_time];
  }
  return null;
}

function updateTimelineVisual() {
  const dur = player.duration || meta.duration || 1;
  const tNow = Math.min(dur, Math.max(0, player.currentTime || 0));
  if (loopRangeEnabled && !player.paused && !player.ended) {
    const lsp = getActiveLoopSpan();
    const lead = Math.max(0.015, 0.03 * (player.playbackRate || 1));
    if (lsp && tNow >= lsp[1] - lead) {
      seekToTime(lsp[0]);
      return;
    }
  }
  // Auto page-turn ONLY during active playback (never yank manual zoombar exploration while paused)
  if (timelineZoom > 1.005 && !player.paused && !player.ended && dur > 0) {
    const winBefore = getTimelineWindow(dur);
    const crossedRight = lastPlayheadSec <= winBefore.end + 0.05 && tNow > winBefore.end;
    if (crossedRight || (!userViewLock && (tNow < winBefore.start || tNow > winBefore.end))) {
      userViewLock = false;
      timelineViewStart = Math.max(0, Math.min(dur - winBefore.span, tNow));
      zbThumbKey = '';
      updateRangeLabels(getTimelineWindow(dur));
      renderPins();
      updateComposerControls();
      lastWfDrawKey = '';
    }
  }
  lastPlayheadSec = tNow;
  const win = getTimelineWindow(dur);
  const ratio = win.span > 0 ? Math.min(1, Math.max(0, (tNow - win.start) / win.span)) : 0;
  trackFill.style.transform = `scaleX(${ratio})`;
  playhead.style.transform = `translateX(${ratio * (layoutCache.tlW || 1)}px)`;

  const fIdx = currentFrameIndex();
  const tc = fmtTime(tNow);
  if (tc !== lastText.now) { lastText.now = tc; timeNow.textContent = tc; }
  const totalTxt = `/ ${fmtTime(dur)}`;
  if (totalTxt !== lastText.total) { lastText.total = totalTxt; timeTotal.textContent = totalTxt; }
  const frameTxt = t('frameLabel', fIdx);
  if (frameTxt !== lastText.frame) { lastText.frame = frameTxt; frameNow.textContent = frameTxt; }

  if (!editingId) {
    const compTxt =
      spanStart !== null && spanEnd !== null ? `${fmtTime(spanStart)} → ${fmtTime(spanEnd)}`
      : spanStart !== null ? `${fmtTime(spanStart)} → ${tc}` : tc;
    if (compTxt !== lastText.composer) { lastText.composer = compTxt; composerTc.textContent = compTxt; }
  }
  syncCompareTime(false);
  drawWaveform(false);
  updateZoombar(tNow, dur);
  drawOverlay(false);
}


function hitTestDraftShape(pt, fIdx) {
  if (drawTool === 'pen' || drawTool === 'eyedropper') return null;
  const targetVis = draftTargetBox && (editingId !== null || draftTargetBoxFrame === null || fIdx === draftTargetBoxFrame || spanStart !== null);
  if (targetVis) {
    const thit = hitTestBoxHandles(draftTargetBox, pt, 'target');
    if (thit) return thit;
  }
  const arrowVis = draftArrow && (editingId !== null || draftArrowFrame === null || fIdx === draftArrowFrame || spanStart !== null);
  if (arrowVis) {
    if (Math.hypot(pt.x - draftArrow.x1, pt.y - draftArrow.y1) < 0.028) return { kind: 'arrow-p1', orig: { ...draftArrow } };
    if (Math.hypot(pt.x - draftArrow.x2, pt.y - draftArrow.y2) < 0.028) return { kind: 'arrow-p2', orig: { ...draftArrow } };
  }
  const boxVis = draftBox && (editingId !== null || draftBoxFrame === null || fIdx === draftBoxFrame || spanStart !== null);
  if (boxVis) {
    const bhit = hitTestBoxHandles(draftBox, pt, 'box');
    if (bhit) return bhit;
  }
  return null;
}

function hitTestSavedAnnotation(pt, fIdx) {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const a = annotations[i];
    if (a.id === editingId || !isFrameInAnn(a, fIdx)) continue;
    if (a.box && pt.x >= a.box.x && pt.x <= a.box.x + a.box.w && pt.y >= a.box.y && pt.y <= a.box.y + a.box.h) {
      return a;
    }
    if (a.arrow) {
      const vx = a.arrow.x2 - a.arrow.x1, vy = a.arrow.y2 - a.arrow.y1;
      const l2 = vx * vx + vy * vy || 1e-6;
      const u = Math.min(1, Math.max(0, ((pt.x - a.arrow.x1) * vx + (pt.y - a.arrow.y1) * vy) / l2));
      if (Math.hypot(pt.x - (a.arrow.x1 + u * vx), pt.y - (a.arrow.y1 + u * vy)) < 0.025) return a;
    }
  }
  return null;
}

overlay.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || sidecarCorruptMsg) return;
  player.pause();
  const pt = relCoords(e);
  if (drawTool === 'eyedropper') {
    const hex = sampleVideoPixelHex(pt);
    if (!hex) {
      showToast(t('eyedropFailed'));
      return;
    }
    pushUndo();
    draftColorSample = { hex, x: Number(pt.x.toFixed(4)), y: Number(pt.y.toFixed(4)) };
    const curVal = commentInput.value;
    commentInput.value = curVal && !/\s$/.test(curVal) ? `${curVal} ${hex} ` : `${curVal}${hex} `;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(hex).catch(() => {});
    updateComposerControls();
    commentInput.focus();
    showToast(t('eyedropPicked', hex));
    return;
  }
  dragUndoSnap = captureUndoState();
  boxDragging = true;
  dragPointerId = e.pointerId;
  dragOrigin = pt;
  const fIdx = currentFrameIndex();
  dragEditMode = hitTestDraftShape(dragOrigin, fIdx);
  if (!dragEditMode) {
    if (drawTool === 'arrow') {
      draftArrow = { x1: dragOrigin.x, y1: dragOrigin.y, x2: dragOrigin.x, y2: dragOrigin.y };
      draftArrowFrame = fIdx;
    } else if (drawTool === 'pen') {
      activePenStroke = { color: '#f97316', width: 3, points: [{ x: dragOrigin.x, y: dragOrigin.y }] };
      draftStrokes.push(activePenStroke);
      draftStrokesFrame = fIdx;
    } else if (drawTool === 'move') {
      if (!draftBox) {
        draftBox = { x: dragOrigin.x, y: dragOrigin.y, w: 0, h: 0 };
        draftBoxFrame = fIdx;
      } else {
        draftTargetBox = { x: dragOrigin.x, y: dragOrigin.y, w: 0, h: 0 };
        draftTargetBoxFrame = fIdx;
      }
    } else {
      draftBox = { x: dragOrigin.x, y: dragOrigin.y, w: 0, h: 0 };
      draftBoxFrame = fIdx;
    }
  }
  overlay.setPointerCapture(e.pointerId);
  drawOverlay(true);
});
overlay.addEventListener('pointermove', (e) => {
  const cur = relCoords(e, Boolean(e.shiftKey));
  hoverOverlayPt = cur;
  if (!boxDragging) {
    const hit = hitTestDraftShape(cur, currentFrameIndex());
    overlay.style.cursor = drawTool === 'eyedropper' ? 'copy' : !hit ? 'crosshair' : hit.kind.endsWith('-move') ? 'move' : 'grab';
    if (gridMode === 'auto' && (drawTool === 'box' || drawTool === 'move')) drawOverlay(false);
    return;
  }
  if (dragEditMode) {
    if (dragEditMode.kind === 'arrow-p1') {
      draftArrow = { ...dragEditMode.orig, x1: cur.x, y1: cur.y };
    } else if (dragEditMode.kind === 'arrow-p2') {
      draftArrow = { ...dragEditMode.orig, x2: cur.x, y2: cur.y };
    } else if (dragEditMode.kind === 'box-corner') {
      draftBox = {
        x: Math.min(dragEditMode.ax, cur.x),
        y: Math.min(dragEditMode.ay, cur.y),
        w: Math.max(0.012, Math.abs(cur.x - dragEditMode.ax)),
        h: Math.max(0.012, Math.abs(cur.y - dragEditMode.ay)),
      };
    } else if (dragEditMode.kind === 'box-move') {
      draftBox = {
        x: Math.min(1 - dragEditMode.w, Math.max(0, cur.x - dragEditMode.dx)),
        y: Math.min(1 - dragEditMode.h, Math.max(0, cur.y - dragEditMode.dy)),
        w: dragEditMode.w,
        h: dragEditMode.h,
      };
    } else if (dragEditMode.kind === 'target-corner') {
      draftTargetBox = {
        x: Math.min(dragEditMode.ax, cur.x),
        y: Math.min(dragEditMode.ay, cur.y),
        w: Math.max(0.012, Math.abs(cur.x - dragEditMode.ax)),
        h: Math.max(0.012, Math.abs(cur.y - dragEditMode.ay)),
      };
    } else if (dragEditMode.kind === 'target-move') {
      draftTargetBox = {
        x: Math.min(1 - dragEditMode.w, Math.max(0, cur.x - dragEditMode.dx)),
        y: Math.min(1 - dragEditMode.h, Math.max(0, cur.y - dragEditMode.dy)),
        w: dragEditMode.w,
        h: dragEditMode.h,
      };
    }
    drawOverlay(true);
    return;
  }
  if (drawTool === 'arrow') {
    draftArrow = { x1: dragOrigin.x, y1: dragOrigin.y, x2: cur.x, y2: cur.y };
  } else if (drawTool === 'pen' && activePenStroke) {
    const pts = activePenStroke.points;
    const prev = pts[pts.length - 1];
    if (pts.length < 160 && Math.hypot(cur.x - prev.x, cur.y - prev.y) >= 0.004) {
      pts.push({ x: cur.x, y: cur.y });
    }
  } else if (drawTool === 'move' && draftTargetBox && draftTargetBoxFrame !== null) {
    draftTargetBox = {
      x: Math.min(dragOrigin.x, cur.x), y: Math.min(dragOrigin.y, cur.y),
      w: Math.abs(cur.x - dragOrigin.x), h: Math.abs(cur.y - dragOrigin.y),
    };
  } else {
    draftBox = {
      x: Math.min(dragOrigin.x, cur.x), y: Math.min(dragOrigin.y, cur.y),
      w: Math.abs(cur.x - dragOrigin.x), h: Math.abs(cur.y - dragOrigin.y),
    };
  }
  drawOverlay(true);
});
overlay.addEventListener('pointerleave', () => {
  if (!boxDragging && hoverOverlayPt) {
    hoverOverlayPt = null;
    drawOverlay(true);
  }
});
overlay.addEventListener('pointerup', (e) => {
  if (!boxDragging) return;
  boxDragging = false;
  dragPointerId = null;
  const preSnap = dragUndoSnap;
  const wasEdit = dragEditMode;
  dragUndoSnap = null;
  dragEditMode = null;
  try { overlay.releasePointerCapture(e.pointerId); } catch {}
  if (wasEdit) {
    const endPt = relCoords(e);
    if (Math.hypot(endPt.x - dragOrigin.x, endPt.y - dragOrigin.y) > 0.003 && preSnap) pushUndo(preSnap);
    updateComposerControls();
    drawOverlay(true);
    return;
  }
  let drewShape = false;
  if (drawTool === 'arrow') {
    if (!draftArrow || Math.hypot(draftArrow.x2 - draftArrow.x1, draftArrow.y2 - draftArrow.y1) < 0.015) {
      draftArrow = preSnap ? preSnap.draftArrow : null;
      draftArrowFrame = preSnap ? preSnap.draftArrowFrame : null;
      const hitAnn = hitTestSavedAnnotation(dragOrigin, currentFrameIndex());
      if (hitAnn) { activeId = hitAnn.id; renderAll(); }
      else togglePlayPause();
    } else { drewShape = true; commentInput.focus(); }
  } else if (drawTool === 'pen') {
    const stroke = activePenStroke;
    activePenStroke = null;
    if (!stroke || stroke.points.length < 2) {
      draftStrokes = preSnap ? structuredClone(preSnap.draftStrokes) : [];
      draftStrokesFrame = preSnap ? preSnap.draftStrokesFrame : null;
      const hitAnn = hitTestSavedAnnotation(dragOrigin, currentFrameIndex());
      if (hitAnn) { activeId = hitAnn.id; renderAll(); }
      else togglePlayPause();
    } else {
      if (draftStrokes.length > 24) draftStrokes = draftStrokes.slice(-24);
      drewShape = true;
      commentInput.focus();
    }
  } else if (drawTool === 'move') {
    const wasSettingTarget = Boolean(preSnap && preSnap.draftBox);
    if (wasSettingTarget) {
      if (!draftTargetBox || draftTargetBox.w < 0.012 || draftTargetBox.h < 0.012) {
        // Click with Move tool when source box exists: place a same-size target box centered at click!
        if (draftBox && Math.hypot(relCoords(e).x - dragOrigin.x, relCoords(e).y - dragOrigin.y) < 0.012) {
          const endPt = relCoords(e);
          draftTargetBox = {
            x: Math.min(1 - draftBox.w, Math.max(0, endPt.x - draftBox.w / 2)),
            y: Math.min(1 - draftBox.h, Math.max(0, endPt.y - draftBox.h / 2)),
            w: draftBox.w,
            h: draftBox.h,
          };
          draftTargetBoxFrame = currentFrameIndex();
          drewShape = true;
          commentInput.focus();
        } else {
          draftTargetBox = preSnap ? preSnap.draftTargetBox : null;
          draftTargetBoxFrame = preSnap ? preSnap.draftTargetBoxFrame : null;
        }
      } else {
        drewShape = true;
        commentInput.focus();
      }
    } else if (!draftBox || draftBox.w < 0.012 || draftBox.h < 0.012) {
      draftBox = preSnap ? preSnap.draftBox : null;
      draftBoxFrame = preSnap ? preSnap.draftBoxFrame : null;
      togglePlayPause();
    } else {
      drewShape = true;
      showToast(t('moveNeedSource'), 2800);
    }
  } else {
    if (!draftBox || draftBox.w < 0.012 || draftBox.h < 0.012) {
      draftBox = preSnap ? preSnap.draftBox : null;
      draftBoxFrame = preSnap ? preSnap.draftBoxFrame : null;
      const hitAnn = hitTestSavedAnnotation(dragOrigin, currentFrameIndex());
      if (hitAnn) { activeId = hitAnn.id; renderAll(); }
      else togglePlayPause();
    } else { drewShape = true; commentInput.focus(); }
  }
  if (drewShape && preSnap) pushUndo(preSnap);
  updateComposerControls();
  drawOverlay(true);
});

// ── Timeline Scrubbing, Premiere Zoombar & Smooth Wheel/Pinch Zoom ──
let scrubbing = false;
function scrubAt(e) {
  const r = timeline.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
  const dur = player.duration || meta.duration || 0;
  const win = getTimelineWindow(dur);
  userViewLock = false;
  seekToTime(win.start + ratio * win.span);
}
timeline.addEventListener('pointerdown', (e) => {
  if (e.target.classList.contains('pin')) return;
  player.pause();
  scrubbing = true;
  timeline.setPointerCapture(e.pointerId);
  scrubAt(e);
});
timeline.addEventListener('pointermove', (e) => { if (scrubbing) scrubAt(e); });
timeline.addEventListener('pointerup', (e) => {
  if (!scrubbing) return;
  scrubbing = false;
  try { timeline.releasePointerCapture(e.pointerId); } catch {}
});

// Premiere-style Zoombar pointer interaction (drag handles to zoom, middle to pan, outside to jump, dblclick to 1x)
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
    const dt = travelPx >= 1 && maxStart > 0
      ? (dx / travelPx) * maxStart
      : (dx / (zbDrag.trackW || 1)) * zbDrag.dur;
    setTimelineWindow(zbDrag.initStart + dt, zbDrag.initEnd + dt, null, true);
  }
}

zoombar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const dur = player.duration || meta.duration || 0;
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
    // Clicked outside thumb -> center viewport on clicked time and continue dragging smoothly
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
  userViewLock = true;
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
zoombar.addEventListener('dblclick', (e) => {
  e.preventDefault();
  setTimelineZoom(1, null, 0.5, true, false);
});
zoombar.addEventListener('keydown', (e) => {
  const dur = player.duration || meta.duration || 0;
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
  const dur = player.duration || meta.duration || 0;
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
    const w = windowFromZoomAnchor(timelineZoom * Math.exp(logZ), anchorTime, ratio, dur, meta.fps || 30);
    timelineZoom = w.zoom;
    timelineViewStart = w.start;
    win = getTimelineWindow(dur);
  }
  if (Math.abs(panPx) > 0.1 && timelineZoom > 1.005) {
    const dt = (panPx / width) * win.span;
    timelineViewStart = Math.max(0, Math.min(dur - win.span, timelineViewStart + dt));
  }
  commitTimelineView({ lockUser: true, announce: false });
}

transportPanel.addEventListener('wheel', (e) => {
  const dur = player.duration || meta.duration || 0;
  if (!(dur > 0)) return;
  e.preventDefault();
  const dxPx = normalizeWheelPixels(e.deltaX, e.deltaMode);
  const dyPx = normalizeWheelPixels(e.deltaY, e.deltaMode);
  wheelClientX = e.clientX;

  if (e.ctrlKey) {
    // Trackpad two-finger pinch gesture (macOS / Windows Precision Touchpad)
    wheelAccumLogZ += -dyPx * 0.012;
  } else if (e.shiftKey || (Math.abs(dxPx) > Math.abs(dyPx) && Math.abs(dxPx) > 0.5)) {
    // macOS Shift+wheel moves delta into deltaX (deltaY=0); Windows keeps deltaY
    const panDelta = Math.abs(dxPx) >= Math.abs(dyPx) ? dxPx : dyPx;
    wheelAccumPanPx += panDelta;
  } else if (Math.abs(dyPx) > 0.05) {
    // Smooth exponential zoom (~1.27x per 100px mouse notch, silky continuous on Mac trackpad)
    wheelAccumLogZ += -dyPx * 0.0024;
  } else {
    return;
  }
  if (wheelRafId === null) wheelRafId = requestAnimationFrame(flushTransportWheel);
}, { passive: false });

// ── Annotations Persistence & Rendering ─────────────────────────────
function clearStaleDraftOnNavigate() {
  if (editingId !== null || spanStart !== null) return;
  const f = currentFrameIndex();
  let changed = false;
  if (draftBox && draftBoxFrame !== null && draftBoxFrame !== f) { draftBox = null; draftBoxFrame = null; changed = true; }
  if (draftTargetBox && draftTargetBoxFrame !== null && draftTargetBoxFrame !== f) { draftTargetBox = null; draftTargetBoxFrame = null; changed = true; }
  if (draftArrow && draftArrowFrame !== null && draftArrowFrame !== f) { draftArrow = null; draftArrowFrame = null; changed = true; }
  if (draftStrokes.length && draftStrokesFrame !== null && draftStrokesFrame !== f) { draftStrokes = []; draftStrokesFrame = null; changed = true; }
  if (changed) updateComposerControls();
}

function renderRefPreview() {
  if (!refPreviewRow) return;
  if (!draftRefImage) {
    refPreviewRow.classList.remove('visible');
    refPreviewThumb.src = '';
    refPreviewName.textContent = '';
    return;
  }
  const fname = String(draftRefImage).split(/[\\/]/).pop() || draftRefImage;
  refPreviewName.textContent = fname;
  refPreviewThumb.src = draftRefPreviewUrl || (sessionId ? `/api/ref-image?sid=${encodeURIComponent(sessionId)}&file=${encodeURIComponent(fname)}` : '');
  refPreviewRow.classList.add('visible');
}

function updateComposerControls() {
  const locked = Boolean(sidecarCorruptMsg) || !sessionId;
  commentInput.disabled = locked;
  btnToolBox.disabled = locked;
  btnToolMove.disabled = locked;
  btnToolArrow.disabled = locked;
  btnToolPen.disabled = locked;
  btnToolEye.disabled = locked;
  btnRefAttach.disabled = locked;
  btnSpanToggle.disabled = locked;
  btnQc.disabled = locked || qcInFlight;
  btnToolBox.classList.toggle('active', drawTool === 'box');
  btnToolMove.classList.toggle('active', drawTool === 'move');
  btnToolArrow.classList.toggle('active', drawTool === 'arrow');
  btnToolPen.classList.toggle('active', drawTool === 'pen');
  btnToolEye.classList.toggle('active', drawTool === 'eyedropper');

  const hasText = commentInput.value.trim().length > 0;
  btnSubmit.disabled = locked || (!hasText && !hasAnyDraftShape() && !draftRefImage);

  const hasSel = hasAnyDraftShape();
  btnClearSelection.style.display = hasSel ? 'inline-flex' : 'none';
  if (draftTargetBox || draftStrokes.length) btnClearSelection.textContent = t('selRich');
  else if (draftBox && draftArrow) btnClearSelection.textContent = t('selBoxArrow');
  else if (draftArrow) btnClearSelection.textContent = t('selArrow');
  else if (draftBox) btnClearSelection.textContent = t('selBox');

  if (spanStart !== null && spanEnd === null) {
    btnSpanToggle.classList.add('active');
    btnSpanToggle.textContent = t('spanSetOut');
    trackRange.style.display = 'none';
  } else if (spanStart !== null && spanEnd !== null) {
    btnSpanToggle.classList.add('active');
    btnSpanToggle.textContent = t('spanClear');
    const dur = player.duration || meta.duration || 1;
    const win = getTimelineWindow(dur);
    const visS = Math.max(win.start, spanStart);
    const visE = Math.min(win.end, spanEnd);
    if (visE > visS && win.span > 0) {
      trackRange.style.display = 'block';
      trackRange.style.left = `${((visS - win.start) / win.span) * 100}%`;
      trackRange.style.width = `${Math.max(0.5, ((visE - visS) / win.span) * 100)}%`;
    } else {
      trackRange.style.display = 'none';
    }
  } else {
    btnSpanToggle.classList.remove('active');
    btnSpanToggle.textContent = t('spanAdd');
    trackRange.style.display = 'none';
  }
}

function renderSessionDropdown() {
  sessionSelect.replaceChildren();
  if (!sessionsList.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = t('selectVideo');
    sessionSelect.appendChild(opt);
    sessionSelect.disabled = true;
    sessionSelect.title = '';
    return;
  }
  for (const s of sessionsList) {
    const opt = document.createElement('option');
    opt.value = s.session_id;
    opt.textContent = s.name;
    sessionSelect.appendChild(opt);
  }
  if (sessionId) sessionSelect.value = sessionId;
  sessionSelect.disabled = sessionsList.length <= 1;
  const sel = sessionSelect.options[sessionSelect.selectedIndex];
  sessionSelect.title = (sel && sel.textContent) || meta.name || '';
}

function renderPins() {
  pinsLayer.replaceChildren();
  const dur = player.duration || meta.duration || 1;
  const win = getTimelineWindow(dur);
  if (qcReport && qcSid === sessionId && win.span > 0) {
    for (const sc of qcReport.scenes || []) {
      if (sc.time < win.start || sc.time > win.end) continue;
      const tick = document.createElement('div');
      tick.className = 'qc-scene-tick';
      tick.style.left = `${((sc.time - win.start) / win.span) * 100}%`;
      pinsLayer.appendChild(tick);
    }
    for (const iss of qcReport.issues || []) {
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
  for (const a of annotations) {
    if (a.time < win.start - 0.01 || a.time > win.end + 0.01) continue;
    const pin = document.createElement('div');
    const stCls = a.status === 'resolved' ? ' resolved' : a.status === 'needs_review' ? ' review' : '';
    pin.className = `pin${stCls}${a.id === activeId ? ' active' : ''}`;
    const pct = win.span > 0 ? ((a.time - win.start) / win.span) * 100 : 0;
    pin.style.left = `${Math.min(99.5, Math.max(0.5, pct))}%`;
    pin.title = `${fmtTime(a.time)} · ${(a.text || '').slice(0, 40)}`;
    pin.onclick = (e) => { e.stopPropagation(); jumpToAnnotation(a.id); };
    pinsLayer.appendChild(pin);
  }
}

function updateGridButtonUI() {
  if (!btnGridMode) return;
  const labelKey =
    gridMode === 'fine' ? 'gridFine' : gridMode === 'thirds' ? 'gridThirds' : gridMode === 'off' ? 'gridOff' : 'gridAuto';
  btnGridMode.textContent = t(labelKey);
  btnGridMode.title = t('gridTitle');
  btnGridMode.classList.toggle('active', gridMode === 'fine' || gridMode === 'thirds');
}

function cycleGridMode() {
  const order = ['auto', 'fine', 'thirds', 'off'];
  gridMode = order[(order.indexOf(gridMode) + 1) % order.length];
  try { localStorage.setItem('va.gridMode', gridMode); } catch {}
  updateGridButtonUI();
  drawOverlay(true);
  showToast(t('gridSwitched', btnGridMode.textContent));
}

function renderQcUI() {
  const activeReport = qcReport && qcSid === sessionId ? qcReport : null;
  const visibleIssues = activeReport
    ? (activeReport.issues || []).filter((iss) => !qcDismissedIds.has(iss.id))
    : [];
  const alertCount = visibleIssues.filter((iss) => iss.severity !== 'info').length;
  btnQc.classList.remove('qc-ok', 'qc-warn');
  if (qcInFlight) {
    qcBtnLabel.textContent = t('qcScanning');
  } else if (activeReport) {
    qcBtnLabel.textContent =
      alertCount > 0 ? `${t('qcBtn')} (${alertCount})` : visibleIssues.length > 0 ? `${t('qcBtn')} · ${visibleIssues.length}` : `${t('qcBtn')} ✓`;
    btnQc.classList.add(alertCount > 0 ? 'qc-warn' : 'qc-ok');
  } else {
    qcBtnLabel.textContent = t('qcBtn');
  }
  btnQc.title = t('qcTitle');

  qcPanel.replaceChildren();
  if (!qcPanelOpen || !activeReport) {
    qcPanel.classList.remove('visible');
    return;
  }
  qcPanel.classList.add('visible');
  const sum = activeReport.summary || {};
  const head = el('div', 'qc-head');
  const metrics = el('div', 'qc-metrics');
  if (sum.loudness_status === 'no_audio') {
    metrics.appendChild(el('span', 'qc-pill', t('qcNoAudio')));
  } else if (sum.loudness_lufs !== null && sum.loudness_lufs !== undefined) {
    const lCls = sum.loudness_status === 'ok' ? 'ok' : 'warn';
    metrics.appendChild(el('span', `qc-pill ${lCls}`, t('qcLoudness', sum.loudness_lufs, sum.true_peak_dbtp ?? null)));
  }
  metrics.appendChild(el('span', 'qc-pill', t('qcScenes', sum.scene_cuts || 0)));

  const headBtns = el('div', 'qc-issue-btns');
  headBtns.append(
    el('button', 'btn-subtle', t('qcRescan'), { onclick: () => runVideoQc(true) }),
    el('button', 'btn-subtle', '×', { onclick: () => { qcPanelOpen = false; renderQcUI(); } })
  );
  head.append(metrics, headBtns);
  qcPanel.appendChild(head);

  if (!visibleIssues.length) {
    qcPanel.appendChild(el('div', '', t('qcClean'), { style: 'font-size:11.5px;color:#86efac;padding:2px 2px;' }));
    return;
  }
  qcPanel.appendChild(el('div', '', t('qcAdvisory'), { style: 'font-size:11px;color:var(--text-3);padding:0 2px 4px;' }));
  const kindLabel = (k) =>
    k === 'black' ? t('qcKindBlack') : k === 'freeze' ? t('qcKindFreeze') : k === 'silence' ? t('qcKindSilence') : t('qcKindLoudness');
  const list = el('div', 'qc-issue-list');
  for (const iss of visibleIssues) {
    const row = el('div', 'qc-issue-row');
    const main = el('div', 'qc-issue-main');
    main.append(
      el('span', `qc-kind ${iss.kind}`, kindLabel(iss.kind)),
      el('span', 'qc-issue-text', `${iss.kind === 'loudness' ? '' : `${fmtTime(iss.time)} · `}${iss.label}`, { title: iss.suggested_note || iss.label })
    );
    const btns = el('div', 'qc-issue-btns');
    if (iss.kind !== 'loudness') {
      btns.appendChild(el('button', 'btn-subtle', t('qcJump'), {
        onclick: () => { player.pause(); seekToTime(iss.time, { ensureVisible: true, centerView: true }); },
      }));
    }
    btns.appendChild(el('button', 'btn-primary', t('qcToNote'), {
      onclick: async () => {
        pushUndo();
        const fps = meta.fps || 30;
        const now = new Date().toISOString();
        const item = {
          id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          time: Number((iss.time || 0).toFixed(6)),
          frame: iss.frame ?? Math.floor((iss.time || 0) * fps + 1e-4),
          end_time: iss.end_time && iss.end_time > iss.time ? Number(iss.end_time.toFixed(6)) : null,
          end_frame: iss.end_frame && iss.end_time > iss.time ? iss.end_frame : null,
          tag: `qc:${iss.kind}`,
          text: iss.suggested_note || iss.label,
          box: null, target_box: null, arrow: null, strokes: null, color_sample: null, ref_image: null,
          status: 'open', resolution_note: '', created_at: now, updated_at: now,
        };
        annotations.push(item);
        annotations.sort((a, b) => a.time - b.time);
        activeId = item.id;
        renderAll();
        const ok = await persistAnnotations();
        if (ok) attachCommentChip(item);
        showToast(t('qcAddedNote'));
      },
    }));
    btns.appendChild(el('button', 'btn-subtle', '×', {
      title: t('qcDismissTitle'),
      onclick: () => {
        qcDismissedIds.add(iss.id);
        renderQcUI();
      },
    }));
    row.append(main, btns);
    list.appendChild(row);
  }
  qcPanel.appendChild(list);
}

async function runVideoQc(force = false) {
  if (!sessionId || qcInFlight) return;
  if (!force && qcReport && qcSid === sessionId) {
    qcPanelOpen = !qcPanelOpen;
    renderQcUI();
    return;
  }
  const targetSid = sessionId;
  if (force || qcSid !== targetSid) qcDismissedIds.clear();
  qcInFlight = true;
  renderQcUI();
  updateComposerControls();
  try {
    const res = await apiFetch('/api/qc', {
      method: 'POST',
      timeoutMs: 65000,
      body: JSON.stringify({ sid: targetSid, force }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    if (targetSid !== sessionId) return;
    qcReport = body;
    qcSid = targetSid;
    qcPanelOpen = true;
    renderPins();
    renderQcUI();
  } catch (err) {
    showToast(t('qcFail', err?.message || String(err)), 3500);
  } finally {
    qcInFlight = false;
    renderQcUI();
    updateComposerControls();
  }
}

function jumpSceneRelative(dir) {
  const scenes = qcReport && qcSid === sessionId ? qcReport.scenes || [] : [];
  if (!scenes.length) {
    showToast(t('qcNoScenes'));
    return;
  }
  const curT = player.currentTime || 0;
  let target = null;
  if (dir > 0) {
    target = scenes.find((s) => s.time > curT + 0.08) || scenes[0];
  } else {
    for (let i = scenes.length - 1; i >= 0; i--) {
      if (scenes[i].time < curT - 0.08) { target = scenes[i]; break; }
    }
    if (!target) target = scenes[scenes.length - 1];
  }
  if (target) {
    player.pause();
    seekToTime(target.time, { ensureVisible: true, centerView: true });
  }
}

function focusParentItem(pa) {
  if (!pa || !parentReview) return;
  activeParentAnnId = pa.id;
  activeId = null;
  if (cmp.sid !== parentReview.session_id) {
    activateCompareVideo(parentReview.session_id, parentReview.name, parentReview.meta || {});
  }
  player.pause();
  seekToTime(Math.max(0, (pa.time || 0) - cmp.offsetSec), { ensureVisible: true, centerView: true });
  renderAll();
}

async function resolveParentItem(pa, carryToCurrent = false) {
  if (!pa || !parentReview) return;
  try {
    const res = await apiFetch('/api/parent-review-action', {
      method: 'POST',
      body: JSON.stringify({ parent_sid: parentReview.session_id, annotation_id: pa.id, status: 'resolved' }),
    });
    if (!res.ok) return;
    const body = await res.json();
    parentReview = body.parent_review || null;
    if (carryToCurrent && sessionId) {
      pushUndo();
      const fps = meta.fps || 30;
      const dur = player.duration || meta.duration || pa.time || 0;
      const mappedTime = Math.max(0, (pa.time || 0) - cmp.offsetSec);
      const t0 = Math.min(dur > 0 ? dur : mappedTime, mappedTime);
      const mappedEnd = pa.end_time ? Math.max(0, pa.end_time - cmp.offsetSec) : null;
      const tEnd = mappedEnd && mappedEnd > t0 ? Math.min(dur > 0 ? dur : mappedEnd, mappedEnd) : null;
      const now = new Date().toISOString();
      const cloned = {
        id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: Number(t0.toFixed(6)),
        frame: Math.floor(t0 * fps + 1e-4),
        end_time: tEnd !== null ? Number(tEnd.toFixed(6)) : null,
        end_frame: tEnd !== null ? Math.floor(tEnd * fps + 1e-4) : null,
        tag: pa.tag || '',
        text: pa.text || '',
        box: pa.box ? { ...pa.box } : null,
        arrow: pa.arrow ? { ...pa.arrow } : null,
        status: 'open',
        resolution_note: '',
        created_at: now,
        updated_at: now,
      };
      annotations.push(cloned);
      annotations.sort((a, b) => a.time - b.time);
      activeParentAnnId = null;
      activeId = cloned.id;
      await persistAnnotations();
      showToast(t('carriedToast'));
      renderAll();
      return;
    }
    if (parentReview?.items?.length) {
      focusParentItem(parentReview.items[0]);
    } else {
      activeParentAnnId = null;
      if (cmp.sid) exitCompareMode();
      showToast(t('parentAllApproved'));
      renderAll();
    }
  } catch {}
}

function renderParentReviewBanner() {
  const items = parentReview?.items || [];
  const snapPending = !items.length && prevSnapshot?.session_id
    ? annotations.filter((a) => a.status === 'needs_review' || a.status === 'open')
    : [];
  if (!items.length && !snapPending.length) {
    parentReviewBanner.classList.remove('visible');
    parentReviewBanner.replaceChildren();
    return;
  }
  parentReviewBanner.classList.add('visible');
  parentReviewBanner.replaceChildren();
  const label = el('span', '', items.length ? t('parentBannerText', parentReview.name, items.length) : t('inPlaceBannerText', snapPending.length));
  const actions = el('span', '', null, { style: 'display:inline-flex;gap:4px;flex-shrink:0;' });
  actions.append(
    el('button', 'btn-primary', t('parentReviewBtn'), {
      style: 'padding:2px 8px;font-size:11px;',
      onclick: () => {
        if (items.length) focusParentItem(items[0]);
        else if (prevSnapshot?.session_id) {
          activateCompareVideo(prevSnapshot.session_id, prevSnapshot.name, prevSnapshot.meta || {});
          const target = snapPending.find((a) => a.status === 'needs_review') || snapPending[0];
          if (target) jumpToAnnotation(target.id);
        }
      },
    }),
    el('button', 'btn-subtle', '×', {
      style: 'padding:2px 6px;font-size:11px;',
      onclick: async () => {
        const hadParent = Boolean(items.length);
        parentReview = null; prevSnapshot = null; activeParentAnnId = null;
        if (cmp.sid) exitCompareMode();
        renderAll();
        if (hadParent && sessionId) {
          apiFetch('/api/link-parent', { method: 'POST', body: JSON.stringify({ sid: sessionId, parent_video_path: null }) }).catch(() => {});
        }
      },
    })
  );
  parentReviewBanner.append(label, actions);
}

function hasDirectHostTarget() {
  if (sidecarMode || !hostTarget || !hostTarget.host) return false;
  if (hostTarget.host === 'Codex') return Boolean(hostTarget.thread_id);
  if (hostTarget.host === 'Claude') return hostTarget.mode === 'claude_composer';
  if (hostTarget.host === 'Cursor') return hostTarget.mode === 'cursor_composer';
  if (hostTarget.host === 'VS Code') return hostTarget.mode === 'vscode_composer';
  if (hostTarget.host === 'Windsurf') return hostTarget.mode === 'windsurf_composer';
  return false;
}

function isHostSendMenuActive() {
  return hasDirectHostTarget();
}

function renderHostSendModeMenu() {
  const show = isHostSendMenuActive();
  const host = hostTarget?.host || 'AI';
  const currentMode = getActiveHostSendMode(host);
  sendWrap.classList.toggle('codex-split', show);
  if (!show) closeSendModeMenu();
  const caretTitle = t('codexModeCaretTitle', host);
  btnSendModeCaret.title = caretTitle;
  btnSendModeCaret.setAttribute('aria-label', caretTitle);
  codexModePrefillLabel.textContent = t('codexModePrefill');
  codexModeAutoLabel.textContent = t('codexModeAuto');
  sendModeMenu.querySelectorAll('button[data-codex-mode]').forEach((btn) => {
    const active = btn.dataset.codexMode === currentMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
    const dot = btn.querySelector('.send-mode-dot');
    if (dot) dot.textContent = active ? '●' : '○';
  });
}

function canNotifyAllApproved(openCount = annotations.filter((a) => a.status === 'open').length) {
  if (!sessionId || openCount > 0) return false;
  const needsReviewCount = annotations.filter((a) => a.status === 'needs_review').length;
  const resolvedCount = annotations.filter((a) => a.status === 'resolved').length;
  const parentPending = Boolean(parentReview?.items?.length);
  return resolvedCount > 0 && needsReviewCount === 0 && !parentPending;
}

function updateSendButtonUI(openCount = annotations.filter((a) => a.status === 'open').length) {
  const allApproved = canNotifyAllApproved(openCount);
  const hasDirectTarget = hasDirectHostTarget();
  const canFinishReview =
    Boolean(sessionId) &&
    ((!sidecarMode && Boolean(aiWaiter && aiWaiter.active)) ||
      (sidecarMode && allApproved) ||
      (hasDirectTarget && allApproved));
  btnSendToAI.disabled = Boolean(sidecarCorruptMsg) || (openCount === 0 && !canFinishReview);
  renderHostSendModeMenu();
  if (sidecarMode) {
    if (openCount === 0 && allApproved) {
      sendAILabel.textContent = t('sendAIApproved');
      btnSendToAI.title = t('sendAIApprovedTitle');
    } else {
      sendAILabel.textContent = openCount > 0 ? t('sendAICount', openCount) : t('sendAI');
      btnSendToAI.title = t('sendAITitle');
    }
  } else if (aiWaiter && aiWaiter.active) {
    const host = aiWaiter.host || 'AI';
    sendAILabel.textContent = openCount > 0 ? t('sendHostCount', host, openCount) : t('sendHost', host);
    btnSendToAI.title = openCount > 0 ? t('sendHostTitle', host) : t('sendHostDoneTitle', host);
  } else if (hasDirectTarget) {
    const host = hostTarget.host;
    const mode = getActiveHostSendMode(host);
    if (openCount === 0 && allApproved) {
      sendAILabel.textContent = t('sendTargetApproved', host);
      btnSendToAI.title = t('sendTargetApprovedTitle', host);
    } else {
      sendAILabel.textContent = openCount > 0 ? t('sendTargetCount', host, openCount) : t('sendTarget', host);
      btnSendToAI.title = mode === 'auto_send' ? t('sendTargetAutoTitle', host) : t('sendTargetTitle', host);
    }
  } else {
    sendAILabel.textContent = openCount > 0 ? t('copyAICount', openCount) : t('copyAI');
    btnSendToAI.title = t('copyAITitle');
  }
}

function syncAiWaiter(next) {
  if (sidecarMode) return;
  const active = Boolean(next && next.active);
  const host = active ? String(next.host || 'AI') : '';
  if (aiWaiter.active !== active || aiWaiter.host !== host) {
    aiWaiter = { active, host };
    updateSendButtonUI();
  }
}

function syncHostTarget(next) {
  if (sidecarMode) return;
  const host = String(next?.host || '');
  const threadId = String(next?.thread_id || '');
  const isDesktop = Boolean(next?.is_desktop);
  const terminalApp = String(next?.terminal_app || '');
  const mode = String(next?.mode || 'none');
  if (
    hostTarget.host !== host ||
    hostTarget.thread_id !== threadId ||
    hostTarget.is_desktop !== isDesktop ||
    hostTarget.terminal_app !== terminalApp ||
    hostTarget.mode !== mode
  ) {
    hostTarget = { host, thread_id: threadId, is_desktop: isDesktop, terminal_app: terminalApp, mode };
    updateSendButtonUI();
  }
}

function renderComments() {
  renderParentReviewBanner();
  const openCount = annotations.filter((a) => a.status === 'open').length;
  countPill.textContent = String(annotations.length);
  updateSendButtonUI(openCount);
  btnExport.disabled = exportInFlight || !sessionId || annotations.length === 0 || Boolean(sidecarCorruptMsg);
  exportBtnLabel.textContent = exportInFlight ? t('exporting') : t('export');

  corruptBanner.classList.toggle('visible', Boolean(sidecarCorruptMsg));
  if (sidecarCorruptMsg) corruptBanner.textContent = t('corruptPrefix', sidecarCorruptMsg);

  const parentItems = (filterMode === 'all' || filterMode === 'needs_review') && parentReview?.items?.length ? parentReview.items : [];
  const visible = annotations.filter((a) => filterMode === 'all' || a.status === filterMode);
  commentsList.replaceChildren();
  if (!visible.length && !parentItems.length) {
    commentsList.appendChild(el('div', 'empty-state', null, { innerHTML: annotations.length === 0 ? t('emptyNoAnnHtml') : t('emptyFiltered') }));
    return;
  }

  const cardBtn = (text, cls, fn, title = '') =>
    el('button', cls, text, { ...(title ? { title } : {}), onclick: (e) => { e.stopPropagation(); fn(); } });
  const fmtSpan = (x) => (x.end_time ? `${fmtTime(x.time)} → ${fmtTime(x.end_time)}` : fmtTime(x.time));

  if (parentItems.length) {
    commentsList.appendChild(el('div', 'parent-section-label', t('parentSectionTitle', parentReview.name)));
    for (const pa of parentItems) {
      const card = el('div', `comment-card parent-card${pa.id === activeParentAnnId ? ' active' : ''}`, null, { onclick: () => focusParentItem(pa) });
      const head = el('div', 'card-head');
      head.append(el('span', 'card-tc', fmtSpan(pa)), el('span', 'mini-badge review', parentReview.name));
      card.appendChild(head);
      if (pa.text) card.appendChild(el('div', 'card-body', pa.text));
      if (pa.resolution_note) card.appendChild(el('div', 'card-note', `✓ ${pa.resolution_note}`));
      const actions = el('div', 'card-actions');
      actions.append(cardBtn(t('approve'), 'approve', () => resolveParentItem(pa, false)), cardBtn(t('carryToNew'), '', () => resolveParentItem(pa, true)));
      card.appendChild(actions);
      commentsList.appendChild(card);
    }
  }

  for (const a of visible) {
    const stCls = a.status === 'resolved' ? ' resolved' : a.status === 'needs_review' ? ' review' : '';
    const card = el('div', `comment-card${a.id === activeId ? ' active' : ''}${stCls}`, null, { onclick: () => jumpToAnnotation(a.id) });
    const head = el('div', 'card-head');
    const badges = el('span', 'card-badges');
    if (a.status === 'needs_review') badges.appendChild(el('span', 'mini-badge review', t('badgeReview')));
    badges.appendChild(el('span', 'mini-badge', t('frameShort', a.frame)));
    if (a.box) badges.appendChild(el('span', 'mini-badge box', t('badgeBox')));
    if (a.target_box) badges.appendChild(el('span', 'mini-badge move', t('badgeMove')));
    if (a.arrow) badges.appendChild(el('span', 'mini-badge arrow', t('badgeArrow')));
    if (Array.isArray(a.strokes) && a.strokes.length) badges.appendChild(el('span', 'mini-badge pen', t('badgePen')));
    if (a.color_sample?.hex) {
      const cb = el('span', 'color-dot-badge');
      cb.append(el('span', 'color-dot-swatch', null, { style: `background:${a.color_sample.hex}` }), document.createTextNode(a.color_sample.hex));
      badges.appendChild(cb);
    }
    if (a.ref_image) badges.appendChild(el('span', 'mini-badge ref', t('badgeRef')));
    head.append(el('span', 'card-tc', fmtSpan(a)), badges);
    card.appendChild(head);
    if (a.text) card.appendChild(el('div', 'card-body', a.text));
    if (a.resolution_note) card.appendChild(el('div', 'card-note', `✓ ${a.resolution_note}`));

    const actions = el('div', 'card-actions');
    if (sidecarMode && window.sidecar?.ui?.addArtifactComment) {
      actions.appendChild(cardBtn('🗨️', '', () => { attachCommentChip(a); showToast(t('attachedToast')); }, t('attachChipTitle')));
    }
    const setStatus = (next) => { pushUndo(); a.status = next; a.updated_at = new Date().toISOString(); persistAnnotations(); renderAll(); };
    if (a.status === 'needs_review') {
      actions.append(cardBtn(t('approve'), 'approve', () => setStatus('resolved')), cardBtn(t('reject'), '', () => startEdit(a, true)));
    } else {
      actions.appendChild(cardBtn(a.status === 'resolved' ? t('reopen') : t('resolved'), '', () => setStatus(a.status === 'resolved' ? 'open' : 'resolved')));
      if (a.status === 'resolved') actions.appendChild(cardBtn(t('followup'), '', () => startEdit(a, true)));
    }
    actions.append(
      cardBtn(t('edit'), '', () => startEdit(a, false)),
      cardBtn(t('del'), 'danger', () => {
        pushUndo();
        annotations = annotations.filter((x) => x.id !== a.id);
        if (activeId === a.id) activeId = null;
        if (editingId === a.id) cancelEdit();
        persistAnnotations();
        renderAll();
      })
    );
    card.appendChild(actions);
    commentsList.appendChild(card);
  }
}

function renderAll() {
  annVersion++;
  renderSessionDropdown();
  renderPins();
  renderComments();
  updateComposerControls();
  lastOverlayKey = '';
  updateTimelineVisual();
}

function fmtAnnRef(item) {
  const tc = item.end_time != null
    ? `${fmtTime(item.time)} → ${fmtTime(item.end_time)} (F${item.frame}–F${item.end_frame})`
    : `${fmtTime(item.time)} (Frame ${item.frame})`;
  const bx = item.box ? ` · Box(${item.box.x.toFixed(2)},${item.box.y.toFixed(2)},${item.box.w.toFixed(2)}×${item.box.h.toFixed(2)})` : '';
  const mv = item.target_box ? ` · MoveTo(${formatMoveBadge(item.box, item.target_box)})` : '';
  const ar = item.arrow ? ` · Arrow(${item.arrow.x1.toFixed(2)},${item.arrow.y1.toFixed(2)}→${item.arrow.x2.toFixed(2)},${item.arrow.y2.toFixed(2)})` : '';
  const sk = Array.isArray(item.strokes) && item.strokes.length ? ` · Sketch(${item.strokes.length})` : '';
  const cs = item.color_sample?.hex ? ` · ${item.color_sample.hex}` : '';
  const rf = item.ref_image ? ` · Ref(${String(item.ref_image).split(/[\\/]/).pop()})` : '';
  return `${tc}${bx}${mv}${ar}${sk}${cs}${rf}`;
}

function attachCommentChip(item) {
  if (!sidecarMode || !window.sidecar?.ui?.addArtifactComment) return;
  try {
    window.sidecar.ui.addArtifactComment({
      uri: 'sidecar://video-annotator/workbench/',
      selection: fmtAnnRef(item),
      pageTitle: meta.name || 'Video Annotator',
      comment: item.text || t('defaultRegion'),
    });
  } catch {}
}

async function persistAnnotations() {
  if (!sessionId || sidecarCorruptMsg) return false;
  if (persistInFlight) { persistPending = true; return true; }
  persistInFlight = true;
  setLiveDot('saving');
  const targetSid = sessionId;
  const snapshot = annotations.map((a) => ({ ...a }));
  const baseSnap = { ...serverBaseStates };
  try {
    const res = await apiFetch('/api/session-annotations', {
      method: 'POST',
      body: JSON.stringify({
        sid: targetSid,
        conversationId: getCurrentConvId(),
        annotations: snapshot,
        base_states: baseSnap,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body.rev) lastKnownRev = body.rev;
    if (targetSid === sessionId && Array.isArray(body.document?.annotations)) {
      const sentById = new Map(snapshot.map((a) => [a.id, a]));
      const mergedById = new Map(body.document.annotations.map((a) => [a.id, a]));
      let mergedRemoteChange = false;
      for (const local of annotations) {
        const sent = sentById.get(local.id);
        const srv = mergedById.get(local.id);
        if (!sent || !srv) continue;
        if (local.status === sent.status && srv.status !== sent.status) {
          local.status = srv.status;
          mergedRemoteChange = true;
        }
        if ((local.resolution_note || '') === (sent.resolution_note || '') && (srv.resolution_note || '') !== (sent.resolution_note || '')) {
          local.resolution_note = srv.resolution_note || '';
          mergedRemoteChange = true;
        }
      }
      syncServerBaseStates(body.document.annotations);
      if (mergedRemoteChange) renderAll();
    }
    setLiveDot('ok');
    return true;
  } catch {
    setLiveDot('offline');
    showToast(t('saveFailed'));
    return false;
  } finally {
    persistInFlight = false;
    if (persistPending) {
      persistPending = false;
      persistAnnotations();
    }
  }
}

function jumpToAnnotation(id) {
  const a = annotations.find((x) => x.id === id);
  if (!a) return;
  activeParentAnnId = null;
  activeId = id;
  player.pause();
  seekToTime(a.time, { ensureVisible: true, centerView: true });
  renderAll();
}

function jumpAnnotationRelative(dir) {
  const visible = annotations.filter((a) => filterMode === 'all' || a.status === filterMode);
  if (!visible.length) { showToast(t('noAnnInFilter')); return; }
  const curIdx = visible.findIndex((a) => a.id === activeId);
  let nextIdx;
  if (curIdx !== -1) nextIdx = (curIdx + dir + visible.length) % visible.length;
  else {
    const curT = player.currentTime || 0;
    nextIdx = dir > 0
      ? visible.findIndex((a) => a.time > curT + 0.02)
      : visible.findLastIndex((a) => a.time < curT - 0.02);
    if (nextIdx === -1) nextIdx = dir > 0 ? 0 : visible.length - 1;
  }
  jumpToAnnotation(visible[nextIdx].id);
}

function startEdit(a, reopen = false) {
  editingId = a.id;
  reopenOnSubmit = reopen;
  activeId = a.id;
  player.pause();
  seekToTime(a.time, { ensureVisible: true, centerView: true });
  const tagFollowup = lang === 'en' ? '[Follow-up]' : '[追评]';
  commentInput.value = reopen && a.text && !a.text.includes(tagFollowup) ? `${a.text}\n${tagFollowup} ` : a.text || '';
  draftBox = a.box ? { ...a.box } : null;
  draftBoxFrame = a.box ? a.frame : null;
  draftTargetBox = a.target_box ? { ...a.target_box } : null;
  draftTargetBoxFrame = a.target_box ? a.frame : null;
  draftArrow = a.arrow ? { ...a.arrow } : null;
  draftArrowFrame = a.arrow ? a.frame : null;
  draftStrokes = Array.isArray(a.strokes) ? structuredClone(a.strokes) : [];
  draftStrokesFrame = draftStrokes.length ? a.frame : null;
  draftColorSample = a.color_sample ? { ...a.color_sample } : null;
  draftRefImage = a.ref_image || null;
  draftRefPreviewUrl = '';
  renderRefPreview();
  spanStart = a.end_time ? a.time : null;
  spanEnd = a.end_time || null;
  composerTc.textContent = a.end_time ? `${fmtTime(a.time)} → ${fmtTime(a.end_time)}` : fmtTime(a.time);
  submitLabel.textContent = t('saveEdit');
  btnCancelEdit.style.display = 'inline-flex';
  updateComposerControls();
  drawOverlay(true);
  commentInput.focus();
}

function cancelEdit() {
  editingId = null;
  reopenOnSubmit = false;
  commentInput.value = '';
  clearShapes();
  clearDraftRefImage();
  spanStart = null; spanEnd = null;
  lastText.composer = '';
  submitLabel.textContent = t('addComment');
  btnCancelEdit.style.display = 'none';
  updateComposerControls();
  lastOverlayKey = '';
  updateTimelineVisual();
}

async function submitComment() {
  if (sidecarCorruptMsg || !sessionId) return;
  const text = commentInput.value.trim();
  if (!text && !hasAnyDraftShape() && !draftRefImage) return;
  pushUndo();
  const fps = meta.fps || 30;
  const now = new Date().toISOString();
  let created = null;

  if (editingId) {
    const idx = annotations.findIndex((x) => x.id === editingId);
    if (idx >= 0) {
      const prev = annotations[idx];
      const nextStatus = reopenOnSubmit ? 'open' : prev.status;
      annotations[idx] = {
        ...prev, text,
        box: draftBox ? { ...draftBox } : null,
        target_box: draftTargetBox ? { ...draftTargetBox } : null,
        arrow: draftArrow ? { ...draftArrow } : null,
        strokes: draftStrokes.length ? structuredClone(draftStrokes) : null,
        color_sample: draftColorSample ? { ...draftColorSample } : null,
        ref_image: draftRefImage || null,
        end_time: spanStart !== null && spanEnd !== null && spanEnd > prev.time ? Number(spanEnd.toFixed(3)) : null,
        end_frame: spanStart !== null && spanEnd !== null && spanEnd > prev.time ? Math.round(spanEnd * fps) : null,
        status: nextStatus, updated_at: now,
      };
      if (reopenOnSubmit) created = annotations[idx];
    }
  } else {
    const t0 = spanStart !== null ? spanStart : currentMediaTime();
    const tEnd = spanStart !== null && spanEnd !== null && spanEnd > t0 ? spanEnd : null;
    const item = {
      id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: Number(t0.toFixed(6)),
      frame: Math.floor(t0 * fps + 1e-4),
      end_time: tEnd !== null ? Number(tEnd.toFixed(6)) : null,
      end_frame: tEnd !== null ? Math.floor(tEnd * fps + 1e-4) : null,
      tag: '',
      text: text || (draftTargetBox ? `Move ${formatMoveBadge(draftBox, draftTargetBox)}` : draftBox && draftArrow ? t('defaultBoxArrow') : draftArrow ? t('defaultArrow') : draftBox ? t('defaultBox') : t('defaultRegion')),
      box: draftBox ? { ...draftBox } : null,
      target_box: draftTargetBox ? { ...draftTargetBox } : null,
      arrow: draftArrow ? { ...draftArrow } : null,
      strokes: draftStrokes.length ? structuredClone(draftStrokes) : null,
      color_sample: draftColorSample ? { ...draftColorSample } : null,
      ref_image: draftRefImage || null,
      status: 'open', resolution_note: '', created_at: now, updated_at: now,
    };
    annotations.push(item);
    annotations.sort((a, b) => a.time - b.time);
    activeId = item.id;
    created = item;
  }
  cancelEdit();
  renderAll();
  const ok = await persistAnnotations();
  if (ok && created) attachCommentChip(created);
}

async function sendBatchToAI() {
  const openItems = annotations.filter((a) => a.status === 'open');
  const allApproved = canNotifyAllApproved(openItems.length);
  const hasDirectTarget = hasDirectHostTarget();
  const finishOnly =
    openItems.length === 0 &&
    Boolean(sessionId) &&
    ((!sidecarMode && Boolean(aiWaiter?.active)) ||
      (sidecarMode && allApproved) ||
      (hasDirectTarget && allApproved));
  if ((!openItems.length && !finishOnly) || !sessionId) return;
  btnSendToAI.disabled = true;
  sendAILabel.textContent = t('sending');
  try {
    const saved = await persistAnnotations();
    if (!saved) throw new Error('persist failed');

    const lines = openItems.map((a, i) => `${i + 1}. [${fmtAnnRef(a)}] ${a.text}`);
    const resolvedTotal = annotations.filter((a) => a.status === 'resolved').length;
    const approvalMsg = lang === 'en'
      ? `Review approved for \`${meta.path || meta.name}\` (${resolvedTotal} annotation${resolvedTotal === 1 ? '' : 's'} verified & resolved). No further edits needed.`
      : `视频 \`${meta.path || meta.name}\` 已验收通过（共 ${resolvedTotal} 条批注全部确认解决），本轮无需继续修改。`;
    const msg = openItems.length > 0
      ? (lang === 'en'
        ? `Please address the video annotations (${openItems.length} item${openItems.length === 1 ? '' : 's'}):\n` +
          `- Video file: \`${meta.path || meta.name}\`\n` +
          lines.join('\n') +
          `\n\nPlease call \`list_annotations\` and \`extract_annotation_frames\` to inspect the marked frames, apply the requested edits, mark fixed items \`needs_review\` via \`update_annotation_status\`, and if you render a new video file pass \`parent_video_path\` to \`open_video_annotator\`.`
        : `请处理我在视频中提交的 ${openItems.length} 条批注：\n` +
          `- 视频文件：\`${meta.path || meta.name}\`\n` +
          lines.join('\n') +
          `\n\n请调用 \`list_annotations\` 和 \`extract_annotation_frames\` 查看对应帧截图，逐项修改后用 \`update_annotation_status\` 标为 \`needs_review\`（待我验收）；若渲染生成了新视频文件，请调用 \`open_video_annotator\` 并传入 \`parent_video_path\` 关联旧版。`)
      : approvalMsg;

    const activeConvId = getCurrentConvId();
    const activeSendMode = isHostSendMenuActive() ? getActiveHostSendMode() : 'prefill';
    const res = await apiFetch('/api/session-submit', {
      method: 'POST',
      body: JSON.stringify({
        sid: sessionId,
        conversationId: activeConvId,
        message: openItems.length > 0 || (hasDirectTarget && allApproved) ? msg : '',
        host_send_mode: activeSendMode,
        codex_send_mode: activeSendMode,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body.rev) lastKnownRev = body.rev;

    if (sidecarMode && window.sidecar) {
      const agentApi = window.sidecar.agent || window.sidecar;
      if (activeConvId && typeof agentApi.sendMessage === 'function') {
        await agentApi.sendMessage(msg, activeConvId);
      } else if (typeof agentApi.startConversation === 'function') {
        await agentApi.startConversation(msg, `Video Annotations: ${meta.name}`);
      }
      showToast(openItems.length > 0 ? t('sentToAI', openItems.length) : t('approvedSent', 'AI'));
    } else if (
      body.delivered &&
      ['codex_auto_send', 'claude_auto_send', 'cursor_auto_send', 'vscode_auto_send', 'windsurf_auto_send'].includes(
        body.delivery_mode
      )
    ) {
      const host = body.delivery_host || hostTarget?.host || 'AI';
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(msg).catch(() => {});
      }
      showToast(openItems.length > 0 ? t('sentAutoCodex', host, openItems.length) : t('approvedSent', host));
    } else if (
      body.delivered &&
      ['codex_deeplink', 'claude_composer', 'cursor_composer', 'vscode_composer', 'windsurf_composer'].includes(
        body.delivery_mode
      )
    ) {
      const isAppComposer = body.delivery_mode !== 'codex_deeplink';
      const host = body.delivery_host || hostTarget?.host || 'AI';
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(msg).catch(() => {});
      }
      if (body.auto_send_permission_needed) {
        if (!accessibilitySettingsPrompted) {
          accessibilitySettingsPrompted = true;
          apiFetch('/api/open-accessibility-settings', { method: 'POST', body: '{}' }).catch(() => {});
        }
        showToast(
          t(isAppComposer ? 'sentClaudePermNeeded' : 'sentAutoPermNeeded', host, openItems.length || resolvedTotal),
          6500
        );
      } else {
        showToast(openItems.length > 0 ? t('sentToComposer', host, openItems.length) : t('approvedSent', host));
      }
    } else if (body.delivered) {
      const host = body.delivery_host || 'AI';
      syncAiWaiter({ active: false, host: '' });
      showToast(openItems.length > 0 ? t('sentToHost', host, openItems.length) : t('sentHostDone', host));
    } else if (!finishOnly || body.activated_host) {
      let copied = false;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(msg);
          copied = true;
        } catch {}
      }
      if (!copied) {
        const ta = document.createElement('textarea');
        ta.value = msg;
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px;';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch {}
        ta.remove();
      }
      showToast(
        body.activated_host
          ? t('copiedFocusedFallback', body.activated_host)
          : hostTarget && hostTarget.host === 'Claude'
            ? t('savedForClaudeHook', openItems.length)
            : t('copiedToAI', openItems.length),
        body.activated_host ? 5500 : 3500
      );
    }
  } catch {
    showToast(t('sendFailed'));
  } finally {
    renderComments();
  }
}

// ── Single-Roundtrip Session Activation & Waveform Fetch ────────────
async function fetchColdWaveform(sid) {
  if (waveformAbort) waveformAbort.abort();
  const ctrl = new AbortController();
  waveformAbort = ctrl;
  try {
    const res = await apiFetch(`/api/session-waveform?sid=${encodeURIComponent(sid)}`, {
      signal: ctrl.signal,
      timeoutMs: 45000,
    });
    if (!res.ok || sid !== sessionId) return;
    const data = await res.json();
    if (sid !== sessionId || data.aborted) return;
    waveformPeaks = Array.isArray(data.peaks) ? data.peaks : [];
    waveformCeilingRatio = Number(data.ceiling_ratio) || 0;
    drawWaveform(true);
  } catch {} finally {
    if (waveformAbort === ctrl) waveformAbort = null;
  }
}

async function activateSession({
  sid = '',
  videoPath = '',
  forCompare = false,
  forceReload = false,
  restoreTime = null,
} = {}) {
  if (forCompare) {
    const myCmpSeq = ++compareSeq;
    try {
      const res = await apiFetch('/api/activate', {
        method: 'POST',
        body: JSON.stringify({ video_path: videoPath, forCompare: true }),
      });
      if (myCmpSeq !== compareSeq) return false;
      const data = await res.json();
      if (myCmpSeq !== compareSeq) return false;
      if (!res.ok || data.error) {
        if (data.ffmpeg_status) handleFfmpegStatus(data.ffmpeg_status, { forceShow: data.code === 'FFMPEG_NOT_INSTALLED' });
        showToast(data.error || t('openCompareFail'));
        return false;
      }
      activateCompareVideo(data.session_id, data.meta?.name || 'B', data.meta || {});
      showToast(t('compareBToast', data.meta?.name || 'B'));
      return true;
    } catch {
      if (myCmpSeq !== compareSeq) return false;
      showToast(t('openCompareFail'));
      return false;
    }
  }

  if (activateAbort) activateAbort.abort();
  if (waveformAbort) { waveformAbort.abort(); waveformAbort = null; }
  if (cmp.sid) exitCompareMode();
  resetPlayerStream(player);

  const ctrl = new AbortController();
  activateAbort = ctrl;
  const mySeq = ++activateSeq;
  lastActivateStatus = 0;

  let res;
  try {
    res = await apiFetch('/api/activate', {
      method: 'POST',
      body: JSON.stringify({
        sid,
        video_path: videoPath,
        conversationId: getCurrentConvId(),
        forceReload,
      }),
      signal: ctrl.signal,
      timeoutMs: 12000,
    });
  } catch (err) {
    if (mySeq !== activateSeq) return false;
    setLiveDot('offline');
    return false;
  } finally {
    if (activateAbort === ctrl) activateAbort = null;
  }

  if (mySeq !== activateSeq) return false;
  lastActivateStatus = res.status;
  if (res.status === 401) {
    setLiveDot('offline');
    showToast(t('tokenExpired'));
    return false;
  }
  const data = await res.json();
  if (mySeq !== activateSeq) return false;
  if (!res.ok || data.error) {
    if (data.ffmpeg_status) handleFfmpegStatus(data.ffmpeg_status, { forceShow: data.code === 'FFMPEG_NOT_INSTALLED' });
    if (data.code === 'FFMPEG_NOT_INSTALLED') {
      setPendingFfmpegActivate({ sid, videoPath, forceReload: true, restoreTime });
    }
    showToast(data.error || t('loadFail'));
    return false;
  }
  setPendingFfmpegActivate(null);

  sessionsList = Array.isArray(data.sessions) ? data.sessions : [];
  if (data.ai_waiter) syncAiWaiter(data.ai_waiter);
  if (data.host_target) syncHostTarget(data.host_target);
  if (typeof data.target_session_seq === 'number' && data.target_session_seq > lastTargetSessionSeq) {
    lastTargetSessionSeq = data.target_session_seq;
  }
  lastKnownRev = data.rev || '';
  pendingHotReloadStamp = '';
  handleFfmpegStatus(data.ffmpeg_status);

  if (!data.session_id || !data.meta) {
    sessionId = null;
    annotations = [];
    syncServerBaseStates(annotations);
    parentReview = null;
    prevSnapshot = null;
    activeParentAnnId = null;
    waveformPeaks = [];
    waveformCeilingRatio = 0;
    clearUndoHistory();
    resetTimelineView();
    drawWaveform(true);
    renderAll();
    startRevSyncLoop();
    return true;
  }

  const switchedSession = data.session_id !== sessionId;
  sessionId = data.session_id;
  meta = data.meta;
  sidecarCorruptMsg = data.corrupt_error || '';
  annotations = Array.isArray(data.annotations_doc?.annotations) ? data.annotations_doc.annotations : [];
  syncServerBaseStates(annotations);
  parentReview = data.parent_review || null;
  prevSnapshot = data.prev_snapshot || null;
  activeParentAnnId = null;
  activeId = null;
  mediaAutoRetryKey = '';
  if (switchedSession) {
    qcReport = null;
    qcSid = null;
    qcPanelOpen = false;
    clearDraftRefImage();
    clearUndoHistory();
    resetTimelineView();
  }
  renderQcUI();
  cancelEdit();
  document.title = `${meta.name} — Video Annotator`;

  attachVideoMedia(player, sessionId, meta, {
    slot: 'main',
    restoreTime,
    forceBust: forceReload ? Date.now() : 0,
  });

  if (data.waveform && Array.isArray(data.waveform.peaks)) {
    waveformPeaks = data.waveform.peaks;
    waveformCeilingRatio = Number(data.waveform.ceiling_ratio) || 0;
    drawWaveform(true);
  } else {
    waveformPeaks = [];
    waveformCeilingRatio = 0;
    drawWaveform(true);
    fetchColdWaveform(sessionId);
  }

  setLiveDot('ok');
  renderAll();
  startRevSyncLoop();
  return true;
}

// ── Self-Healing ↻ Refresh ──────────────────────────────────────────
function captureDraft() {
  return {
    draftText: commentInput.value || '',
    draftBox: draftBox ? { ...draftBox } : null,
    draftBoxFrame,
    draftArrow: draftArrow ? { ...draftArrow } : null,
    draftArrowFrame,
    spanStart,
    spanEnd,
  };
}

function restoreDraft(d) {
  if (!d || !(d.draftText || d.draftBox || d.draftArrow || d.spanStart !== null)) return;
  commentInput.value = d.draftText;
  draftBox = d.draftBox; draftBoxFrame = d.draftBoxFrame;
  draftArrow = d.draftArrow; draftArrowFrame = d.draftArrowFrame;
  spanStart = d.spanStart; spanEnd = d.spanEnd;
  updateComposerControls();
  drawOverlay(true);
}

async function recoverWorkbench() {
  btnRefresh.classList.add('spinning');
  closePicker();
  shortcutsBackdrop.classList.remove('open');

  const rawTime = Number(player.currentTime || 0);
  const dur = Number(player.duration || meta.duration || 0);
  const wasAtEndOrErrored = Boolean(player.ended || player.error || (dur > 0 && rawTime >= Math.max(0, dur - 0.5)));
  const sidSnap = sessionId || '';
  const timeSnap = wasAtEndOrErrored ? 0 : rawTime;
  const draftSnap = captureDraft();

  try {
    let ok = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      ok = await activateSession({
        sid: sidSnap,
        forceReload: true,
        restoreTime: timeSnap,
      });
      if (ok || lastActivateStatus === 401) break;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
    restoreDraft(draftSnap);
    if (ok) {
      showToast(t('refreshed'));
    } else if (lastActivateStatus !== 401) {
      setLiveDot('offline');
      showToast(t('offlineMsg'));
    }
  } catch {
    setLiveDot('offline');
    showToast(t('refreshErr'));
  } finally {
    btnRefresh.classList.remove('spinning');
  }
}

btnRefresh.onclick = recoverWorkbench;

sessionSelect.onchange = async () => {
  const next = sessionSelect.value;
  if (!next || next === sessionId) return;
  if (hasDirtyDraft() && !window.confirm(t('confirmSwitch'))) {
    sessionSelect.value = sessionId || '';
    return;
  }
  await activateSession({ sid: next });
};

// ── Lightweight /api/rev External Sync Loop ─────────────────────────
async function checkExternalRev() {
  if (revCheckInFlight || document.hidden || persistInFlight || persistPending || activateAbort || editingId !== null) {
    return;
  }
  revCheckInFlight = true;
  const sidAtStart = sessionId;
  try {
    const activeConv = getCurrentConvId();
    const qs = `?sid=${encodeURIComponent(sidAtStart || '')}&conversationId=${encodeURIComponent(activeConv)}`;
    const res = await apiFetch(`/api/rev${qs}`, { timeoutMs: 3000 });
    if (sessionId !== sidAtStart || activateAbort) return;
    if (res.status === 401) { setLiveDot('offline'); return; }
    if (!res.ok) return;
    const st = await res.json();
    if (sessionId !== sidAtStart || activateAbort) return;
    setLiveDot('ok');
    if (st.ai_waiter) syncAiWaiter(st.ai_waiter);
    if (st.host_target) syncHostTarget(st.host_target);
    if (
      !sidecarMode &&
      st.target_session_id &&
      typeof st.target_session_seq === 'number' &&
      st.target_session_seq > lastTargetSessionSeq &&
      !hasDirtyDraft()
    ) {
      lastTargetSessionSeq = st.target_session_seq;
      if (st.target_session_id !== sidAtStart) {
        closePicker();
        await activateSession({ sid: st.target_session_id });
        return;
      }
    }
    if (!lastKnownRev) { lastKnownRev = st.rev || ''; return; }
    if (st.rev === lastKnownRev) return;

    // In-place video re-render detected on disk -> wait for 2 consecutive identical stamps so half-written MP4s settle
    const localVideoStamp = meta?.size_bytes ? `${meta.size_bytes}:${Math.trunc(meta.mtime_ms || 0)}` : '';
    if (sidAtStart && st.video_stamp && localVideoStamp && st.video_stamp !== localVideoStamp && !hasDirtyDraft()) {
      if (pendingHotReloadStamp !== st.video_stamp) {
        pendingHotReloadStamp = st.video_stamp;
        return;
      }
      pendingHotReloadStamp = '';
      await activateSession({ sid: sidAtStart, forceReload: true, restoreTime: player.currentTime || 0 });
      showToast(t('hotReloadedToast'));
      return;
    }
    pendingHotReloadStamp = '';
    if (activeConv && st.conversation_session_id && st.conversation_session_id !== sidAtStart && !hasDirtyDraft()) {
      closePicker();
      await activateSession({ sid: st.conversation_session_id });
      return;
    }
    lastKnownRev = st.rev || '';
    if (sidAtStart) {
      const prevResolved = annotations.filter((a) => a.status === 'resolved').length;
      const prevReview = annotations.filter((a) => a.status === 'needs_review').length;
      const [sessRes, annRes] = await Promise.all([
        apiFetch(`/api/sessions?conversationId=${encodeURIComponent(activeConv)}`, { timeoutMs: 3000 }),
        apiFetch(`/api/session-annotations?sid=${encodeURIComponent(sidAtStart)}`, { timeoutMs: 3000 }),
      ]);
      if (sessionId !== sidAtStart || activateAbort) return;
      if (sessRes.ok) {
        const sData = await sessRes.json();
        if (sessionId !== sidAtStart || activateAbort) return;
        sessionsList = Array.isArray(sData.sessions) ? sData.sessions : sessionsList;
      }
      if (annRes.ok) {
        const doc = await annRes.json();
        if (sessionId !== sidAtStart || activateAbort) return;
        annotations = Array.isArray(doc.annotations) ? doc.annotations : [];
        syncServerBaseStates(annotations);
        if ('parent_review' in doc) parentReview = doc.parent_review || null;
        if ('prev_snapshot' in doc) prevSnapshot = doc.prev_snapshot || null;
        const nowResolved = annotations.filter((a) => a.status === 'resolved').length;
        const nowReview = annotations.filter((a) => a.status === 'needs_review').length;
        renderAll();
        if (nowReview > prevReview) {
          showToast(t('aiReviewToast', nowReview - prevReview));
        } else if (nowResolved > prevResolved) {
          showToast(t('aiResolvedToast', nowResolved - prevResolved));
        }
      }
    }
  } catch {} finally {
    revCheckInFlight = false;
  }
}

function startRevSyncLoop() {
  if (revPollTimer !== null) return;
  revPollTimer = setInterval(checkExternalRev, 2500);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    checkExternalRev();
  }
});

// ── Composer Controls & Shortcuts Modal ─────────────────────────────
document.getElementById('filterTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  filterMode = btn.dataset.filter;
  document.querySelectorAll('#filterTabs button').forEach((b) => b.classList.toggle('active', b === btn));
  renderComments();
});

async function uploadReferenceFile(file) {
  if (!file || !sessionId) return;
  if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type || '')) {
    showToast(t('refUploadFail', 'PNG / JPEG / WebP only'));
    return;
  }
  if (file.size > 4 * 1024 * 1024) {
    showToast(t('refUploadFail', 'Max 4 MiB'));
    return;
  }
  const dataUrl = await new Promise((resolveData, rejectData) => {
    const reader = new FileReader();
    reader.onload = () => resolveData(String(reader.result || ''));
    reader.onerror = () => rejectData(new Error('read failed'));
    reader.readAsDataURL(file);
  });
  try {
    const res = await apiFetch('/api/upload-ref-image', {
      method: 'POST',
      timeoutMs: 15000,
      body: JSON.stringify({ sid: sessionId, data_url: dataUrl, filename: file.name || 'ref.png' }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    pushUndo();
    draftRefImage = body.ref_image;
    draftRefPreviewUrl = body.preview_url || dataUrl;
    renderRefPreview();
    updateComposerControls();
    showToast(t('refUploaded', body.file_name || file.name || 'image'));
  } catch (err) {
    showToast(t('refUploadFail', err?.message || String(err)));
  }
}

btnQc.onclick = () => runVideoQc(false);
btnGridMode.onclick = cycleGridMode;
btnToolBox.onclick = () => { drawTool = 'box'; updateComposerControls(); drawOverlay(true); };
btnToolMove.onclick = () => { drawTool = 'move'; updateComposerControls(); drawOverlay(true); };
btnToolArrow.onclick = () => { drawTool = 'arrow'; updateComposerControls(); drawOverlay(true); };
btnToolPen.onclick = () => { drawTool = 'pen'; updateComposerControls(); drawOverlay(true); };
btnToolEye.onclick = () => { drawTool = 'eyedropper'; updateComposerControls(); drawOverlay(true); };
btnRefAttach.onclick = () => { if (!btnRefAttach.disabled) refFileInput.click(); };
refFileInput.addEventListener('change', async () => {
  const f = refFileInput.files && refFileInput.files[0];
  refFileInput.value = '';
  if (f) await uploadReferenceFile(f);
});
btnRemoveRef.onclick = () => {
  if (draftRefImage) pushUndo();
  clearDraftRefImage();
  updateComposerControls();
};
commentInput.addEventListener('paste', async (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const imgItem = items.find((it) => it.kind === 'file' && /^image\/(png|jpeg|jpg|webp)$/i.test(it.type || ''));
  if (!imgItem) return;
  const f = imgItem.getAsFile();
  if (!f) return;
  e.preventDefault();
  await uploadReferenceFile(f);
});
btnSpanToggle.onclick = () => {
  const tNow = player.currentTime || 0;
  if (spanStart === null) { spanStart = tNow; spanEnd = null; }
  else if (spanEnd === null) {
    if (tNow <= spanStart) { spanEnd = spanStart; spanStart = tNow; }
    else spanEnd = tNow;
  } else { spanStart = null; spanEnd = null; clearStaleDraftOnNavigate(); }
  updateComposerControls();
  updateTimelineVisual();
};
btnClearSelection.onclick = () => {
  if (hasAnyDraftShape()) pushUndo();
  clearShapes();
  updateComposerControls();
  drawOverlay(true);
};
btnCancelEdit.onclick = cancelEdit;
btnSubmit.onclick = submitComment;
btnSendToAI.onclick = sendBatchToAI;

function closeExportMenu() {
  exportMenu.classList.remove('open');
  btnExport.setAttribute('aria-expanded', 'false');
}

function closeSendModeMenu() {
  if (!sendModeMenu) return;
  sendModeMenu.classList.remove('open');
  btnSendModeCaret?.setAttribute('aria-expanded', 'false');
}

async function runExport(format) {
  closeExportMenu();
  if (exportInFlight || !sessionId || !annotations.length) return;
  exportInFlight = true;
  renderComments();
  try {
    const saved = await persistAnnotations();
    if (!saved) throw new Error(t('saveFailed'));
    const res = await apiFetch('/api/export', {
      method: 'POST',
      timeoutMs: format === 'burned_mp4' ? 300000 : 15000,
      body: JSON.stringify({ sid: sessionId, format }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    const outPath = String(body.output_path || '');
    const fileName = outPath.split(/[\\/]/).pop() || outPath;
    if (outPath && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(outPath).catch(() => {});
    }
    showToast(t('exportDone', fileName));
  } catch (err) {
    showToast(t('exportFail', err?.message || String(err)));
  } finally {
    exportInFlight = false;
    renderComments();
  }
}

btnExport.onclick = (e) => {
  e.stopPropagation();
  if (btnExport.disabled) return;
  closeSendModeMenu();
  const open = !exportMenu.classList.contains('open');
  exportMenu.classList.toggle('open', open);
  btnExport.setAttribute('aria-expanded', open ? 'true' : 'false');
};
exportMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-export]');
  if (!btn) return;
  runExport(btn.dataset.export);
});
btnSendModeCaret.onclick = (e) => {
  e.stopPropagation();
  closeExportMenu();
  const open = !sendModeMenu.classList.contains('open');
  sendModeMenu.classList.toggle('open', open);
  btnSendModeCaret.setAttribute('aria-expanded', open ? 'true' : 'false');
};
sendModeMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-codex-mode]');
  if (!btn) return;
  const host = hostTarget?.host || 'Codex';
  const next = btn.dataset.codexMode === 'auto_send' ? 'auto_send' : 'prefill';
  setActiveHostSendMode(host, next);
  closeSendModeMenu();
  updateSendButtonUI();
  showToast(next === 'auto_send' ? t('codexModeSwitchedAuto', host) : t('codexModeSwitchedPrefill', host));
});
document.addEventListener('click', (e) => {
  if (exportMenu.classList.contains('open') && !exportWrap.contains(e.target)) closeExportMenu();
  if (sendModeMenu.classList.contains('open') && !sendWrap.contains(e.target)) closeSendModeMenu();
});
commentInput.addEventListener('input', updateComposerControls);
commentInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submitComment(); }
});

function renderShortcutsModal() {
  shortcutsTitleText.textContent = t('shortcutsTitle');
  btnToggleLang.textContent = t('langToggleLabel');
  btnToggleSingleKeys.textContent = singleKeyShortcutsEnabled ? t('singleKeysOn') : t('singleKeysOff');
  btnCloseShortcuts.textContent = t('close');
  shortcutsGrid.replaceChildren();
  for (const [keys, desc] of t('shortcuts')) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';
    const k = document.createElement('span'); k.className = 'shortcut-keys'; k.textContent = keys;
    const d = document.createElement('span'); d.textContent = desc;
    row.append(k, d);
    shortcutsGrid.appendChild(row);
  }
}

function applyLanguage() {
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  openPickerLabel.textContent = t('open');
  btnOpenPicker.title = t('openTitle');
  compareBtnLabel.textContent = cmp.sid ? t('comparing') : t('compare');
  btnCompare.title = t('compareTitle');
  refreshBtnLabel.textContent = t('refresh');
  btnRefresh.title = t('refreshTitle');
  exportBtnLabel.textContent = exportInFlight ? t('exporting') : t('export');
  btnExport.title = t('exportTitle');
  exportMenu.querySelector('button[data-export="markdown"]').textContent = t('exportMd');
  exportMenu.querySelector('button[data-export="srt"]').textContent = t('exportSrt');
  exportMenu.querySelector('button[data-export="edl"]').textContent = t('exportEdl');
  exportMenu.querySelector('button[data-export="fcpxml"]').textContent = t('exportFcpxml');
  exportMenu.querySelector('button[data-export="burned_mp4"]').textContent = t('exportMp4');
  btnShortcuts.title = t('shortcutsBtnTitle');
  updateSendButtonUI();
  compareTagA.textContent = t('compareA');
  if (cmp.sid) compareTagB.textContent = t('compareB', cmp.name);
  btnCompareDiff.title = t('compareDiffTitle');
  btnOffsetMinus.title = t('compareOffsetMinusTitle');
  btnOffsetPlus.title = t('compareOffsetPlusTitle');
  btnOffsetReset.title = t('compareOffsetResetTitle');
  btnExitCompare.title = t('exitCompareTitle');
  btnLoopRange.title = t('loopRangeTitle');
  document.getElementById('btnPrevFrame').title = t('prevFrameTitle');
  document.getElementById('btnPlay').title = t('playPauseTitle');
  document.getElementById('btnNextFrame').title = t('nextFrameTitle');
  timeNow.title = t('timeJumpTitle');
  frameNow.title = t('frameJumpTitle');
  btnZoomCycle.title = t('zoomTitle');
  btnSpeedCycle.title = t('speedTitle');
  btnToolBox.textContent = t('toolBox');
  btnToolBox.title = t('toolBoxTitle');
  btnToolMove.textContent = t('toolMove');
  btnToolMove.title = t('toolMoveTitle');
  btnToolArrow.textContent = t('toolArrow');
  btnToolArrow.title = t('toolArrowTitle');
  btnToolPen.textContent = t('toolPen');
  btnToolPen.title = t('toolPenTitle');
  btnToolEye.textContent = t('toolEye');
  btnToolEye.title = t('toolEyeTitle');
  updateGridButtonUI();
  btnRefAttach.title = t('refAttachTitle');
  renderQcUI();
  btnSpanToggle.title = t('spanTitle');
  commentInput.placeholder = t('commentPlaceholder');
  composerHint.innerHTML = t('composerHintHtml');
  btnCancelEdit.textContent = t('cancel');
  submitLabel.textContent = editingId ? t('saveEdit') : t('addComment');
  railTitleText.textContent = t('annotationsTitle');
  document.querySelector('#filterTabs button[data-filter="all"]').textContent = t('filterAll');
  document.querySelector('#filterTabs button[data-filter="open"]').textContent = t('filterOpen');
  document.querySelector('#filterTabs button[data-filter="needs_review"]').textContent = t('filterReview');
  document.querySelector('#filterTabs button[data-filter="resolved"]').textContent = t('filterResolved');
  browseNativeLabel.textContent = isFinderBusy() ? t('cancelDialog') : t('nativeDialog');
  btnClosePicker.textContent = t('close');
  tabRecentVideos.textContent = t('recentVideos');
  tabBrowseFolders.textContent = t('browseFolders');
  pickerPathInput.placeholder = t('pathPlaceholder');
  btnLoadPath.textContent = t('open');
  renderShortcutsModal();
  renderFfmpegBanner();
  lastText.frame = '';
  lastOverlayKey = '';
  renderAll();
}

btnShortcuts.onclick = () => { renderShortcutsModal(); shortcutsBackdrop.classList.toggle('open'); };
btnCloseShortcuts.onclick = () => shortcutsBackdrop.classList.remove('open');
shortcutsBackdrop.addEventListener('click', (e) => { if (e.target === shortcutsBackdrop) shortcutsBackdrop.classList.remove('open'); });
btnToggleLang.onclick = () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('va_lang', lang); } catch {}
  applyLanguage();
  showToast(t('langSwitched'));
};
btnToggleSingleKeys.onclick = () => {
  singleKeyShortcutsEnabled = !singleKeyShortcutsEnabled;
  try { localStorage.setItem('va_single_keys', singleKeyShortcutsEnabled ? '1' : '0'); } catch {}
  renderShortcutsModal();
  showToast(singleKeyShortcutsEnabled ? t('singleKeysOn') : t('singleKeysOff'));
};

function handleEscapeAction() {
  if (jumpMode !== null) { closeJumpInput(); return true; }
  if (shortcutsBackdrop.classList.contains('open')) { shortcutsBackdrop.classList.remove('open'); return true; }
  if (exportMenu.classList.contains('open')) { closeExportMenu(); return true; }
  if (sendModeMenu.classList.contains('open')) { closeSendModeMenu(); return true; }
  if (pickerBackdrop.classList.contains('open')) {
    closePicker();
    return true;
  }
  if (boxDragging) {
    boxDragging = false;
    dragUndoSnap = null;
    if (dragPointerId !== null) {
      try { overlay.releasePointerCapture(dragPointerId); } catch {}
      dragPointerId = null;
    }
    clearShapes();
    updateComposerControls(); drawOverlay(true);
    showToast(t('escCancelDrag'));
    return true;
  }
  if (hasAnyDraftShape() || spanStart !== null || spanEnd !== null) {
    pushUndo();
    clearShapes();
    spanStart = null; spanEnd = null;
    updateComposerControls(); lastOverlayKey = ''; updateTimelineVisual();
    showToast(t('escClearSel'));
    return true;
  }
  if (editingId !== null) { cancelEdit(); return true; }
  if (document.activeElement === commentInput) { commentInput.blur(); return true; }
  if (cmp.sid !== null) { exitCompareMode(); return true; }
  return false;
}

window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (handleEscapeAction()) { e.preventDefault(); e.stopPropagation(); }
    return;
  }
  const tag = document.activeElement?.tagName || '';
  const isTyping = ['TEXTAREA', 'INPUT', 'SELECT'].includes(tag) || Boolean(document.activeElement?.isContentEditable);

  // Cmd/Ctrl+Z (Undo) and Cmd/Ctrl+Shift+Z / Ctrl+Y (Redo) outside text inputs
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !isTyping &&
      !pickerBackdrop.classList.contains('open') && !shortcutsBackdrop.classList.contains('open')) {
    const kl = e.key.toLowerCase();
    if (kl === 'z' && !e.shiftKey) {
      if (performUndo()) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if ((kl === 'z' && e.shiftKey) || (kl === 'y' && e.ctrlKey)) {
      if (performRedo()) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
  }

  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTyping) return;
  if (pickerBackdrop.classList.contains('open')) return;

  if (e.key === '?' || e.key === '？') {
    e.preventDefault();
    renderShortcutsModal();
    shortcutsBackdrop.classList.toggle('open');
    return;
  }
  if (
    shortcutsBackdrop.classList.contains('open') ||
    exportMenu.classList.contains('open') ||
    sendModeMenu.classList.contains('open') ||
    !singleKeyShortcutsEnabled
  ) return;

  if (e.shiftKey && e.key.toLowerCase() === 'r') { e.preventDefault(); recoverWorkbench(); return; }
  if (e.shiftKey && e.key.toLowerCase() === 'g') { e.preventDefault(); cycleGridMode(); return; }
  if (e.code === 'Space') {
    if (tag === 'BUTTON') return;
    e.preventDefault(); togglePlayPause(); return;
  }
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepFrame(e.shiftKey ? -5 : -1); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); stepFrame(e.shiftKey ? 5 : 1); return; }
  if (e.key === 'Home') { e.preventDefault(); seekToFrame(0); return; }
  if (e.key === 'End') { e.preventDefault(); seekToFrame(Math.floor((player.duration || meta.duration || 1) * (meta.fps || 30))); return; }
  if (e.key === ',' || e.key === '，') { e.preventDefault(); stepFrame(-1); return; }
  if (e.key === '.' || e.key === '。') { e.preventDefault(); stepFrame(1); return; }
  if (e.key === '[' || e.key === '【' || e.key === '{') { e.preventDefault(); if (e.shiftKey) jumpSceneRelative(-1); else jumpAnnotationRelative(-1); return; }
  if (e.key === ']' || e.key === '】' || e.key === '}') { e.preventDefault(); if (e.shiftKey) jumpSceneRelative(1); else jumpAnnotationRelative(1); return; }
  if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomByFactorAroundPlayhead(1.5); return; }
  if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomByFactorAroundPlayhead(1 / 1.5); return; }
  if (e.key === '\\') { e.preventDefault(); setTimelineZoom(1, null, 0.5, true, false); return; }

  if (e.shiftKey) return;
  const k = e.key.toLowerCase();
  if (k === 'k') {
    e.preventDefault(); player.pause();
    if (player.playbackRate > 2) setPlaybackSpeed(selectedBaseRate, false);
  } else if (k === 'l') {
    e.preventDefault();
    if (player.paused || player.ended) {
      if (player.ended) { try { player.currentTime = 0; } catch {} }
      setPlaybackSpeed(selectedBaseRate, false);
      player.play().catch(() => syncTransportUI());
    } else {
      const cur = player.playbackRate || 1;
      const next = cur < 1.05 ? 1.5 : cur < 1.6 ? 2 : cur < 2.5 ? 4 : 1;
      setPlaybackSpeed(next, false);
      showToast(t('speedToast', next));
    }
  } else if (k === 'j') {
    e.preventDefault(); stepSeconds(-1);
  } else if (k === 'i') {
    e.preventDefault(); player.pause();
    const tNow = player.currentTime || 0;
    spanStart = tNow;
    if (spanEnd !== null && spanEnd <= tNow) spanEnd = null;
    updateComposerControls(); updateTimelineVisual();
    showToast(t('inPoint', fmtTime(tNow)));
  } else if (k === 'o') {
    e.preventDefault(); player.pause();
    const tNow = player.currentTime || 0;
    const fps = meta.fps || 30;
    if (spanStart === null) { spanStart = Math.max(0, tNow - 1 / fps); spanEnd = tNow; }
    else if (tNow < spanStart) { spanEnd = spanStart; spanStart = tNow; }
    else spanEnd = Math.max(spanStart + 1 / fps, tNow);
    updateComposerControls(); updateTimelineVisual();
    showToast(t('outPoint', fmtTime(spanEnd)));
  } else if (k === 'x') {
    e.preventDefault();
    if (spanStart !== null || spanEnd !== null) pushUndo();
    spanStart = null; spanEnd = null;
    updateComposerControls(); updateTimelineVisual();
    showToast(t('spanCleared'));
  } else if (k === 'm') {
    e.preventDefault(); player.pause(); commentInput.focus();
  } else if (k === 'b') {
    e.preventDefault(); drawTool = 'box'; updateComposerControls(); showToast(t('toolBoxToast'));
  } else if (k === 'g') {
    e.preventDefault(); drawTool = 'move'; updateComposerControls(); showToast(t('toolMoveToast'));
  } else if (k === 'a') {
    e.preventDefault(); drawTool = 'arrow'; updateComposerControls(); showToast(t('toolArrowToast'));
  } else if (k === 'p') {
    e.preventDefault(); drawTool = 'pen'; updateComposerControls(); showToast(t('toolPenToast'));
  } else if (k === 'e') {
    e.preventDefault(); drawTool = 'eyedropper'; updateComposerControls(); showToast(t('toolEyeToast'));
  } else if (k === 'c') {
    e.preventDefault(); toggleComparePeek();
  }
});

const stageObserver = new ResizeObserver(() => { resizeCanvas(); updateTimelineVisual(); });
stageObserver.observe(viewport);
stageObserver.observe(timeline);

// ── Antigravity Dynamic Conversation Context Sync ───────────────────
if (sidecarMode && window.sidecar) {
  const handleConvUpdate = (next) => {
    const id = typeof next === 'string' ? next.trim() : String(next?.conversationId || '').trim();
    if (id && id !== currentConvId) {
      currentConvId = id;
      lastKnownRev = '';
      checkForUpdates();
    }
  };
  if (typeof window.sidecar.onConversationChange === 'function') {
    try { window.sidecar.onConversationChange(handleConvUpdate); } catch {}
  }
  if (typeof window.sidecar.onContextChange === 'function') {
    try { window.sidecar.onContextChange(handleConvUpdate); } catch {}
  }
}

// ── Boot ────────────────────────────────────────────────────────────
async function boot() {
  applyLanguage();
  fitVideoFrame();
  refreshLayoutCache();
  const qs = new URLSearchParams(window.location.search);
  const requestedSid = qs.get('sid') || qs.get('session') || '';
  await activateSession({ sid: requestedSid });
  if (!sessionId) openVideoPicker('main');
}

window.__va = { activateSession, cmp };

boot();
