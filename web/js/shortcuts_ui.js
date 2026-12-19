/**
 * Language switcher, shortcuts modal, and global NLE / drawing keyboard shortcut controller.
 */
import { fmtTime } from './timeline_math.js';

export function createShortcutsController({
  dom,
  state,
  cmp,
  t,
  getLang,
  setLang,
  showToast,
  isFinderBusy,
  renderFfmpegBanner,
  renderReleaseBanner,
  timelineUi,
  canvasEditor,
  annotationsUi,
  compare,
  qc,
  closePicker,
  recoverWorkbench,
  togglePlayPause,
  setPlaybackSpeed,
  syncTransportUI,
  stepFrame,
  seekToFrame,
  stepSeconds,
  renderAll,
}) {
  const { player, overlay, commentInput } = dom;

  let singleKeyShortcutsEnabled = (() => {
    try {
      return localStorage.getItem('va_single_keys') !== '0';
    } catch {
      return true;
    }
  })();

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
    document.documentElement.lang = getLang() === 'en' ? 'en' : 'zh-CN';
    dom.openPickerLabel.textContent = t('open');
    dom.btnOpenPicker.title = t('openTitle');
    dom.compareBtnLabel.textContent = cmp.sid ? t('comparing') : t('compare');
    dom.btnCompare.title = t('compareTitle');
    dom.btnCompare.setAttribute('aria-label', t('compareTitle'));
    dom.refreshBtnLabel.textContent = t('refresh');
    dom.btnRefresh.title = t('refreshTitle');
    dom.exportBtnLabel.textContent = state.exportInFlight ? t('exporting') : t('export');
    const exportTitle = t(window.__VA_BROWSER_PLAYGROUND__ ? 'exportTitlePlayground' : 'exportTitle');
    dom.btnExport.title = exportTitle;
    dom.btnExport.setAttribute('aria-label', exportTitle);
    dom.exportMenu.querySelector('button[data-export="markdown"]').textContent = t('exportMd');
    const htmlExportBtn = dom.exportMenu.querySelector('button[data-export="html"]');
    if (htmlExportBtn) htmlExportBtn.textContent = t('exportHtml');
    dom.exportMenu.querySelector('button[data-export="srt"]').textContent = t('exportSrt');
    dom.exportMenu.querySelector('button[data-export="edl"]').textContent = t('exportEdl');
    dom.exportMenu.querySelector('button[data-export="fcpxml"]').textContent = t('exportFcpxml');
    dom.exportMenu.querySelector('button[data-export="burned_mp4"]').textContent = t('exportMp4');
    dom.btnShortcuts.title = t('shortcutsBtnTitle');
    if (dom.stageEmptyTitle) dom.stageEmptyTitle.textContent = t('stageEmptyTitle');
    if (dom.stageEmptyDesc) dom.stageEmptyDesc.textContent = t('stageEmptyDesc');
    if (dom.btnStageLoadDemo) dom.btnStageLoadDemo.textContent = t('stageDemoBtn');
    if (dom.btnStageOpenVideo) dom.btnStageOpenVideo.textContent = t('stageOpenBtn');
    annotationsUi.updateSendButtonUI();
    dom.compareTagA.textContent = t('compareA');
    dom.compareTagA.title = t('compareATitle', state.meta?.name || '');
    dom.compareTagB.textContent = t('compareB');
    dom.compareTagB.title = t('compareBTitle', cmp.sid ? cmp.name : '');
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
    renderReleaseBanner?.();
    timelineUi.invalidateTimelineText('frame');
    canvasEditor.invalidateOverlay();
    renderAll();
  }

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
      const snap = state.dragUndoSnap;
      state.boxDragging = false;
      state.dragUndoSnap = null;
      state.dragEditMode = null;
      state.activePenStroke = null;
      if (state.dragPointerId !== null) {
        try { overlay.releasePointerCapture(state.dragPointerId); } catch {}
        state.dragPointerId = null;
      }
      if (snap) annotationsUi.restoreDraftSnapshot(snap);
      else canvasEditor.clearShapes();
      annotationsUi.updateComposerControls();
      canvasEditor.drawOverlay(true);
      showToast(t('escCancelDrag'));
      return true;
    }
    if (state.editingId !== null) {
      annotationsUi.cancelEdit();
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

  dom.btnShortcuts.onclick = () => {
    renderShortcutsModal();
    dom.shortcutsBackdrop.classList.toggle('open');
  };
  dom.btnCloseShortcuts.onclick = () => dom.shortcutsBackdrop.classList.remove('open');
  dom.shortcutsBackdrop.addEventListener('click', (e) => {
    if (e.target === dom.shortcutsBackdrop) dom.shortcutsBackdrop.classList.remove('open');
  });
  dom.btnToggleLang.onclick = () => {
    const next = getLang() === 'zh' ? 'en' : 'zh';
    setLang(next);
    try { localStorage.setItem('va_lang', next); } catch {}
    applyLanguage();
    showToast(t('langSwitched'));
  };
  dom.btnToggleSingleKeys.onclick = () => {
    singleKeyShortcutsEnabled = !singleKeyShortcutsEnabled;
    try { localStorage.setItem('va_single_keys', singleKeyShortcutsEnabled ? '1' : '0'); } catch {}
    renderShortcutsModal();
    showToast(singleKeyShortcutsEnabled ? t('singleKeysOn') : t('singleKeysOff'));
  };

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

    const allowCommentUndo =
      document.activeElement === commentInput &&
      (commentInput.value === '' ||
        (state.lastAutoCommentVal !== null && commentInput.value === state.lastAutoCommentVal));
    if (
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      (!isTyping || allowCommentUndo) &&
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
      annotationsUi.triggerScreenEyedropper();
    } else if (k === 'c') {
      e.preventDefault();
      compare.toggleComparePeek();
    }
  });

  return {
    renderShortcutsModal,
    applyLanguage,
    handleEscapeAction,
  };
}
