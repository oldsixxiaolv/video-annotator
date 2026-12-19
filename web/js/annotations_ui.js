/**
 * Annotations CRUD, undo/redo history, parent-review cards/banner, reference image uploads,
 * multi-format export menu, and multi-host Send-to-AI split button controller.
 */
import { apiFetch, el, getSidecarToken, resolveApiUrl, sidecarMode } from './api.js';
import { fmtTime } from './timeline_math.js';
import { createHostSendController } from './host_send.js';

const MAX_UNDO = 30;

export function createAnnotationsController({
  dom,
  state,
  cmp,
  t,
  getLang,
  showToast,
  setLiveDot,
  getCurrentConvId,
  currentMediaTime,
  seekToTime,
  formatMoveBadge,
  hasAnyDraftShape,
  clearShapes,
  clearStaleDraftOnNavigate,
  drawOverlay,
  invalidateOverlay,
  getTimelineWindow,
  updateTimelineVisual,
  invalidateTimelineText,
  activateCompareVideo,
  exitCompareMode,
  renderAll,
}) {
  const {
    player,
    composerTc,
    btnToolBox,
    btnToolMove,
    btnToolArrow,
    btnToolPen,
    btnToolEye,
    btnRefAttach,
    refFileInput,
    refPreviewRow,
    refPreviewThumb,
    refPreviewName,
    btnRemoveRef,
    btnQc,
    btnSpanToggle,
    btnClearSelection,
    trackRange,
    commentInput,
    btnCancelEdit,
    btnSubmit,
    submitLabel,
    countPill,
    commentsList,
    corruptBanner,
    parentReviewBanner,
    exportWrap,
    btnExport,
    exportBtnLabel,
    exportMenu,
  } = dom;

  const undoStack = [];
  const redoStack = [];
  const sidecarRefBlobUrls = new Set();
  let eyeDropperBusy = false;

  function revokeUnusedRefBlobUrls(forceAll = false) {
    if (!sidecarRefBlobUrls.size) return;
    if (forceAll) {
      for (const u of sidecarRefBlobUrls) {
        try { URL.revokeObjectURL(u); } catch {}
      }
      sidecarRefBlobUrls.clear();
      return;
    }
    const inUse = new Set();
    if (state.draftRefPreviewUrl) inUse.add(state.draftRefPreviewUrl);
    for (const s of undoStack) if (s?.draftRefPreviewUrl) inUse.add(s.draftRefPreviewUrl);
    for (const s of redoStack) if (s?.draftRefPreviewUrl) inUse.add(s.draftRefPreviewUrl);
    for (const u of Array.from(sidecarRefBlobUrls)) {
      if (!inUse.has(u)) {
        try { URL.revokeObjectURL(u); } catch {}
        sidecarRefBlobUrls.delete(u);
      }
    }
  }

  function closeExportMenu() {
    exportMenu.classList.remove('open');
    btnExport.setAttribute('aria-expanded', 'false');
  }

  const hostSend = createHostSendController({
    dom,
    state,
    t,
    getLang,
    showToast,
    getCurrentConvId,
    persistAnnotations: () => persistAnnotations(),
    fmtAnnRef: (item) => fmtAnnRef(item),
    closeExportMenu,
    onAfterSend: () => renderComments(),
  });
  const { updateSendButtonUI, syncAiWaiter, syncHostTarget, sendBatchToAI, closeSendModeMenu } = hostSend;

  function syncServerBaseStates(list) {
    const next = {};
    for (const a of list || []) {
      if (a && a.id) next[a.id] = { status: a.status, resolution_note: a.resolution_note || '' };
    }
    state.serverBaseStates = next;
  }

  // ── Undo / Redo History Stack ───────────────────────────────────────
  function captureUndoState() {
    return {
      annotations: structuredClone(state.annotations),
      draftBox: state.draftBox ? { ...state.draftBox } : null,
      draftBoxFrame: state.draftBoxFrame,
      draftTargetBox: state.draftTargetBox ? { ...state.draftTargetBox } : null,
      draftTargetBoxFrame: state.draftTargetBoxFrame,
      draftArrow: state.draftArrow ? { ...state.draftArrow } : null,
      draftArrowFrame: state.draftArrowFrame,
      draftStrokes: structuredClone(state.draftStrokes),
      draftStrokesFrame: state.draftStrokesFrame,
      draftColorSample: state.draftColorSample ? { ...state.draftColorSample } : null,
      draftRefImage: state.draftRefImage,
      draftRefPreviewUrl: state.draftRefPreviewUrl,
      spanStart: state.spanStart,
      spanEnd: state.spanEnd,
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
    state.dragUndoSnap = null;
    revokeUnusedRefBlobUrls(true);
  }

  function renderRefPreview() {
    if (!refPreviewRow) return;
    if (!state.draftRefImage) {
      refPreviewRow.classList.remove('visible');
      refPreviewThumb.src = '';
      refPreviewName.textContent = '';
      return;
    }
    const fname = String(state.draftRefImage).split(/[\\/]/).pop() || state.draftRefImage;
    refPreviewName.textContent = fname;
    if (state.draftRefPreviewUrl) {
      refPreviewThumb.src = state.draftRefPreviewUrl;
    } else if (state.sessionId) {
      const browserRefUrl = window.__VA_GET_BROWSER_REF_URL__?.(state.sessionId, fname);
      if (browserRefUrl) {
        refPreviewThumb.src = browserRefUrl;
      } else {
        const rawRefUrl = `/api/ref-image?sid=${encodeURIComponent(state.sessionId)}&file=${encodeURIComponent(fname)}`;
        if (sidecarMode) {
          refPreviewThumb.src = '';
          const expectedImg = state.draftRefImage;
          apiFetch(rawRefUrl)
            .then((r) => (r.ok ? r.blob() : null))
            .then((b) => {
              if (b && state.draftRefImage === expectedImg) {
                const objUrl = URL.createObjectURL(b);
                sidecarRefBlobUrls.add(objUrl);
                state.draftRefPreviewUrl = objUrl;
                if (refPreviewThumb) refPreviewThumb.src = objUrl;
              }
            })
            .catch(() => {});
        } else {
          const tok = getSidecarToken();
          refPreviewThumb.src = resolveApiUrl(`${rawRefUrl}${tok ? `&token=${encodeURIComponent(tok)}` : ''}`);
        }
      }
    } else {
      refPreviewThumb.src = '';
    }
    refPreviewRow.classList.add('visible');
  }

  function clearDraftRefImage() {
    state.draftRefImage = null;
    state.draftRefPreviewUrl = '';
    revokeUnusedRefBlobUrls(false);
    if (refPreviewRow) refPreviewRow.classList.remove('visible');
    if (refPreviewThumb) refPreviewThumb.src = '';
    if (refPreviewName) refPreviewName.textContent = '';
  }

  function restoreDraftSnapshot(snap) {
    if (!snap) return;
    state.draftBox = snap.draftBox ? { ...snap.draftBox } : null;
    state.draftBoxFrame = snap.draftBoxFrame ?? null;
    state.draftTargetBox = snap.draftTargetBox ? { ...snap.draftTargetBox } : null;
    state.draftTargetBoxFrame = snap.draftTargetBoxFrame ?? null;
    state.draftArrow = snap.draftArrow ? { ...snap.draftArrow } : null;
    state.draftArrowFrame = snap.draftArrowFrame ?? null;
    state.draftStrokes = Array.isArray(snap.draftStrokes) ? structuredClone(snap.draftStrokes) : [];
    state.draftStrokesFrame = snap.draftStrokesFrame ?? null;
    state.draftColorSample = snap.draftColorSample ? { ...snap.draftColorSample } : null;
    state.draftRefImage = snap.draftRefImage || null;
    state.draftRefPreviewUrl = snap.draftRefPreviewUrl || '';
    renderRefPreview();
    state.spanStart = snap.spanStart ?? null;
    state.spanEnd = snap.spanEnd ?? null;
  }

  function applyHistoryState(snap, labelKey) {
    const prevAnnJson = JSON.stringify(state.annotations);
    state.annotations = structuredClone(snap.annotations);
    restoreDraftSnapshot(snap);
    if (typeof snap.eyedropText === 'string') {
      commentInput.value = snap.eyedropText;
      state.lastAutoCommentVal = snap.eyedropText || null;
    }
    if (state.activeId && !state.annotations.some((a) => a.id === state.activeId)) state.activeId = null;
    if (state.editingId && !state.annotations.some((a) => a.id === state.editingId)) {
      state.editingId = null;
      state.reopenOnSubmit = false;
      submitLabel.textContent = t('addComment');
      btnCancelEdit.style.display = 'none';
    }
    renderAll();
    if (JSON.stringify(state.annotations) !== prevAnnJson) persistAnnotations();
    showToast(t(labelKey));
  }

  function performUndo() {
    if (!undoStack.length) return false;
    const target = undoStack.pop();
    const redoSnap = captureUndoState();
    if (typeof target.eyedropText === 'string') redoSnap.eyedropText = commentInput.value;
    redoStack.push(redoSnap);
    if (redoStack.length > MAX_UNDO) redoStack.shift();
    applyHistoryState(target, 'undone');
    return true;
  }

  function performRedo() {
    if (!redoStack.length) return false;
    const target = redoStack.pop();
    const undoSnap = captureUndoState();
    if (typeof target.eyedropText === 'string') undoSnap.eyedropText = commentInput.value;
    undoStack.push(undoSnap);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    applyHistoryState(target, 'redone');
    return true;
  }

  function updateComposerControls() {
    const locked = Boolean(state.sidecarCorruptMsg) || !state.sessionId;
    commentInput.disabled = locked;
    btnToolBox.disabled = locked;
    btnToolMove.disabled = locked;
    btnToolArrow.disabled = locked;
    btnToolPen.disabled = locked;
    btnToolEye.disabled = locked;
    btnRefAttach.disabled = locked;
    btnSpanToggle.disabled = locked;
    btnQc.disabled = locked || state.qcInFlight;
    btnToolBox.classList.toggle('active', state.drawTool === 'box');
    btnToolMove.classList.toggle('active', state.drawTool === 'move');
    btnToolArrow.classList.toggle('active', state.drawTool === 'arrow');
    btnToolPen.classList.toggle('active', state.drawTool === 'pen');
    btnToolEye.classList.toggle('active', state.drawTool === 'eyedropper' || eyeDropperBusy);
    btnToolEye.style.boxShadow = state.draftColorSample?.hex
      ? `inset 0 -2px 0 ${state.draftColorSample.hex}`
      : '';

    const hasText = commentInput.value.trim().length > 0;
    btnSubmit.disabled = locked || (!hasText && !hasAnyDraftShape() && !state.draftRefImage);

    const hasSel = hasAnyDraftShape();
    btnClearSelection.style.display = hasSel ? 'inline-flex' : 'none';
    if (state.draftTargetBox || state.draftStrokes.length) btnClearSelection.textContent = t('selRich');
    else if (state.draftBox && state.draftArrow) btnClearSelection.textContent = t('selBoxArrow');
    else if (state.draftArrow) btnClearSelection.textContent = t('selArrow');
    else if (state.draftBox) btnClearSelection.textContent = t('selBox');

    if (state.spanStart !== null && state.spanEnd === null) {
      btnSpanToggle.classList.add('active');
      btnSpanToggle.textContent = t('spanSetOut');
      trackRange.style.display = 'none';
    } else if (state.spanStart !== null && state.spanEnd !== null) {
      btnSpanToggle.classList.add('active');
      btnSpanToggle.textContent = t('spanClear');
      const dur = player.duration || state.meta.duration || 1;
      const win = getTimelineWindow(dur);
      const visS = Math.max(win.start, state.spanStart);
      const visE = Math.min(win.end, state.spanEnd);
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

  function focusParentItem(pa) {
    if (!pa || !state.parentReview) return;
    state.activeParentAnnId = pa.id;
    state.activeId = null;
    if (cmp.sid !== state.parentReview.session_id) {
      activateCompareVideo(
        state.parentReview.session_id,
        state.parentReview.name,
        state.parentReview.meta || {}
      );
    }
    player.pause();
    seekToTime(Math.max(0, (pa.time || 0) - cmp.offsetSec), { ensureVisible: true, centerView: true });
    renderAll();
  }

  async function resolveParentItem(pa, carryToCurrent = false) {
    if (!pa || !state.parentReview) return;
    try {
      const res = await apiFetch('/api/parent-review-action', {
        method: 'POST',
        body: JSON.stringify({ parent_sid: state.parentReview.session_id, annotation_id: pa.id, status: 'resolved' }),
      });
      if (!res.ok) return;
      const body = await res.json();
      if (body.rev) state.lastKnownRev = body.rev;
      state.parentReview = body.parent_review || null;
      if (carryToCurrent && state.sessionId) {
        pushUndo();
        const fps = state.meta.fps || 30;
        const dur = player.duration || state.meta.duration || pa.time || 0;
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
          target_box: pa.target_box ? { ...pa.target_box } : null,
          arrow: pa.arrow ? { ...pa.arrow } : null,
          strokes: Array.isArray(pa.strokes) && pa.strokes.length ? structuredClone(pa.strokes) : null,
          color_sample: pa.color_sample ? { ...pa.color_sample } : null,
          ref_image: pa.ref_image || null,
          status: 'open',
          resolution_note: '',
          created_at: now,
          updated_at: now,
        };
        state.annotations.push(cloned);
        state.annotations.sort((a, b) => a.time - b.time);
        state.activeParentAnnId = null;
        state.activeId = cloned.id;
        await persistAnnotations();
        showToast(t('carriedToast'));
        renderAll();
        return;
      }
      if (state.parentReview?.items?.length) {
        focusParentItem(state.parentReview.items[0]);
      } else {
        state.activeParentAnnId = null;
        if (cmp.sid) exitCompareMode();
        showToast(t('parentAllApproved'));
        renderAll();
      }
    } catch {}
  }

  function renderParentReviewBanner() {
    const items = state.parentReview?.items || [];
    const snapPending =
      !items.length && state.prevSnapshot?.session_id
        ? state.annotations.filter((a) => a.status === 'needs_review' || a.status === 'open')
        : [];
    if (!items.length && !snapPending.length) {
      parentReviewBanner.classList.remove('visible');
      parentReviewBanner.replaceChildren();
      return;
    }
    parentReviewBanner.classList.add('visible');
    parentReviewBanner.replaceChildren();
    const label = el(
      'span',
      '',
      items.length ? t('parentBannerText', state.parentReview.name, items.length) : t('inPlaceBannerText', snapPending.length)
    );
    const actions = el('span', '', null, { style: 'display:inline-flex;gap:4px;flex-shrink:0;' });
    actions.append(
      el('button', 'btn-primary', t('parentReviewBtn'), {
        style: 'padding:2px 8px;font-size:11px;',
        onclick: () => {
          if (items.length) focusParentItem(items[0]);
          else if (state.prevSnapshot?.session_id) {
            activateCompareVideo(
              state.prevSnapshot.session_id,
              state.prevSnapshot.name,
              state.prevSnapshot.meta || {}
            );
            const target = snapPending.find((a) => a.status === 'needs_review') || snapPending[0];
            if (target) jumpToAnnotation(target.id);
          }
        },
      }),
      el('button', 'btn-subtle', '×', {
        style: 'padding:2px 6px;font-size:11px;',
        onclick: async () => {
          const hadParent = Boolean(items.length);
          state.parentReview = null;
          state.prevSnapshot = null;
          state.activeParentAnnId = null;
          if (cmp.sid) exitCompareMode();
          renderAll();
          if (hadParent && state.sessionId) {
            apiFetch('/api/link-parent', {
              method: 'POST',
              body: JSON.stringify({ sid: state.sessionId, parent_video_path: null }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((b) => {
                if (b?.rev) state.lastKnownRev = b.rev;
              })
              .catch(() => {});
          }
        },
      })
    );
    parentReviewBanner.append(label, actions);
  }

  function renderComments() {
    renderParentReviewBanner();
    const openCount = state.annotations.filter((a) => a.status === 'open').length;
    countPill.textContent = String(state.annotations.length);
    updateSendButtonUI(openCount);
    btnExport.disabled =
      state.exportInFlight || !state.sessionId || state.annotations.length === 0 || Boolean(state.sidecarCorruptMsg);
    exportBtnLabel.textContent = state.exportInFlight ? t('exporting') : t('export');

    corruptBanner.classList.toggle('visible', Boolean(state.sidecarCorruptMsg));
    if (state.sidecarCorruptMsg) corruptBanner.textContent = t('corruptPrefix', state.sidecarCorruptMsg);

    const parentItems =
      (state.filterMode === 'all' || state.filterMode === 'needs_review') && state.parentReview?.items?.length
        ? state.parentReview.items
        : [];
    const visible = state.annotations.filter((a) => state.filterMode === 'all' || a.status === state.filterMode);
    commentsList.replaceChildren();
    if (!visible.length && !parentItems.length) {
      commentsList.appendChild(
        el('div', 'empty-state', null, {
          innerHTML: state.annotations.length === 0 ? t('emptyNoAnnHtml') : t('emptyFiltered'),
        })
      );
      return;
    }

    const cardBtn = (text, cls, fn, title = '') =>
      el('button', cls, text, {
        ...(title ? { title } : {}),
        onclick: (e) => {
          e.stopPropagation();
          fn();
        },
      });
    const fmtSpan = (x) => (x.end_time ? `${fmtTime(x.time)} → ${fmtTime(x.end_time)}` : fmtTime(x.time));

    if (parentItems.length) {
      commentsList.appendChild(el('div', 'parent-section-label', t('parentSectionTitle', state.parentReview.name)));
      for (const pa of parentItems) {
        const card = el(
          'div',
          `comment-card parent-card${pa.id === state.activeParentAnnId ? ' active' : ''}`,
          null,
          { onclick: () => focusParentItem(pa) }
        );
        const head = el('div', 'card-head');
        head.append(el('span', 'card-tc', fmtSpan(pa)), el('span', 'mini-badge review', state.parentReview.name));
        card.appendChild(head);
        if (pa.text) card.appendChild(el('div', 'card-body', pa.text));
        if (pa.resolution_note) card.appendChild(el('div', 'card-note', `✓ ${pa.resolution_note}`));
        const actions = el('div', 'card-actions');
        actions.append(
          cardBtn(t('approve'), 'approve', () => resolveParentItem(pa, false)),
          cardBtn(t('carryToNew'), '', () => resolveParentItem(pa, true))
        );
        card.appendChild(actions);
        commentsList.appendChild(card);
      }
    }

    const annNo = new Map(state.annotations.map((x, i) => [x, i + 1]));
    for (const a of visible) {
      const stCls = a.status === 'resolved' ? ' resolved' : a.status === 'needs_review' ? ' review' : '';
      const card = el('div', `comment-card${a.id === state.activeId ? ' active' : ''}${stCls}`, null, {
        onclick: () => jumpToAnnotation(a.id),
      });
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
        cb.append(
          el('span', 'color-dot-swatch', null, { style: `background:${a.color_sample.hex}` }),
          document.createTextNode(a.color_sample.hex)
        );
        badges.appendChild(cb);
      }
      if (a.ref_image) badges.appendChild(el('span', 'mini-badge ref', t('badgeRef')));
      const tcEl = el('span', 'card-tc', fmtSpan(a));
      tcEl.prepend(el('span', 'card-num', `#${annNo.get(a) || 0}`));
      head.append(tcEl, badges);
      card.appendChild(head);
      if (a.text) card.appendChild(el('div', 'card-body', a.text));
      if (a.resolution_note) card.appendChild(el('div', 'card-note', `✓ ${a.resolution_note}`));

      const actions = el('div', 'card-actions');
      if (sidecarMode && window.sidecar?.ui?.addArtifactComment) {
        actions.appendChild(
          cardBtn(
            '🗨️',
            '',
            () => {
              attachCommentChip(a);
              showToast(t('attachedToast'));
            },
            t('attachChipTitle')
          )
        );
      }
      const setStatus = (next) => {
        pushUndo();
        a.status = next;
        a.updated_at = new Date().toISOString();
        persistAnnotations();
        renderAll();
      };
      if (a.status === 'needs_review') {
        actions.append(
          cardBtn(t('approve'), 'approve', () => setStatus('resolved')),
          cardBtn(t('reject'), '', () => startEdit(a, true))
        );
      } else {
        actions.appendChild(
          cardBtn(a.status === 'resolved' ? t('reopen') : t('resolved'), '', () =>
            setStatus(a.status === 'resolved' ? 'open' : 'resolved')
          )
        );
        if (a.status === 'resolved') actions.appendChild(cardBtn(t('followup'), '', () => startEdit(a, true)));
      }
      actions.append(
        cardBtn(t('edit'), '', () => startEdit(a, false)),
        cardBtn(t('del'), 'danger', () => {
          pushUndo();
          state.annotations = state.annotations.filter((x) => x.id !== a.id);
          if (state.activeId === a.id) state.activeId = null;
          if (state.editingId === a.id) cancelEdit();
          persistAnnotations();
          renderAll();
        })
      );
      card.appendChild(actions);
      commentsList.appendChild(card);
    }
  }

  function fmtAnnRef(item) {
    const tc =
      item.end_time != null
        ? `${fmtTime(item.time)} → ${fmtTime(item.end_time)} (F${item.frame}–F${item.end_frame})`
        : `${fmtTime(item.time)} (Frame ${item.frame})`;
    const bx = item.box
      ? ` · Box(${item.box.x.toFixed(2)},${item.box.y.toFixed(2)},${item.box.w.toFixed(2)}×${item.box.h.toFixed(2)})`
      : '';
    const mv = item.target_box ? ` · MoveTo(${formatMoveBadge(item.box, item.target_box)})` : '';
    const ar = item.arrow
      ? ` · Arrow(${item.arrow.x1.toFixed(2)},${item.arrow.y1.toFixed(2)}→${item.arrow.x2.toFixed(2)},${item.arrow.y2.toFixed(2)})`
      : '';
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
        pageTitle: state.meta.name || 'Video Annotator',
        comment: item.text || t('defaultRegion'),
      });
    } catch {}
  }

  async function persistAnnotations() {
    if (!state.sessionId || state.sidecarCorruptMsg) return false;
    if (state.persistInFlight) {
      state.persistPending = true;
      return true;
    }
    state.persistInFlight = true;
    setLiveDot('saving');
    const targetSid = state.sessionId;
    const snapshot = state.annotations.map((a) => ({ ...a }));
    const baseSnap = { ...state.serverBaseStates };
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
      if (body.rev) state.lastKnownRev = body.rev;
      if (targetSid === state.sessionId && Array.isArray(body.document?.annotations)) {
        const sentById = new Map(snapshot.map((a) => [a.id, a]));
        const mergedById = new Map(body.document.annotations.map((a) => [a.id, a]));
        let mergedRemoteChange = false;
        for (const local of state.annotations) {
          const sent = sentById.get(local.id);
          const srv = mergedById.get(local.id);
          if (!sent || !srv) continue;
          if (local.status === sent.status && srv.status !== sent.status) {
            local.status = srv.status;
            mergedRemoteChange = true;
          }
          if (
            (local.resolution_note || '') === (sent.resolution_note || '') &&
            (srv.resolution_note || '') !== (sent.resolution_note || '')
          ) {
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
      state.persistInFlight = false;
      if (state.persistPending) {
        state.persistPending = false;
        persistAnnotations();
      }
    }
  }

  function jumpToAnnotation(id) {
    const a = state.annotations.find((x) => x.id === id);
    if (!a) return;
    state.activeParentAnnId = null;
    state.activeId = id;
    player.pause();
    seekToTime(a.time, { ensureVisible: true, centerView: true });
    renderAll();
  }

  function jumpAnnotationRelative(dir) {
    const visible = state.annotations.filter((a) => state.filterMode === 'all' || a.status === state.filterMode);
    if (!visible.length) {
      showToast(t('noAnnInFilter'));
      return;
    }
    const curIdx = visible.findIndex((a) => a.id === state.activeId);
    let nextIdx;
    if (curIdx !== -1) nextIdx = (curIdx + dir + visible.length) % visible.length;
    else {
      const curT = player.currentTime || 0;
      nextIdx =
        dir > 0
          ? visible.findIndex((a) => a.time > curT + 0.02)
          : visible.findLastIndex((a) => a.time < curT - 0.02);
      if (nextIdx === -1) nextIdx = dir > 0 ? 0 : visible.length - 1;
    }
    jumpToAnnotation(visible[nextIdx].id);
  }

  function startEdit(a, reopen = false) {
    state.editingId = a.id;
    state.reopenOnSubmit = reopen;
    state.activeId = a.id;
    player.pause();
    seekToTime(a.time, { ensureVisible: true, centerView: true });
    const tagFollowup = getLang() === 'en' ? '[Follow-up]' : '[追评]';
    commentInput.value =
      reopen && a.text && !a.text.includes(tagFollowup) ? `${a.text}\n${tagFollowup} ` : a.text || '';
    state.draftBox = a.box ? { ...a.box } : null;
    state.draftBoxFrame = a.box ? a.frame : null;
    state.draftTargetBox = a.target_box ? { ...a.target_box } : null;
    state.draftTargetBoxFrame = a.target_box ? a.frame : null;
    state.draftArrow = a.arrow ? { ...a.arrow } : null;
    state.draftArrowFrame = a.arrow ? a.frame : null;
    state.draftStrokes = Array.isArray(a.strokes) ? structuredClone(a.strokes) : [];
    state.draftStrokesFrame = state.draftStrokes.length ? a.frame : null;
    state.draftColorSample = a.color_sample ? { ...a.color_sample } : null;
    state.draftRefImage = a.ref_image || null;
    state.draftRefPreviewUrl = '';
    renderRefPreview();
    state.spanStart = a.end_time ? a.time : null;
    state.spanEnd = a.end_time || null;
    composerTc.textContent = a.end_time ? `${fmtTime(a.time)} → ${fmtTime(a.end_time)}` : fmtTime(a.time);
    submitLabel.textContent = t('saveEdit');
    btnCancelEdit.style.display = 'inline-flex';
    updateComposerControls();
    drawOverlay(true);
    commentInput.focus();
  }

  function cancelEdit() {
    state.editingId = null;
    state.reopenOnSubmit = false;
    commentInput.value = '';
    clearShapes();
    clearDraftRefImage();
    state.spanStart = null;
    state.spanEnd = null;
    invalidateTimelineText('composer');
    submitLabel.textContent = t('addComment');
    btnCancelEdit.style.display = 'none';
    updateComposerControls();
    invalidateOverlay();
    updateTimelineVisual();
  }

  async function submitComment() {
    if (state.sidecarCorruptMsg || !state.sessionId) return;
    const text = commentInput.value.trim();
    if (!text && !hasAnyDraftShape() && !state.draftRefImage) return;
    pushUndo();
    const fps = state.meta.fps || 30;
    const now = new Date().toISOString();
    let created = null;

    if (state.editingId) {
      const idx = state.annotations.findIndex((x) => x.id === state.editingId);
      if (idx >= 0) {
        const prev = state.annotations[idx];
        const nextStatus = state.reopenOnSubmit ? 'open' : prev.status;
        state.annotations[idx] = {
          ...prev,
          text,
          box: state.draftBox ? { ...state.draftBox } : null,
          target_box: state.draftTargetBox ? { ...state.draftTargetBox } : null,
          arrow: state.draftArrow ? { ...state.draftArrow } : null,
          strokes: state.draftStrokes.length ? structuredClone(state.draftStrokes) : null,
          color_sample: state.draftColorSample ? { ...state.draftColorSample } : null,
          ref_image: state.draftRefImage || null,
          end_time:
            state.spanStart !== null && state.spanEnd !== null && state.spanEnd > prev.time
              ? Number(state.spanEnd.toFixed(3))
              : null,
          end_frame:
            state.spanStart !== null && state.spanEnd !== null && state.spanEnd > prev.time
              ? Math.round(state.spanEnd * fps)
              : null,
          status: nextStatus,
          updated_at: now,
        };
        if (state.reopenOnSubmit) created = state.annotations[idx];
      }
    } else {
      const t0 = state.spanStart !== null ? state.spanStart : currentMediaTime();
      const tEnd = state.spanStart !== null && state.spanEnd !== null && state.spanEnd > t0 ? state.spanEnd : null;
      const item = {
        id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: Number(t0.toFixed(6)),
        frame: Math.floor(t0 * fps + 1e-4),
        end_time: tEnd !== null ? Number(tEnd.toFixed(6)) : null,
        end_frame: tEnd !== null ? Math.floor(tEnd * fps + 1e-4) : null,
        tag: '',
        text:
          text ||
          (state.draftTargetBox
            ? t('defaultMove', formatMoveBadge(state.draftBox, state.draftTargetBox))
            : state.draftBox && state.draftArrow
              ? t('defaultBoxArrow')
              : state.draftArrow
                ? t('defaultArrow')
                : state.draftBox
                  ? t('defaultBox')
                  : t('defaultRegion')),
        box: state.draftBox ? { ...state.draftBox } : null,
        target_box: state.draftTargetBox ? { ...state.draftTargetBox } : null,
        arrow: state.draftArrow ? { ...state.draftArrow } : null,
        strokes: state.draftStrokes.length ? structuredClone(state.draftStrokes) : null,
        color_sample: state.draftColorSample ? { ...state.draftColorSample } : null,
        ref_image: state.draftRefImage || null,
        status: 'open',
        resolution_note: '',
        created_at: now,
        updated_at: now,
      };
      state.annotations.push(item);
      state.annotations.sort((a, b) => a.time - b.time);
      state.activeId = item.id;
      created = item;
    }
    cancelEdit();
    renderAll();
    const ok = await persistAnnotations();
    if (ok && created) attachCommentChip(created);
  }

  async function uploadReferenceFile(file) {
    if (!file || !state.sessionId) return;
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type || '')) {
      showToast(t('refUploadFail', t('refTypeOnly')));
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      showToast(t('refUploadFail', t('refMaxSize')));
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
        body: JSON.stringify({ sid: state.sessionId, data_url: dataUrl, filename: file.name || 'ref.png' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      pushUndo();
      state.draftRefImage = body.ref_image;
      state.draftRefPreviewUrl = body.preview_url || dataUrl;
      renderRefPreview();
      updateComposerControls();
      showToast(t('refUploaded', body.file_name || file.name || 'image'));
    } catch (err) {
      showToast(t('refUploadFail', err?.message || String(err)));
    }
  }

  async function runExport(format) {
    closeExportMenu();
    if (state.exportInFlight || !state.sessionId || !state.annotations.length) return;
    state.exportInFlight = true;
    renderComments();
    try {
      const saved = await persistAnnotations();
      if (!saved) throw new Error(t('saveFailed'));
      const res = await apiFetch('/api/export', {
        method: 'POST',
        timeoutMs: format === 'burned_mp4' ? 300000 : 15000,
        body: JSON.stringify({ sid: state.sessionId, format }),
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
      state.exportInFlight = false;
      renderComments();
    }
  }

  // Event bindings
  document.getElementById('filterTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-filter]');
    if (!btn) return;
    state.filterMode = btn.dataset.filter;
    document.querySelectorAll('#filterTabs button').forEach((b) => b.classList.toggle('active', b === btn));
    renderComments();
  });

  function applySampledColor(hex, pt = null) {
    const cleanHex = String(hex || '').trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(cleanHex)) return false;
    const curVal = commentInput.value;
    const snap = captureUndoState();
    snap.eyedropText = curVal;
    pushUndo(snap);
    state.draftColorSample = {
      hex: cleanHex,
      x: pt && Number.isFinite(pt.x) ? Number(pt.x.toFixed(4)) : null,
      y: pt && Number.isFinite(pt.y) ? Number(pt.y.toFixed(4)) : null,
    };
    commentInput.value = curVal && !/\s$/.test(curVal) ? `${curVal} ${cleanHex} ` : `${curVal}${cleanHex} `;
    state.lastAutoCommentVal = commentInput.value;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(cleanHex).catch(() => {});
    updateComposerControls();
    commentInput.focus();
    showToast(t('eyedropPicked', cleanHex));
    return true;
  }

  async function triggerScreenEyedropper() {
    if (btnToolEye.disabled || eyeDropperBusy) return;
    const prevTool = state.drawTool === 'eyedropper' ? 'box' : state.drawTool;
    if (typeof window.EyeDropper === 'function') {
      eyeDropperBusy = true;
      updateComposerControls();
      try {
        const res = await new window.EyeDropper().open();
        if (res?.sRGBHex) applySampledColor(res.sRGBHex, null);
        state.drawTool = prevTool;
        return;
      } catch (err) {
        if (err?.name === 'AbortError') {
          state.drawTool = prevTool;
          return;
        }
      } finally {
        eyeDropperBusy = false;
        updateComposerControls();
        drawOverlay(true);
      }
    }

    if (!window.__VA_BROWSER_PLAYGROUND__) {
      eyeDropperBusy = true;
      updateComposerControls();
      try {
        const res = await apiFetch('/api/pick-color', { method: 'POST', timeoutMs: 0 });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body?.hex) {
          applySampledColor(body.hex, null);
          state.drawTool = prevTool;
          return;
        }
        if (res.ok && body?.cancelled) {
          state.drawTool = prevTool;
          return;
        }
      } catch {
      } finally {
        eyeDropperBusy = false;
        updateComposerControls();
        drawOverlay(true);
      }
    }

    state.drawTool = 'eyedropper';
    updateComposerControls();
    drawOverlay(true);
    showToast(t('toolEyeToast'));
  }

  btnToolBox.onclick = () => { state.drawTool = 'box'; updateComposerControls(); drawOverlay(true); };
  btnToolMove.onclick = () => { state.drawTool = 'move'; updateComposerControls(); drawOverlay(true); };
  btnToolArrow.onclick = () => { state.drawTool = 'arrow'; updateComposerControls(); drawOverlay(true); };
  btnToolPen.onclick = () => { state.drawTool = 'pen'; updateComposerControls(); drawOverlay(true); };
  btnToolEye.onclick = triggerScreenEyedropper;
  btnRefAttach.onclick = () => { if (!btnRefAttach.disabled) refFileInput.click(); };
  refFileInput.addEventListener('change', async () => {
    const f = refFileInput.files && refFileInput.files[0];
    refFileInput.value = '';
    if (f) await uploadReferenceFile(f);
  });
  btnRemoveRef.onclick = () => {
    if (state.draftRefImage) pushUndo();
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
    if (state.spanStart === null) {
      state.spanStart = tNow;
      state.spanEnd = null;
    } else if (state.spanEnd === null) {
      if (tNow <= state.spanStart) {
        state.spanEnd = state.spanStart;
        state.spanStart = tNow;
      } else state.spanEnd = tNow;
    } else {
      state.spanStart = null;
      state.spanEnd = null;
      clearStaleDraftOnNavigate();
    }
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

  btnExport.onclick = (e) => {
    e.stopPropagation();
    if (btnExport.disabled) return;
    closeSendModeMenu();
    const open = !exportMenu.classList.contains('open');
    exportMenu.style.left = '';
    exportMenu.style.right = '';
    exportMenu.classList.toggle('open', open);
    btnExport.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      // Clamp the menu fully inside the viewport (narrow 340px Sidecars with icon-only header buttons).
      const r = exportMenu.getBoundingClientRect();
      const vw = window.innerWidth;
      let left = r.left;
      if (left + r.width > vw - 6) left = vw - 6 - r.width;
      if (left < 6) left = Math.min(6, Math.max(0, vw - r.width));
      if (Math.abs(left - r.left) > 0.5) {
        exportMenu.style.left = `${Math.round(left - exportWrap.getBoundingClientRect().left)}px`;
        exportMenu.style.right = 'auto';
      }
    }
  };
  exportMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-export]');
    if (!btn) return;
    runExport(btn.dataset.export);
  });
  document.addEventListener('click', (e) => {
    if (exportMenu.classList.contains('open') && !exportWrap.contains(e.target)) closeExportMenu();
  });
  commentInput.addEventListener('input', () => {
    state.lastAutoCommentVal = null;
    updateComposerControls();
  });
  commentInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      submitComment();
    }
  });

  return {
    syncServerBaseStates,
    captureUndoState,
    pushUndo,
    clearUndoHistory,
    restoreDraftSnapshot,
    performUndo,
    performRedo,
    renderRefPreview,
    clearDraftRefImage,
    updateComposerControls,
    updateSendButtonUI,
    syncAiWaiter,
    syncHostTarget,
    renderComments,
    attachCommentChip,
    persistAnnotations,
    jumpToAnnotation,
    jumpAnnotationRelative,
    startEdit,
    cancelEdit,
    submitComment,
    sendBatchToAI,
    applySampledColor,
    triggerScreenEyedropper,
    closeExportMenu,
    closeSendModeMenu,
  };
}
