/**
 * Video Annotator Workbench — main browser entrypoint (zero-build native ES module).
 */
import { detectInitialLang, createTranslator } from './i18n.js';
import { fmtTime } from './timeline_math.js';
import { $, sidecarMode, apiFetch } from './api.js';
import { createMediaStreamController } from './media_stream.js';
import { createCanvasDrawer } from './canvas_draw.js';
import { createFfmpegBannerController } from './ffmpeg_banner.js';
import { createPickerController } from './picker.js';
import { createCompareController } from './compare.js';
import { createTimelineController } from './timeline_ui.js';
import { createCanvasEditorController } from './canvas_editor.js';
import { createAnnotationsController } from './annotations_ui.js';
import { createQcController } from './qc_panel.js';

let lang = detectInitialLang();
const t = createTranslator(() => lang);

// ── DOM References ──────────────────────────────────────────────────
const dom = {
  // Viewport & A/B Compare
  player: $('player'),
  comparePlayer: $('comparePlayer'),
  compareHud: $('compareHud'),
  compareDivider: $('compareDivider'),
  compareTagA: $('compareTagA'),
  compareTagB: $('compareTagB'),
  btnExitCompare: $('btnExitCompare'),
  btnCompareDiff: $('btnCompareDiff'),
  btnOffsetMinus: $('btnOffsetMinus'),
  btnOffsetReset: $('btnOffsetReset'),
  btnOffsetPlus: $('btnOffsetPlus'),
  viewport: $('viewport'),
  videoFrame: $('videoFrame'),
  overlay: $('overlay'),
  ctx: $('overlay').getContext('2d'),
  // Timeline, Waveform & Transport
  waveformCanvas: $('waveformCanvas'),
  wfCtx: $('waveformCanvas').getContext('2d'),
  transportPanel: $('transportPanel'),
  timeline: $('timeline'),
  tlRangeStart: $('tlRangeStart'),
  tlRangeEnd: $('tlRangeEnd'),
  zoombar: $('zoombar'),
  zoombarMarks: $('zoombarMarks'),
  zbCtx: $('zoombarMarks').getContext('2d'),
  zoombarThumb: $('zoombarThumb'),
  trackFill: $('trackFill'),
  trackRange: $('trackRange'),
  pinsLayer: $('pinsLayer'),
  playhead: $('playhead'),
  iconPlay: $('iconPlay'),
  iconPause: $('iconPause'),
  timeNow: $('timeNow'),
  jumpInput: $('jumpInput'),
  timeTotal: $('timeTotal'),
  frameNow: $('frameNow'),
  btnZoomCycle: $('btnZoomCycle'),
  btnLoopRange: $('btnLoopRange'),
  btnSpeedCycle: $('btnSpeedCycle'),
  // Header, Export & Banners
  liveDot: $('liveDot'),
  sessionSelect: $('sessionSelect'),
  btnOpenPicker: $('btnOpenPicker'),
  openPickerLabel: $('openPickerLabel'),
  btnCompare: $('btnCompare'),
  compareBtnLabel: $('compareBtnLabel'),
  btnRefresh: $('btnRefresh'),
  refreshBtnLabel: $('refreshBtnLabel'),
  exportWrap: $('exportWrap'),
  btnExport: $('btnExport'),
  exportBtnLabel: $('exportBtnLabel'),
  exportMenu: $('exportMenu'),
  btnShortcuts: $('btnShortcuts'),
  sendWrap: $('sendWrap'),
  btnSendToAI: $('btnSendToAI'),
  sendAILabel: $('sendAILabel'),
  btnSendModeCaret: $('btnSendModeCaret'),
  sendModeMenu: $('sendModeMenu'),
  codexModePrefillLabel: $('codexModePrefillLabel'),
  codexModeAutoLabel: $('codexModeAutoLabel'),
  ffmpegBanner: $('ffmpegBanner'),
  corruptBanner: $('corruptBanner'),
  parentReviewBanner: $('parentReviewBanner'),
  toastEl: $('toast'),
  // Composer & Comments Rail
  composerTc: $('composerTc'),
  btnToolBox: $('btnToolBox'),
  btnToolMove: $('btnToolMove'),
  btnToolArrow: $('btnToolArrow'),
  btnToolPen: $('btnToolPen'),
  btnToolEye: $('btnToolEye'),
  btnGridMode: $('btnGridMode'),
  btnRefAttach: $('btnRefAttach'),
  refFileInput: $('refFileInput'),
  refPreviewRow: $('refPreviewRow'),
  refPreviewThumb: $('refPreviewThumb'),
  refPreviewName: $('refPreviewName'),
  btnRemoveRef: $('btnRemoveRef'),
  btnQc: $('btnQc'),
  qcBtnLabel: $('qcBtnLabel'),
  qcPanel: $('qcPanel'),
  btnSpanToggle: $('btnSpanToggle'),
  btnClearSelection: $('btnClearSelection'),
  commentInput: $('commentInput'),
  composerHint: $('composerHint'),
  btnCancelEdit: $('btnCancelEdit'),
  btnSubmit: $('btnSubmit'),
  submitLabel: $('submitLabel'),
  railTitleText: $('railTitleText'),
  countPill: $('countPill'),
  commentsList: $('commentsList'),
  // Picker & Shortcuts Modals
  shortcutsBackdrop: $('shortcutsBackdrop'),
  shortcutsTitleText: $('shortcutsTitleText'),
  shortcutsGrid: $('shortcutsGrid'),
  btnCloseShortcuts: $('btnCloseShortcuts'),
  btnToggleLang: $('btnToggleLang'),
  btnToggleSingleKeys: $('btnToggleSingleKeys'),
  pickerBackdrop: $('pickerBackdrop'),
  pickerTitleText: $('pickerTitleText'),
  btnBrowseFinder: $('btnBrowseFinder'),
  browseNativeLabel: $('browseNativeLabel'),
  btnClosePicker: $('btnClosePicker'),
  tabRecentVideos: $('tabRecentVideos'),
  tabBrowseFolders: $('tabBrowseFolders'),
  folderShortcuts: $('folderShortcuts'),
  pickerPathInput: $('pickerPathInput'),
  btnLoadPath: $('btnLoadPath'),
  pickerSubhead: $('pickerSubhead'),
  pickerList: $('pickerList'),
  dropOverlay: $('dropOverlay'),
  dropOverlayLabel: $('dropOverlayLabel'),
};

const { player, comparePlayer, overlay, liveDot, toastEl, sessionSelect, btnRefresh, commentInput } = dom;

// ── Single-Source Reactive Application State ────────────────────────
let currentConvId =
  (window.sidecar && window.sidecar.conversationId) ||
  new URLSearchParams(window.location.search).get('conversationId') ||
  '';

function getCurrentConvId() {
  const live =
    window.sidecar && typeof window.sidecar.conversationId === 'string'
      ? window.sidecar.conversationId.trim()
      : '';
  if (live && live !== currentConvId) currentConvId = live;
  return currentConvId;
}

const state = {
  sessionId: null,
  sessionsList: [],
  annotations: [],
  serverBaseStates: {},
  meta: { name: '', fps: 30, duration: 0, width: 1920, height: 1080, size_bytes: 0, mtime_ms: 0 },
  lastKnownRev: '',
  pendingHotReloadStamp: '',
  annVersion: 0,
  sidecarCorruptMsg: '',
  parentReview: null,
  prevSnapshot: null,
  activeParentAnnId: null,
  aiWaiter: { active: false, host: '' },
  hostTarget: { host: '', thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' },
  lastTargetSessionSeq: 0,
  accessibilitySettingsPrompted: false,
  // Timeline & Waveform
  timelineZoom: 1,
  timelineViewStart: 0,
  userViewLock: false,
  lastPlayheadSec: 0,
  loopRangeEnabled: false,
  selectedBaseRate: 1.0,
  waveformPeaks: [],
  waveformCeilingRatio: 0,
  waveformDetail: null,
  waveformDetailSid: null,
  // Composer, Draft Shapes & Pointer Drag
  filterMode: 'all',
  activeId: null,
  editingId: null,
  reopenOnSubmit: false,
  drawTool: 'box',
  draftBox: null,
  draftBoxFrame: null,
  draftTargetBox: null,
  draftTargetBoxFrame: null,
  draftArrow: null,
  draftArrowFrame: null,
  draftStrokes: [],
  draftStrokesFrame: null,
  activePenStroke: null,
  draftColorSample: null,
  draftRefImage: null,
  draftRefPreviewUrl: '',
  qcReport: null,
  qcSid: null,
  qcInFlight: false,
  qcPanelOpen: false,
  gridMode: (() => {
    try {
      const v = localStorage.getItem('va.gridMode');
      return ['auto', 'fine', 'thirds', 'off'].includes(v) ? v : 'auto';
    } catch {
      return 'auto';
    }
  })(),
  hoverOverlayPt: null,
  spanStart: null,
  spanEnd: null,
  boxDragging: false,
  dragOrigin: null,
  dragPointerId: null,
  dragEditMode: null,
  dragUndoSnap: null,
  // Async & Display
  persistInFlight: false,
  persistPending: false,
  exportInFlight: false,
  lastDpr: window.devicePixelRatio || 1,
};

const transcodeSessions = new Set();
let activateSeq = 0;
let compareSeq = 0;
let lastActivateStatus = 0;
let activateAbort = null;
let revPollTimer = null;
let revCheckInFlight = false;
let mediaAutoRetryKey = '';
let rafId = null;
let toastTimer = null;

let singleKeyShortcutsEnabled = (() => {
  try {
    return localStorage.getItem('va_single_keys') !== '0';
  } catch {
    return true;
  }
})();

// ── Core UI Helpers & Frame-Accurate Transport ──────────────────────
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

let compare;
let timelineUi;
let canvasEditor;
let annotationsUi;
let qc;

const { videoControllers, disposeVideoController, attachVideoMedia } = createMediaStreamController({
  player,
  transcodeSessions,
  resetPlayerStream: (vEl) => resetPlayerStream(vEl),
  updateTimelineVisual: () => timelineUi.updateTimelineVisual(),
  showToast,
  t,
});

const drawer = createCanvasDrawer({
  ctx: dom.ctx,
  overlay,
  player,
  getMeta: () => state.meta,
  getDrawState: () => ({
    boxDragging: state.boxDragging,
    draftBox: state.draftBox,
    draftTargetBox: state.draftTargetBox,
    hoverOverlayPt: state.hoverOverlayPt,
    drawTool: state.drawTool,
    gridMode: state.gridMode,
  }),
  t,
});

const { renderFfmpegBanner, handleFfmpegStatus, setPendingActivate: setPendingFfmpegActivate } =
  createFfmpegBannerController({
    ffmpegBanner: dom.ffmpegBanner,
    showToast,
    t,
    activateSession: (opts) => activateSession(opts),
    getSessionId: () => state.sessionId,
    getCurrentTime: () => player.currentTime || 0,
  });

const { openVideoPicker, closePicker, isFinderBusy } = createPickerController({
  dom,
  t,
  showToast,
  activateSession: (opts) => activateSession(opts),
  activateCompareVideo: (sid, name, vMeta) => compare.activateCompareVideo(sid, name, vMeta),
  getCurrentConvId,
  getMeta: () => state.meta,
  nextCompareSeq: () => ++compareSeq,
  getCompareSeq: () => compareSeq,
});

compare = createCompareController({
  dom,
  state,
  t,
  showToast,
  attachVideoMedia,
  resetPlayerStream: (vEl) => resetPlayerStream(vEl),
  openVideoPicker,
  onCompareVisualChange: ({ pinsChanged = true } = {}) => {
    canvasEditor.invalidateOverlay();
    if (pinsChanged) timelineUi.renderPins();
    canvasEditor.drawOverlay(true);
  },
});
const { cmp } = compare;

timelineUi = createTimelineController({
  dom,
  state,
  cmp,
  t,
  showToast,
  currentFrameIndex: () => currentFrameIndex(),
  seekToTime: (sec, opts) => seekToTime(sec, opts),
  syncCompareTime: (force) => compare.syncCompareTime(force),
  drawOverlay: (force) => canvasEditor.drawOverlay(force),
  updateComposerControls: () => annotationsUi.updateComposerControls(),
  jumpToAnnotation: (id) => annotationsUi.jumpToAnnotation(id),
});

canvasEditor = createCanvasEditorController({
  dom,
  state,
  cmp,
  t,
  showToast,
  drawer,
  currentMediaTime: () => currentMediaTime(),
  currentFrameIndex: () => currentFrameIndex(),
  getActiveAutoDiffRegions: (tNow) => compare.getActiveAutoDiffRegions(tNow),
  resizeCanvas: () => timelineUi.resizeCanvas(),
  togglePlayPause: () => togglePlayPause(),
  captureUndoState: () => annotationsUi.captureUndoState(),
  pushUndo: (snap) => annotationsUi.pushUndo(snap),
  updateComposerControls: () => annotationsUi.updateComposerControls(),
  renderAll: () => renderAll(),
});

annotationsUi = createAnnotationsController({
  dom,
  state,
  cmp,
  t,
  getLang: () => lang,
  showToast,
  setLiveDot,
  getCurrentConvId,
  currentMediaTime: () => currentMediaTime(),
  seekToTime: (sec, opts) => seekToTime(sec, opts),
  formatMoveBadge: drawer.formatMoveBadge,
  hasAnyDraftShape: () => canvasEditor.hasAnyDraftShape(),
  clearShapes: () => canvasEditor.clearShapes(),
  clearStaleDraftOnNavigate: () => canvasEditor.clearStaleDraftOnNavigate(),
  drawOverlay: (force) => canvasEditor.drawOverlay(force),
  invalidateOverlay: () => canvasEditor.invalidateOverlay(),
  getTimelineWindow: (dur) => timelineUi.getTimelineWindow(dur),
  updateTimelineVisual: () => timelineUi.updateTimelineVisual(),
  invalidateTimelineText: (which) => timelineUi.invalidateTimelineText(which),
  activateCompareVideo: (sid, name, vMeta) => compare.activateCompareVideo(sid, name, vMeta),
  exitCompareMode: () => compare.exitCompareMode(),
  renderAll: () => renderAll(),
});

qc = createQcController({
  dom,
  state,
  t,
  showToast,
  seekToTime: (sec, opts) => seekToTime(sec, opts),
  pushUndo: (snap) => annotationsUi.pushUndo(snap),
  persistAnnotations: () => annotationsUi.persistAnnotations(),
  attachCommentChip: (item) => annotationsUi.attachCommentChip(item),
  renderAll: () => renderAll(),
  renderPins: () => timelineUi.renderPins(),
  updateComposerControls: () => annotationsUi.updateComposerControls(),
});

// ── Decoded Frame Callback & Media Transport ────────────────────────
let decodedMediaTime = null;
let pendingFrameStep = null;
let frameStepSeq = 0;

function maybeResolvePendingFrameStep(actualMediaTime) {
  const st = pendingFrameStep;
  if (!st || !player.paused) return;
  const dur = player.duration || state.meta.duration || 0;
  const fps = state.meta.fps || 30;
  const eps = 1e-4;
  const moved = st.dir > 0 ? actualMediaTime > st.fromTime + eps : actualMediaTime < st.fromTime - eps;
  if (moved || st.attempt >= 12) {
    pendingFrameStep = null;
    timelineUi.updateTimelineVisual();
    return;
  }
  const nextTarget = st.targetTime + st.dir / fps;
  if ((st.dir > 0 && dur > 0 && nextTarget >= dur - 1e-3) || (st.dir < 0 && nextTarget <= 0)) {
    pendingFrameStep = null;
    timelineUi.updateTimelineVisual();
    return;
  }
  st.attempt += 1;
  st.targetTime = nextTarget;
  decodedMediaTime = null;
  state.lastPlayheadSec = nextTarget;
  try { player.currentTime = nextTarget; } catch { pendingFrameStep = null; }
  compare.syncCompareTime(true);
  timelineUi.updateTimelineVisual();
}

if (typeof player.requestVideoFrameCallback === 'function') {
  const onDecodedFrame = (_now, frameMeta) => {
    if (frameMeta && Number.isFinite(frameMeta.mediaTime)) {
      decodedMediaTime = frameMeta.mediaTime;
      if (pendingFrameStep) {
        maybeResolvePendingFrameStep(frameMeta.mediaTime);
      } else if (player.paused) {
        timelineUi.updateTimelineVisual();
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

function currentFrameIndex() {
  return Math.floor(currentMediaTime() * (state.meta.fps || 30) + 1e-4);
}

function hasDirtyDraft() {
  return Boolean(
    commentInput.value.trim() ||
      state.draftBox ||
      state.draftArrow ||
      state.spanStart !== null ||
      state.editingId !== null
  );
}

function syncTransportUI() {
  const isPlaying = Boolean(!player.paused && !player.ended && player.readyState >= 1);
  dom.iconPlay.style.display = isPlaying ? 'none' : 'block';
  dom.iconPause.style.display = isPlaying ? 'block' : 'none';
}

function resetPlayerStream(vEl) {
  if (!vEl) return;
  disposeVideoController(vEl);
  try { vEl.pause(); } catch {}
  vEl.removeAttribute('src');
  try { vEl.load(); } catch {}
  if (vEl === player) syncTransportUI();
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
    if (player.playbackRate > 2) setPlaybackSpeed(state.selectedBaseRate, false);
    syncTransportUI();
  }
}

function setPlaybackSpeed(rate, updateBase = true) {
  player.playbackRate = rate;
  if (cmp.sid) comparePlayer.playbackRate = rate;
  if (updateBase && rate <= 2) state.selectedBaseRate = rate;
  dom.btnSpeedCycle.textContent = `${rate}×`;
}

function seekToTime(sec, { ensureVisible = false, centerView = false, keepPendingStep = false } = {}) {
  const dur = player.duration || state.meta.duration || 0;
  const clamped = dur > 0 ? Math.min(dur, Math.max(0, sec)) : Math.max(0, sec);
  if (!keepPendingStep) pendingFrameStep = null;
  decodedMediaTime = null;
  if (ensureVisible) {
    state.userViewLock = false;
    timelineUi.ensureTimeInView(clamped, dur, centerView);
  }
  state.lastPlayheadSec = clamped;
  try { player.currentTime = clamped; } catch {}
  compare.syncCompareTime(true);
  timelineUi.updateTimelineVisual();
}

function seekToFrame(frameIdx, opts = {}) {
  player.pause();
  const fps = state.meta.fps || 30;
  seekToTime((Math.max(0, frameIdx) + 0.5) / fps, { ensureVisible: true, ...opts });
}

function stepFrame(delta) {
  player.pause();
  const fps = state.meta.fps || 30;
  const dur = player.duration || state.meta.duration || 0;
  const prevDecoded = decodedMediaTime;
  const curMedia = currentMediaTime();
  const curPt = player.currentTime || 0;
  const baseSec = delta > 0 ? Math.max(curMedia, curPt) : delta < 0 ? Math.min(curMedia, curPt) : curMedia;
  const curFrame = Math.floor(baseSec * fps + 1e-4);
  const maxFrame = dur > 0 ? Math.max(0, Math.ceil(dur * fps) - 1) : curFrame + Math.max(0, delta);
  const targetFrame = Math.min(maxFrame, Math.max(0, curFrame + delta));
  const targetTime =
    dur > 0 ? Math.min(Math.max(0, dur - 1e-3), (targetFrame + 0.5) / fps) : (targetFrame + 0.5) / fps;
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
    timelineUi.updateTimelineVisual();
    if (!player.paused && !player.ended) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
      syncTransportUI();
    }
  };
  rafId = requestAnimationFrame(tick);
}

function attachMediaErrorHandler(vEl, slot) {
  vEl.addEventListener('error', () => {
    if (vEl === player) syncTransportUI();
    const st = videoControllers.get(vEl);
    if (!st || st.disposed || !st.sid) return;
    const tNow = Number(vEl.currentTime || 0);
    if (!st.transcode) {
      transcodeSessions.add(st.sid);
      attachVideoMedia(vEl, st.sid, st.vMeta, { slot, restoreTime: tNow, forceTranscode: true });
      return;
    }
    const dur = Number(vEl.duration || st.vMeta?.duration || 0);
    const retryKey = `${st.sid}:${slot}:${Math.floor(tNow)}`;
    if (dur > 0 && tNow > 0 && tNow < dur - 0.5 && mediaAutoRetryKey !== retryKey) {
      mediaAutoRetryKey = retryKey;
      attachVideoMedia(vEl, st.sid, st.vMeta, { slot, restoreTime: tNow, forceTranscode: st.transcode });
    }
  });
}
attachMediaErrorHandler(player, 'main');
attachMediaErrorHandler(comparePlayer, 'compare');

player.addEventListener('loadedmetadata', () => {
  syncTransportUI();
  timelineUi.resizeCanvas();
  renderAll();
});
player.addEventListener('loadeddata', syncTransportUI);
player.addEventListener('playing', syncTransportUI);
player.addEventListener('emptied', syncTransportUI);
player.addEventListener('play', () => {
  pendingFrameStep = null;
  syncTransportUI();
  if (!(state.loopRangeEnabled && timelineUi.getActiveLoopSpan())) state.activeId = null;
  if (!state.editingId && state.spanStart === null && canvasEditor.hasAnyDraftShape()) {
    canvasEditor.clearShapes();
    annotationsUi.updateComposerControls();
  }
  if (cmp.sid && comparePlayer.style.display !== 'none') {
    compare.syncCompareTime(true);
    comparePlayer.playbackRate = player.playbackRate || 1;
    comparePlayer.play().catch(() => {});
  }
  startRafLoop();
});
const onPlayerStopped = () => {
  syncTransportUI();
  if (cmp.sid) comparePlayer.pause();
  timelineUi.updateTimelineVisual();
};
player.addEventListener('pause', onPlayerStopped);
player.addEventListener('ended', () => {
  if (state.loopRangeEnabled) {
    const lsp = timelineUi.getActiveLoopSpan();
    seekToTime(lsp ? lsp[0] : 0);
    player.play().catch(() => {});
    return;
  }
  onPlayerStopped();
});
player.addEventListener('seeked', () => {
  compare.syncCompareTime(true);
  canvasEditor.clearStaleDraftOnNavigate();
  timelineUi.updateTimelineVisual();
  if (pendingFrameStep && player.paused) {
    const seqSnap = pendingFrameStep.seq;
    const attemptSnap = pendingFrameStep.attempt;
    setTimeout(() => {
      if (
        pendingFrameStep &&
        pendingFrameStep.seq === seqSnap &&
        pendingFrameStep.attempt === attemptSnap &&
        player.paused
      ) {
        maybeResolvePendingFrameStep(decodedMediaTime !== null ? decodedMediaTime : pendingFrameStep.fromTime);
      }
    }, 45);
  }
});
player.addEventListener('timeupdate', () => {
  if (player.paused) timelineUi.updateTimelineVisual();
});

document.getElementById('btnPlay').onclick = togglePlayPause;
document.getElementById('btnPrevFrame').onclick = () => stepFrame(-1);
document.getElementById('btnNextFrame').onclick = () => stepFrame(1);
dom.btnSpeedCycle.onclick = () => {
  const order = [1, 1.5, 2, 0.5];
  const cur = player.playbackRate || 1;
  const idx = order.findIndex((r) => Math.abs(r - cur) < 0.05);
  setPlaybackSpeed(order[(idx + 1) % order.length], true);
};

// ── Session Dropdown, Activation & Recovery ─────────────────────────
function renderSessionDropdown() {
  sessionSelect.replaceChildren();
  if (!state.sessionsList.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = t('selectVideo');
    sessionSelect.appendChild(opt);
    sessionSelect.disabled = true;
    sessionSelect.title = '';
    return;
  }
  for (const s of state.sessionsList) {
    const opt = document.createElement('option');
    opt.value = s.session_id;
    opt.textContent = s.name;
    sessionSelect.appendChild(opt);
  }
  if (state.sessionId) sessionSelect.value = state.sessionId;
  sessionSelect.disabled = state.sessionsList.length <= 1;
  const sel = sessionSelect.options[sessionSelect.selectedIndex];
  sessionSelect.title = (sel && sel.textContent) || state.meta.name || '';
}

function renderAll() {
  state.annVersion++;
  renderSessionDropdown();
  timelineUi.renderPins();
  annotationsUi.renderComments();
  annotationsUi.updateComposerControls();
  canvasEditor.invalidateOverlay();
  timelineUi.updateTimelineVisual();
}

async function activateSession({
  sid = '',
  videoPath = '',
  forCompare = false,
  forceReload = false,
  restoreTime = null,
  autoCompareParent = false,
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
        if (data.ffmpeg_status) {
          handleFfmpegStatus(data.ffmpeg_status, { forceShow: data.code === 'FFMPEG_NOT_INSTALLED' });
        }
        showToast(data.error || t('openCompareFail'));
        return false;
      }
      compare.activateCompareVideo(data.session_id, data.meta?.name || 'B', data.meta || {});
      showToast(t('compareBToast', data.meta?.name || 'B'));
      return true;
    } catch {
      if (myCmpSeq !== compareSeq) return false;
      showToast(t('openCompareFail'));
      return false;
    }
  }

  if (activateAbort) activateAbort.abort();
  timelineUi.abortWaveformFetch();
  if (cmp.sid) compare.exitCompareMode();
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
  } catch {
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
    if (data.ffmpeg_status) {
      handleFfmpegStatus(data.ffmpeg_status, { forceShow: data.code === 'FFMPEG_NOT_INSTALLED' });
    }
    if (data.code === 'FFMPEG_NOT_INSTALLED') {
      setPendingFfmpegActivate({ sid, videoPath, forceReload: true, restoreTime });
    }
    showToast(data.error || t('loadFail'));
    return false;
  }
  setPendingFfmpegActivate(null);

  state.sessionsList = Array.isArray(data.sessions) ? data.sessions : [];
  if (data.ai_waiter) annotationsUi.syncAiWaiter(data.ai_waiter);
  if (data.host_target) annotationsUi.syncHostTarget(data.host_target);
  if (typeof data.target_session_seq === 'number' && data.target_session_seq > state.lastTargetSessionSeq) {
    state.lastTargetSessionSeq = data.target_session_seq;
  }
  state.lastKnownRev = data.rev || '';
  state.pendingHotReloadStamp = '';
  handleFfmpegStatus(data.ffmpeg_status);

  if (!data.session_id || !data.meta) {
    state.sessionId = null;
    state.annotations = [];
    annotationsUi.syncServerBaseStates(state.annotations);
    state.parentReview = null;
    state.prevSnapshot = null;
    state.activeParentAnnId = null;
    state.waveformPeaks = [];
    state.waveformCeilingRatio = 0;
    annotationsUi.clearUndoHistory();
    timelineUi.resetTimelineView();
    timelineUi.drawWaveform(true);
    renderAll();
    startRevSyncLoop();
    return true;
  }

  const switchedSession = data.session_id !== state.sessionId;
  state.sessionId = data.session_id;
  state.meta = data.meta;
  state.sidecarCorruptMsg = data.corrupt_error || '';
  state.annotations = Array.isArray(data.annotations_doc?.annotations) ? data.annotations_doc.annotations : [];
  annotationsUi.syncServerBaseStates(state.annotations);
  state.parentReview = data.parent_review || null;
  state.prevSnapshot = data.prev_snapshot || null;
  state.activeParentAnnId = null;
  state.activeId = null;
  mediaAutoRetryKey = '';
  if (switchedSession) {
    state.qcReport = null;
    state.qcSid = null;
    state.qcPanelOpen = false;
    annotationsUi.clearDraftRefImage();
    annotationsUi.clearUndoHistory();
    timelineUi.resetTimelineView();
  }
  qc.renderQcUI();
  annotationsUi.cancelEdit();
  document.title = `${state.meta.name} — Video Annotator`;

  attachVideoMedia(player, state.sessionId, state.meta, {
    slot: 'main',
    restoreTime,
    forceBust: forceReload ? Date.now() : 0,
  });

  if (data.waveform && Array.isArray(data.waveform.peaks)) {
    state.waveformPeaks = data.waveform.peaks;
    state.waveformCeilingRatio = Number(data.waveform.ceiling_ratio) || 0;
    timelineUi.drawWaveform(true);
  } else {
    state.waveformPeaks = [];
    state.waveformCeilingRatio = 0;
    timelineUi.drawWaveform(true);
    timelineUi.fetchColdWaveform(state.sessionId);
  }

  setLiveDot('ok');
  renderAll();
  const isBuiltInDemoPair =
    state.meta?.name === 'demo-v2.mp4' &&
    state.parentReview?.name === 'demo-v1.mp4' &&
    !forceReload &&
    restoreTime === null;
  if ((autoCompareParent || isBuiltInDemoPair) && state.parentReview?.session_id) {
    compare.activateCompareVideo(
      state.parentReview.session_id,
      state.parentReview.name,
      state.parentReview.meta || {}
    );
  }
  startRevSyncLoop();
  return true;
}

function captureDraft() {
  return {
    draftText: commentInput.value || '',
    draftBox: state.draftBox ? { ...state.draftBox } : null,
    draftBoxFrame: state.draftBoxFrame,
    draftArrow: state.draftArrow ? { ...state.draftArrow } : null,
    draftArrowFrame: state.draftArrowFrame,
    spanStart: state.spanStart,
    spanEnd: state.spanEnd,
  };
}

function restoreDraft(d) {
  if (!d || !(d.draftText || d.draftBox || d.draftArrow || d.spanStart !== null)) return;
  commentInput.value = d.draftText;
  state.draftBox = d.draftBox;
  state.draftBoxFrame = d.draftBoxFrame;
  state.draftArrow = d.draftArrow;
  state.draftArrowFrame = d.draftArrowFrame;
  state.spanStart = d.spanStart;
  state.spanEnd = d.spanEnd;
  annotationsUi.updateComposerControls();
  canvasEditor.drawOverlay(true);
}

async function recoverWorkbench() {
  btnRefresh.classList.add('spinning');
  closePicker();
  dom.shortcutsBackdrop.classList.remove('open');

  const rawTime = Number(player.currentTime || 0);
  const dur = Number(player.duration || state.meta.duration || 0);
  const wasAtEndOrErrored = Boolean(
    player.ended || player.error || (dur > 0 && rawTime >= Math.max(0, dur - 0.5))
  );
  const sidSnap = state.sessionId || '';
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
  if (!next || next === state.sessionId) return;
  if (hasDirtyDraft() && !window.confirm(t('confirmSwitch'))) {
    sessionSelect.value = state.sessionId || '';
    return;
  }
  await activateSession({ sid: next });
};

// ── Lightweight /api/rev External Sync Loop ─────────────────────────
async function checkExternalRev() {
  if (
    revCheckInFlight ||
    document.hidden ||
    state.persistInFlight ||
    state.persistPending ||
    activateAbort ||
    state.editingId !== null
  ) {
    return;
  }
  revCheckInFlight = true;
  const sidAtStart = state.sessionId;
  try {
    const activeConv = getCurrentConvId();
    const qs = `?sid=${encodeURIComponent(sidAtStart || '')}&conversationId=${encodeURIComponent(activeConv)}`;
    const res = await apiFetch(`/api/rev${qs}`, { timeoutMs: 3000 });
    if (state.sessionId !== sidAtStart || activateAbort) return;
    if (res.status === 401) {
      setLiveDot('offline');
      return;
    }
    if (!res.ok) return;
    const st = await res.json();
    if (state.sessionId !== sidAtStart || activateAbort) return;
    setLiveDot('ok');
    if (st.ai_waiter) annotationsUi.syncAiWaiter(st.ai_waiter);
    if (st.host_target) annotationsUi.syncHostTarget(st.host_target);
    if (
      !sidecarMode &&
      st.target_session_id &&
      typeof st.target_session_seq === 'number' &&
      st.target_session_seq > state.lastTargetSessionSeq &&
      !hasDirtyDraft()
    ) {
      state.lastTargetSessionSeq = st.target_session_seq;
      if (st.target_session_id !== sidAtStart) {
        closePicker();
        await activateSession({ sid: st.target_session_id });
        return;
      }
    }
    if (!state.lastKnownRev) {
      state.lastKnownRev = st.rev || '';
      return;
    }
    if (st.rev === state.lastKnownRev) return;

    const localVideoStamp = state.meta?.size_bytes
      ? `${state.meta.size_bytes}:${Math.trunc(state.meta.mtime_ms || 0)}`
      : '';
    if (sidAtStart && st.video_stamp && localVideoStamp && st.video_stamp !== localVideoStamp && !hasDirtyDraft()) {
      if (state.pendingHotReloadStamp !== st.video_stamp) {
        state.pendingHotReloadStamp = st.video_stamp;
        return;
      }
      state.pendingHotReloadStamp = '';
      await activateSession({ sid: sidAtStart, forceReload: true, restoreTime: player.currentTime || 0 });
      showToast(t('hotReloadedToast'));
      return;
    }
    state.pendingHotReloadStamp = '';
    if (activeConv && st.conversation_session_id && st.conversation_session_id !== sidAtStart && !hasDirtyDraft()) {
      closePicker();
      await activateSession({ sid: st.conversation_session_id });
      return;
    }
    state.lastKnownRev = st.rev || '';
    if (sidAtStart) {
      const prevResolved = state.annotations.filter((a) => a.status === 'resolved').length;
      const prevReview = state.annotations.filter((a) => a.status === 'needs_review').length;
      const [sessRes, annRes] = await Promise.all([
        apiFetch(`/api/sessions?conversationId=${encodeURIComponent(activeConv)}`, { timeoutMs: 3000 }),
        apiFetch(`/api/session-annotations?sid=${encodeURIComponent(sidAtStart)}`, { timeoutMs: 3000 }),
      ]);
      if (state.sessionId !== sidAtStart || activateAbort) return;
      if (sessRes.ok) {
        const sData = await sessRes.json();
        if (state.sessionId !== sidAtStart || activateAbort) return;
        state.sessionsList = Array.isArray(sData.sessions) ? sData.sessions : state.sessionsList;
      }
      if (annRes.ok) {
        const doc = await annRes.json();
        if (state.sessionId !== sidAtStart || activateAbort) return;
        state.annotations = Array.isArray(doc.annotations) ? doc.annotations : [];
        annotationsUi.syncServerBaseStates(state.annotations);
        if ('parent_review' in doc) state.parentReview = doc.parent_review || null;
        if ('prev_snapshot' in doc) state.prevSnapshot = doc.prev_snapshot || null;
        const nowResolved = state.annotations.filter((a) => a.status === 'resolved').length;
        const nowReview = state.annotations.filter((a) => a.status === 'needs_review').length;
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
  if (!document.hidden) checkExternalRev();
});

// ── Language, Shortcuts Modal & Global Keybindings ──────────────────
function renderShortcutsModal() {
  dom.shortcutsTitleText.textContent = t('shortcutsTitle');
  dom.btnToggleLang.textContent = t('langToggleLabel');
  dom.btnToggleSingleKeys.textContent = singleKeyShortcutsEnabled ? t('singleKeysOn') : t('singleKeysOff');
  dom.btnCloseShortcuts.textContent = t('close');
  dom.shortcutsGrid.replaceChildren();
  for (const [keys, desc] of t('shortcuts')) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';
    const k = document.createElement('span');
    k.className = 'shortcut-keys';
    k.textContent = keys;
    const d = document.createElement('span');
    d.textContent = desc;
    row.append(k, d);
    dom.shortcutsGrid.appendChild(row);
  }
}

function applyLanguage() {
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  dom.openPickerLabel.textContent = t('open');
  dom.btnOpenPicker.title = t('openTitle');
  dom.compareBtnLabel.textContent = cmp.sid ? t('comparing') : t('compare');
  dom.btnCompare.title = t('compareTitle');
  dom.refreshBtnLabel.textContent = t('refresh');
  btnRefresh.title = t('refreshTitle');
  dom.exportBtnLabel.textContent = state.exportInFlight ? t('exporting') : t('export');
  dom.btnExport.title = t('exportTitle');
  dom.exportMenu.querySelector('button[data-export="markdown"]').textContent = t('exportMd');
  dom.exportMenu.querySelector('button[data-export="srt"]').textContent = t('exportSrt');
  dom.exportMenu.querySelector('button[data-export="edl"]').textContent = t('exportEdl');
  dom.exportMenu.querySelector('button[data-export="fcpxml"]').textContent = t('exportFcpxml');
  dom.exportMenu.querySelector('button[data-export="burned_mp4"]').textContent = t('exportMp4');
  dom.btnShortcuts.title = t('shortcutsBtnTitle');
  annotationsUi.updateSendButtonUI();
  dom.compareTagA.textContent = t('compareA');
  if (cmp.sid) dom.compareTagB.textContent = t('compareB', cmp.name);
  dom.btnCompareDiff.title = t('compareDiffTitle');
  dom.btnOffsetMinus.title = t('compareOffsetMinusTitle');
  dom.btnOffsetPlus.title = t('compareOffsetPlusTitle');
  dom.btnOffsetReset.title = t('compareOffsetResetTitle');
  dom.btnExitCompare.title = t('exitCompareTitle');
  dom.btnLoopRange.title = t('loopRangeTitle');
  document.getElementById('btnPrevFrame').title = t('prevFrameTitle');
  document.getElementById('btnPlay').title = t('playPauseTitle');
  document.getElementById('btnNextFrame').title = t('nextFrameTitle');
  dom.timeNow.title = t('timeJumpTitle');
  dom.frameNow.title = t('frameJumpTitle');
  dom.btnZoomCycle.title = t('zoomTitle');
  dom.btnSpeedCycle.title = t('speedTitle');
  dom.btnToolBox.textContent = t('toolBox');
  dom.btnToolBox.title = t('toolBoxTitle');
  dom.btnToolMove.textContent = t('toolMove');
  dom.btnToolMove.title = t('toolMoveTitle');
  dom.btnToolArrow.textContent = t('toolArrow');
  dom.btnToolArrow.title = t('toolArrowTitle');
  dom.btnToolPen.textContent = t('toolPen');
  dom.btnToolPen.title = t('toolPenTitle');
  dom.btnToolEye.textContent = t('toolEye');
  dom.btnToolEye.title = t('toolEyeTitle');
  canvasEditor.updateGridButtonUI();
  dom.btnRefAttach.title = t('refAttachTitle');
  qc.renderQcUI();
  dom.btnSpanToggle.title = t('spanTitle');
  commentInput.placeholder = t('commentPlaceholder');
  dom.composerHint.innerHTML = t('composerHintHtml');
  dom.btnCancelEdit.textContent = t('cancel');
  dom.submitLabel.textContent = state.editingId ? t('saveEdit') : t('addComment');
  dom.railTitleText.textContent = t('annotationsTitle');
  document.querySelector('#filterTabs button[data-filter="all"]').textContent = t('filterAll');
  document.querySelector('#filterTabs button[data-filter="open"]').textContent = t('filterOpen');
  document.querySelector('#filterTabs button[data-filter="needs_review"]').textContent = t('filterReview');
  document.querySelector('#filterTabs button[data-filter="resolved"]').textContent = t('filterResolved');
  dom.browseNativeLabel.textContent = isFinderBusy() ? t('cancelDialog') : t('nativeDialog');
  dom.btnClosePicker.textContent = t('close');
  dom.tabRecentVideos.textContent = t('recentVideos');
  dom.tabBrowseFolders.textContent = t('browseFolders');
  dom.pickerPathInput.placeholder = t('pathPlaceholder');
  dom.btnLoadPath.textContent = t('open');
  renderShortcutsModal();
  renderFfmpegBanner();
  timelineUi.invalidateTimelineText('frame');
  canvasEditor.invalidateOverlay();
  renderAll();
}

dom.btnShortcuts.onclick = () => {
  renderShortcutsModal();
  dom.shortcutsBackdrop.classList.toggle('open');
};
dom.btnCloseShortcuts.onclick = () => dom.shortcutsBackdrop.classList.remove('open');
dom.shortcutsBackdrop.addEventListener('click', (e) => {
  if (e.target === dom.shortcutsBackdrop) dom.shortcutsBackdrop.classList.remove('open');
});
dom.btnToggleLang.onclick = () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('va_lang', lang); } catch {}
  applyLanguage();
  showToast(t('langSwitched'));
};
dom.btnToggleSingleKeys.onclick = () => {
  singleKeyShortcutsEnabled = !singleKeyShortcutsEnabled;
  try { localStorage.setItem('va_single_keys', singleKeyShortcutsEnabled ? '1' : '0'); } catch {}
  renderShortcutsModal();
  showToast(singleKeyShortcutsEnabled ? t('singleKeysOn') : t('singleKeysOff'));
};

function handleEscapeAction() {
  if (timelineUi.isJumpOpen()) {
    timelineUi.closeJumpInput();
    return true;
  }
  if (dom.shortcutsBackdrop.classList.contains('open')) {
    dom.shortcutsBackdrop.classList.remove('open');
    return true;
  }
  if (dom.exportMenu.classList.contains('open')) {
    annotationsUi.closeExportMenu();
    return true;
  }
  if (dom.sendModeMenu.classList.contains('open')) {
    annotationsUi.closeSendModeMenu();
    return true;
  }
  if (dom.pickerBackdrop.classList.contains('open')) {
    closePicker();
    return true;
  }
  if (state.boxDragging) {
    state.boxDragging = false;
    state.dragUndoSnap = null;
    if (state.dragPointerId !== null) {
      try { overlay.releasePointerCapture(state.dragPointerId); } catch {}
      state.dragPointerId = null;
    }
    canvasEditor.clearShapes();
    annotationsUi.updateComposerControls();
    canvasEditor.drawOverlay(true);
    showToast(t('escCancelDrag'));
    return true;
  }
  if (canvasEditor.hasAnyDraftShape() || state.spanStart !== null || state.spanEnd !== null) {
    annotationsUi.pushUndo();
    canvasEditor.clearShapes();
    state.spanStart = null;
    state.spanEnd = null;
    annotationsUi.updateComposerControls();
    canvasEditor.invalidateOverlay();
    timelineUi.updateTimelineVisual();
    showToast(t('escClearSel'));
    return true;
  }
  if (state.editingId !== null) {
    annotationsUi.cancelEdit();
    return true;
  }
  if (document.activeElement === commentInput) {
    commentInput.blur();
    return true;
  }
  if (cmp.sid !== null) {
    compare.exitCompareMode();
    return true;
  }
  return false;
}

window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (handleEscapeAction()) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  const tag = document.activeElement?.tagName || '';
  const isTyping = ['TEXTAREA', 'INPUT', 'SELECT'].includes(tag) || Boolean(document.activeElement?.isContentEditable);

  if (
    (e.metaKey || e.ctrlKey) &&
    !e.altKey &&
    !isTyping &&
    !dom.pickerBackdrop.classList.contains('open') &&
    !dom.shortcutsBackdrop.classList.contains('open')
  ) {
    const kl = e.key.toLowerCase();
    if (kl === 'z' && !e.shiftKey) {
      if (annotationsUi.performUndo()) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if ((kl === 'z' && e.shiftKey) || (kl === 'y' && e.ctrlKey)) {
      if (annotationsUi.performRedo()) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
  }

  if (e.metaKey || e.ctrlKey || e.altKey || isTyping || dom.pickerBackdrop.classList.contains('open')) return;

  if (e.key === '?' || e.key === '？') {
    e.preventDefault();
    renderShortcutsModal();
    dom.shortcutsBackdrop.classList.toggle('open');
    return;
  }
  if (
    dom.shortcutsBackdrop.classList.contains('open') ||
    dom.exportMenu.classList.contains('open') ||
    dom.sendModeMenu.classList.contains('open') ||
    !singleKeyShortcutsEnabled
  ) {
    return;
  }

  if (e.shiftKey && e.key.toLowerCase() === 'r') {
    e.preventDefault();
    recoverWorkbench();
    return;
  }
  if (e.shiftKey && e.key.toLowerCase() === 'g') {
    e.preventDefault();
    canvasEditor.cycleGridMode();
    return;
  }
  if (e.code === 'Space') {
    if (tag === 'BUTTON') return;
    e.preventDefault();
    togglePlayPause();
    return;
  }
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepFrame(e.shiftKey ? -5 : -1); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); stepFrame(e.shiftKey ? 5 : 1); return; }
  if (e.key === 'Home') { e.preventDefault(); seekToFrame(0); return; }
  if (e.key === 'End') {
    e.preventDefault();
    seekToFrame(Math.floor((player.duration || state.meta.duration || 1) * (state.meta.fps || 30)));
    return;
  }
  if (e.key === ',' || e.key === '，') { e.preventDefault(); stepFrame(-1); return; }
  if (e.key === '.' || e.key === '。') { e.preventDefault(); stepFrame(1); return; }
  if (e.key === '[' || e.key === '【' || e.key === '{') {
    e.preventDefault();
    if (e.shiftKey) qc.jumpSceneRelative(-1);
    else annotationsUi.jumpAnnotationRelative(-1);
    return;
  }
  if (e.key === ']' || e.key === '】' || e.key === '}') {
    e.preventDefault();
    if (e.shiftKey) qc.jumpSceneRelative(1);
    else annotationsUi.jumpAnnotationRelative(1);
    return;
  }
  if (e.key === '=' || e.key === '+') { e.preventDefault(); timelineUi.zoomByFactorAroundPlayhead(1.5); return; }
  if (e.key === '-' || e.key === '_') { e.preventDefault(); timelineUi.zoomByFactorAroundPlayhead(1 / 1.5); return; }
  if (e.key === '\\') { e.preventDefault(); timelineUi.setTimelineZoom(1, null, 0.5, true, false); return; }

  if (e.shiftKey) return;
  const k = e.key.toLowerCase();
  if (k === 'k') {
    e.preventDefault();
    player.pause();
    if (player.playbackRate > 2) setPlaybackSpeed(state.selectedBaseRate, false);
  } else if (k === 'l') {
    e.preventDefault();
    if (player.paused || player.ended) {
      if (player.ended) { try { player.currentTime = 0; } catch {} }
      setPlaybackSpeed(state.selectedBaseRate, false);
      player.play().catch(() => syncTransportUI());
    } else {
      const cur = player.playbackRate || 1;
      const next = cur < 1.05 ? 1.5 : cur < 1.6 ? 2 : cur < 2.5 ? 4 : 1;
      setPlaybackSpeed(next, false);
      showToast(t('speedToast', next));
    }
  } else if (k === 'j') {
    e.preventDefault();
    stepSeconds(-1);
  } else if (k === 'i') {
    e.preventDefault();
    player.pause();
    const tNow = player.currentTime || 0;
    state.spanStart = tNow;
    if (state.spanEnd !== null && state.spanEnd <= tNow) state.spanEnd = null;
    annotationsUi.updateComposerControls();
    timelineUi.updateTimelineVisual();
    showToast(t('inPoint', fmtTime(tNow)));
  } else if (k === 'o') {
    e.preventDefault();
    player.pause();
    const tNow = player.currentTime || 0;
    const fps = state.meta.fps || 30;
    if (state.spanStart === null) {
      state.spanStart = Math.max(0, tNow - 1 / fps);
      state.spanEnd = tNow;
    } else if (tNow < state.spanStart) {
      state.spanEnd = state.spanStart;
      state.spanStart = tNow;
    } else {
      state.spanEnd = Math.max(state.spanStart + 1 / fps, tNow);
    }
    annotationsUi.updateComposerControls();
    timelineUi.updateTimelineVisual();
    showToast(t('outPoint', fmtTime(state.spanEnd)));
  } else if (k === 'x') {
    e.preventDefault();
    if (state.spanStart !== null || state.spanEnd !== null) annotationsUi.pushUndo();
    state.spanStart = null;
    state.spanEnd = null;
    annotationsUi.updateComposerControls();
    timelineUi.updateTimelineVisual();
    showToast(t('spanCleared'));
  } else if (k === 'm') {
    e.preventDefault();
    player.pause();
    commentInput.focus();
  } else if (k === 'b') {
    e.preventDefault();
    state.drawTool = 'box';
    annotationsUi.updateComposerControls();
    showToast(t('toolBoxToast'));
  } else if (k === 'g') {
    e.preventDefault();
    state.drawTool = 'move';
    annotationsUi.updateComposerControls();
    showToast(t('toolMoveToast'));
  } else if (k === 'a') {
    e.preventDefault();
    state.drawTool = 'arrow';
    annotationsUi.updateComposerControls();
    showToast(t('toolArrowToast'));
  } else if (k === 'p') {
    e.preventDefault();
    state.drawTool = 'pen';
    annotationsUi.updateComposerControls();
    showToast(t('toolPenToast'));
  } else if (k === 'e') {
    e.preventDefault();
    state.drawTool = 'eyedropper';
    annotationsUi.updateComposerControls();
    showToast(t('toolEyeToast'));
  } else if (k === 'c') {
    e.preventDefault();
    compare.toggleComparePeek();
  }
});

const stageObserver = new ResizeObserver(() => {
  timelineUi.resizeCanvas();
  timelineUi.updateTimelineVisual();
});
stageObserver.observe(dom.viewport);
stageObserver.observe(dom.timeline);

if (sidecarMode && window.sidecar) {
  const handleConvUpdate = (next) => {
    const id = typeof next === 'string' ? next.trim() : String(next?.conversationId || '').trim();
    if (id && id !== currentConvId) {
      currentConvId = id;
      state.lastKnownRev = '';
      checkExternalRev();
    }
  };
  if (typeof window.sidecar.onConversationChange === 'function') {
    try { window.sidecar.onConversationChange(handleConvUpdate); } catch {}
  }
  if (typeof window.sidecar.onContextChange === 'function') {
    try { window.sidecar.onContextChange(handleConvUpdate); } catch {}
  }
}

async function boot() {
  applyLanguage();
  timelineUi.fitVideoFrame();
  timelineUi.refreshLayoutCache();
  const qs = new URLSearchParams(window.location.search);
  const requestedSid = qs.get('sid') || qs.get('session') || '';
  await activateSession({ sid: requestedSid });
  if (!state.sessionId) openVideoPicker('main');
}

window.__va = { activateSession, cmp };

boot();
