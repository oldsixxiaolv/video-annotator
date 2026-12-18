/**
 * Interactive canvas overlay controller: renders saved annotations, parent-review guides,
 * AI auto-diff boxes, and draft shapes, plus pointer drawing/resizing/moving/eyedropper.
 */
import { fmtTime } from './timeline_math.js';
import { hitTestBoxHandles } from './canvas_draw.js';

export function createCanvasEditorController({
  dom,
  state,
  cmp,
  t,
  showToast,
  drawer,
  currentMediaTime,
  currentFrameIndex,
  getActiveAutoDiffRegions,
  resizeCanvas,
  togglePlayPause,
  captureUndoState,
  pushUndo,
  updateComposerControls,
  renderAll,
}) {
  const { overlay, ctx, commentInput, btnGridMode } = dom;
  const {
    drawBox,
    drawArrow,
    isFrameInAnn,
    drawTargetMove,
    drawStrokes,
    drawAlignmentGrid,
    relCoords,
    sampleVideoPixelHex,
  } = drawer;

  let lastOverlayKey = '';
  let hoverDrawRaf = null;

  function scheduleHoverDraw() {
    if (hoverDrawRaf !== null) return;
    hoverDrawRaf = requestAnimationFrame(() => {
      hoverDrawRaf = null;
      if (!state.boxDragging) drawOverlay(false);
    });
  }

  function invalidateOverlay() {
    lastOverlayKey = '';
  }

  function clearShapes() {
    state.draftBox = null;
    state.draftBoxFrame = null;
    state.draftTargetBox = null;
    state.draftTargetBoxFrame = null;
    state.draftArrow = null;
    state.draftArrowFrame = null;
    state.draftStrokes = [];
    state.draftStrokesFrame = null;
    state.activePenStroke = null;
    state.draftColorSample = null;
  }

  function hasAnyDraftShape() {
    return Boolean(state.draftBox || state.draftTargetBox || state.draftArrow || state.draftStrokes.length);
  }

  function clearStaleDraftOnNavigate() {
    if (state.editingId !== null || state.spanStart !== null) return;
    const f = currentFrameIndex();
    let changed = false;
    if (state.draftBox && state.draftBoxFrame !== null && state.draftBoxFrame !== f) {
      state.draftBox = null;
      state.draftBoxFrame = null;
      changed = true;
    }
    if (state.draftTargetBox && state.draftTargetBoxFrame !== null && state.draftTargetBoxFrame !== f) {
      state.draftTargetBox = null;
      state.draftTargetBoxFrame = null;
      changed = true;
    }
    if (state.draftArrow && state.draftArrowFrame !== null && state.draftArrowFrame !== f) {
      state.draftArrow = null;
      state.draftArrowFrame = null;
      changed = true;
    }
    if (state.draftStrokes.length && state.draftStrokesFrame !== null && state.draftStrokesFrame !== f) {
      state.draftStrokes = [];
      state.draftStrokesFrame = null;
      changed = true;
    }
    if (changed) updateComposerControls();
  }

  function updateGridButtonUI() {
    if (!btnGridMode) return;
    const labelKey =
      state.gridMode === 'fine'
        ? 'gridFine'
        : state.gridMode === 'thirds'
          ? 'gridThirds'
          : state.gridMode === 'off'
            ? 'gridOff'
            : 'gridAuto';
    btnGridMode.textContent = t(labelKey);
    btnGridMode.title = t('gridTitle');
    btnGridMode.classList.toggle('active', state.gridMode === 'fine' || state.gridMode === 'thirds');
  }

  function cycleGridMode() {
    const order = ['auto', 'fine', 'thirds', 'off'];
    state.gridMode = order[(order.indexOf(state.gridMode) + 1) % order.length];
    try { localStorage.setItem('va.gridMode', state.gridMode); } catch {}
    updateGridButtonUI();
    drawOverlay(true);
    showToast(t('gridSwitched', btnGridMode.textContent));
  }

  function drawOverlay(force = false) {
    if ((window.devicePixelRatio || 1) !== state.lastDpr) {
      resizeCanvas();
      return;
    }
    const fIdx = currentFrameIndex();
    const pLen = state.parentReview?.items?.length || 0;
    const hoverKey =
      state.hoverOverlayPt && (state.drawTool === 'box' || state.drawTool === 'move')
        ? `${Math.round(state.hoverOverlayPt.x * 200)},${Math.round(state.hoverOverlayPt.y * 200)}`
        : '';
    const diffActiveKey = cmp.sid && !cmp.peekHidden && cmp.autoDiff ? (cmp.autoDiff.changed_segments?.length || 1) : 0;
    const key = `${fIdx}|${overlay.width}x${overlay.height}|${state.activeId || ''}|${state.activeParentAnnId || ''}:${pLen}|${state.editingId || ''}|${state.spanStart ?? ''}|${state.draftBox ? 1 : 0}|${state.draftTargetBox ? 1 : 0}|${state.draftArrow ? 1 : 0}|${state.draftStrokes.length}|${state.annotations.length}|${state.gridMode}|${state.drawTool}|${hoverKey}|d${diffActiveKey}`;
    if (!force && !state.boxDragging && key === lastOverlayKey) return;
    lastOverlayKey = key;

    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const activeGuideBox = state.draftTargetBox || state.draftBox || null;
    drawAlignmentGrid(state.gridMode, activeGuideBox, state.hoverOverlayPt);

    for (const a of state.annotations) {
      const hasVisual = Boolean(a.box || a.target_box || a.arrow || (Array.isArray(a.strokes) && a.strokes.length));
      if (a.id === state.editingId || !hasVisual || !isFrameInAnn(a, fIdx)) continue;
      const sel = a.id === state.activeId;
      const stroke = sel
        ? '#f43f5e'
        : a.status === 'resolved'
          ? '#22c55e'
          : a.status === 'needs_review'
            ? '#38bdf8'
            : '#f59e0b';
      const fill = sel
        ? 'rgba(244,63,94,0.14)'
        : a.status === 'resolved'
          ? 'rgba(34,197,94,0.10)'
          : a.status === 'needs_review'
            ? 'rgba(56,189,248,0.12)'
            : 'rgba(245,158,11,0.12)';
      if (a.box) drawBox(a.box, stroke, fill, fmtTime(a.time));
      if (a.target_box) drawTargetMove(a.box, a.target_box, '#22c55e', 'rgba(34,197,94,0.12)');
      if (a.arrow) drawArrow(a.arrow, stroke, a.box ? '' : fmtTime(a.time));
      if (Array.isArray(a.strokes) && a.strokes.length) drawStrokes(a.strokes, stroke);
    }

    if (state.activeParentAnnId && state.parentReview?.items) {
      const pa = state.parentReview.items.find((x) => x.id === state.activeParentAnnId);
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

    const autoDiffHits = getActiveAutoDiffRegions(currentMediaTime());
    if (autoDiffHits.length) {
      const dpr = window.devicePixelRatio || 1;
      ctx.save();
      ctx.setLineDash([5 * dpr, 4 * dpr]);
      autoDiffHits.forEach((hit, idx) => {
        drawBox(hit.box, '#ef4444', 'rgba(239,68,68,0.09)', idx === 0 ? t('autoDiffLabel', hit.pctLabel) : '');
      });
      ctx.restore();
    }

    if (
      state.draftBox &&
      (state.editingId !== null || state.draftBoxFrame === null || fIdx === state.draftBoxFrame || state.spanStart !== null)
    ) {
      const vw = state.meta.width || 1920;
      const vh = state.meta.height || 1080;
      const dimTag =
        state.draftBox.w > 0.005 && state.draftBox.h > 0.005
          ? `${t('draftTag')} · ${Math.round(state.draftBox.w * vw)}×${Math.round(state.draftBox.h * vh)}px`
          : t('draftTag');
      drawBox(state.draftBox, '#3b82f6', 'rgba(59,130,246,0.14)', dimTag);
      const dpr = window.devicePixelRatio || 1;
      const hs = 6 * dpr;
      ctx.save();
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.6 * dpr;
      for (const [hx, hy] of [
        [state.draftBox.x, state.draftBox.y],
        [state.draftBox.x + state.draftBox.w, state.draftBox.y],
        [state.draftBox.x, state.draftBox.y + state.draftBox.h],
        [state.draftBox.x + state.draftBox.w, state.draftBox.y + state.draftBox.h],
      ]) {
        ctx.fillRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
        ctx.strokeRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
      }
      ctx.restore();
    }

    if (
      state.draftTargetBox &&
      (state.editingId !== null ||
        state.draftTargetBoxFrame === null ||
        fIdx === state.draftTargetBoxFrame ||
        state.spanStart !== null)
    ) {
      drawTargetMove(state.draftBox, state.draftTargetBox, '#22c55e', 'rgba(34,197,94,0.14)');
      const dpr = window.devicePixelRatio || 1;
      const hs = 6 * dpr;
      ctx.save();
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1.6 * dpr;
      for (const [hx, hy] of [
        [state.draftTargetBox.x, state.draftTargetBox.y],
        [state.draftTargetBox.x + state.draftTargetBox.w, state.draftTargetBox.y],
        [state.draftTargetBox.x, state.draftTargetBox.y + state.draftTargetBox.h],
        [state.draftTargetBox.x + state.draftTargetBox.w, state.draftTargetBox.y + state.draftTargetBox.h],
      ]) {
        ctx.fillRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
        ctx.strokeRect(hx * overlay.width - hs / 2, hy * overlay.height - hs / 2, hs, hs);
      }
      ctx.restore();
    }

    if (
      state.draftArrow &&
      (state.editingId !== null || state.draftArrowFrame === null || fIdx === state.draftArrowFrame || state.spanStart !== null)
    ) {
      drawArrow(state.draftArrow, '#3b82f6', state.draftBox ? '' : t('draftTag'));
      const dpr = window.devicePixelRatio || 1;
      ctx.save();
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.6 * dpr;
      for (const [hx, hy] of [
        [state.draftArrow.x1, state.draftArrow.y1],
        [state.draftArrow.x2, state.draftArrow.y2],
      ]) {
        ctx.beginPath();
        ctx.arc(hx * overlay.width, hy * overlay.height, 3.6 * dpr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    if (
      state.draftStrokes.length &&
      (state.editingId !== null || state.draftStrokesFrame === null || fIdx === state.draftStrokesFrame || state.spanStart !== null)
    ) {
      drawStrokes(state.draftStrokes, '#f97316');
    }
  }

  function hitTestDraftShape(pt, fIdx) {
    if (state.drawTool === 'pen' || state.drawTool === 'eyedropper') return null;
    const targetVis =
      state.draftTargetBox &&
      (state.editingId !== null || state.draftTargetBoxFrame === null || fIdx === state.draftTargetBoxFrame || state.spanStart !== null);
    if (targetVis) {
      const thit = hitTestBoxHandles(state.draftTargetBox, pt, 'target');
      if (thit) return thit;
    }
    const arrowVis =
      state.draftArrow &&
      (state.editingId !== null || state.draftArrowFrame === null || fIdx === state.draftArrowFrame || state.spanStart !== null);
    if (arrowVis) {
      if (Math.hypot(pt.x - state.draftArrow.x1, pt.y - state.draftArrow.y1) < 0.028) {
        return { kind: 'arrow-p1', orig: { ...state.draftArrow } };
      }
      if (Math.hypot(pt.x - state.draftArrow.x2, pt.y - state.draftArrow.y2) < 0.028) {
        return { kind: 'arrow-p2', orig: { ...state.draftArrow } };
      }
    }
    const boxVis =
      state.draftBox &&
      (state.editingId !== null || state.draftBoxFrame === null || fIdx === state.draftBoxFrame || state.spanStart !== null);
    if (boxVis) {
      const bhit = hitTestBoxHandles(state.draftBox, pt, 'box');
      if (bhit) return bhit;
    }
    return null;
  }

  function hitTestSavedAnnotation(pt, fIdx) {
    for (let i = state.annotations.length - 1; i >= 0; i--) {
      const a = state.annotations[i];
      if (a.id === state.editingId || !isFrameInAnn(a, fIdx)) continue;
      if (a.box && pt.x >= a.box.x && pt.x <= a.box.x + a.box.w && pt.y >= a.box.y && pt.y <= a.box.y + a.box.h) {
        return a;
      }
      if (a.arrow) {
        const vx = a.arrow.x2 - a.arrow.x1;
        const vy = a.arrow.y2 - a.arrow.y1;
        const l2 = vx * vx + vy * vy || 1e-6;
        const u = Math.min(1, Math.max(0, ((pt.x - a.arrow.x1) * vx + (pt.y - a.arrow.y1) * vy) / l2));
        if (Math.hypot(pt.x - (a.arrow.x1 + u * vx), pt.y - (a.arrow.y1 + u * vy)) < 0.025) return a;
      }
    }
    return null;
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || state.sidecarCorruptMsg) return;
    dom.player.pause();
    const pt = relCoords(e);
    if (state.drawTool === 'eyedropper') {
      const hex = sampleVideoPixelHex(pt);
      if (!hex) {
        showToast(t('eyedropFailed'));
        return;
      }
      const curVal = commentInput.value;
      const snap = captureUndoState();
      snap.eyedropText = curVal;
      pushUndo(snap);
      state.draftColorSample = { hex, x: Number(pt.x.toFixed(4)), y: Number(pt.y.toFixed(4)) };
      commentInput.value = curVal && !/\s$/.test(curVal) ? `${curVal} ${hex} ` : `${curVal}${hex} `;
      state.lastAutoCommentVal = commentInput.value;
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(hex).catch(() => {});
      updateComposerControls();
      commentInput.focus();
      showToast(t('eyedropPicked', hex));
      return;
    }
    if (hoverDrawRaf !== null) {
      cancelAnimationFrame(hoverDrawRaf);
      hoverDrawRaf = null;
    }
    state.dragUndoSnap = captureUndoState();
    state.boxDragging = true;
    state.dragPointerId = e.pointerId;
    state.dragOrigin = pt;
    const fIdx = currentFrameIndex();
    state.dragEditMode = hitTestDraftShape(state.dragOrigin, fIdx);
    if (!state.dragEditMode) {
      if (state.drawTool === 'arrow') {
        state.draftArrow = { x1: state.dragOrigin.x, y1: state.dragOrigin.y, x2: state.dragOrigin.x, y2: state.dragOrigin.y };
        state.draftArrowFrame = fIdx;
      } else if (state.drawTool === 'pen') {
        state.activePenStroke = { color: '#f97316', width: 3, points: [{ x: state.dragOrigin.x, y: state.dragOrigin.y }] };
        state.draftStrokes.push(state.activePenStroke);
        state.draftStrokesFrame = fIdx;
      } else if (state.drawTool === 'move') {
        if (!state.draftBox) {
          state.draftBox = { x: state.dragOrigin.x, y: state.dragOrigin.y, w: 0, h: 0 };
          state.draftBoxFrame = fIdx;
        } else {
          state.draftTargetBox = { x: state.dragOrigin.x, y: state.dragOrigin.y, w: 0, h: 0 };
          state.draftTargetBoxFrame = fIdx;
        }
      } else {
        state.draftBox = { x: state.dragOrigin.x, y: state.dragOrigin.y, w: 0, h: 0 };
        state.draftBoxFrame = fIdx;
      }
    }
    overlay.setPointerCapture(e.pointerId);
    drawOverlay(true);
  });

  overlay.addEventListener('pointermove', (e) => {
    const cur = relCoords(e, Boolean(e.shiftKey));
    state.hoverOverlayPt = cur;
    if (!state.boxDragging) {
      const hit = hitTestDraftShape(cur, currentFrameIndex());
      overlay.style.cursor =
        state.drawTool === 'eyedropper' ? 'copy' : !hit ? 'crosshair' : hit.kind.endsWith('-move') ? 'move' : 'grab';
      if (state.gridMode !== 'off' && (state.drawTool === 'box' || state.drawTool === 'move')) scheduleHoverDraw();
      return;
    }
    const mode = state.dragEditMode;
    if (mode) {
      if (mode.kind === 'arrow-p1') {
        state.draftArrow = { ...mode.orig, x1: cur.x, y1: cur.y };
      } else if (mode.kind === 'arrow-p2') {
        state.draftArrow = { ...mode.orig, x2: cur.x, y2: cur.y };
      } else if (mode.kind === 'box-corner') {
        state.draftBox = {
          x: Math.min(mode.ax, cur.x),
          y: Math.min(mode.ay, cur.y),
          w: Math.max(0.012, Math.abs(cur.x - mode.ax)),
          h: Math.max(0.012, Math.abs(cur.y - mode.ay)),
        };
      } else if (mode.kind === 'box-move') {
        state.draftBox = {
          x: Math.min(1 - mode.w, Math.max(0, cur.x - mode.dx)),
          y: Math.min(1 - mode.h, Math.max(0, cur.y - mode.dy)),
          w: mode.w,
          h: mode.h,
        };
      } else if (mode.kind === 'target-corner') {
        state.draftTargetBox = {
          x: Math.min(mode.ax, cur.x),
          y: Math.min(mode.ay, cur.y),
          w: Math.max(0.012, Math.abs(cur.x - mode.ax)),
          h: Math.max(0.012, Math.abs(cur.y - mode.ay)),
        };
      } else if (mode.kind === 'target-move') {
        state.draftTargetBox = {
          x: Math.min(1 - mode.w, Math.max(0, cur.x - mode.dx)),
          y: Math.min(1 - mode.h, Math.max(0, cur.y - mode.dy)),
          w: mode.w,
          h: mode.h,
        };
      }
      drawOverlay(true);
      return;
    }
    if (state.drawTool === 'arrow') {
      state.draftArrow = { x1: state.dragOrigin.x, y1: state.dragOrigin.y, x2: cur.x, y2: cur.y };
    } else if (state.drawTool === 'pen' && state.activePenStroke) {
      const pts = state.activePenStroke.points;
      const prev = pts[pts.length - 1];
      if (pts.length < 160 && Math.hypot(cur.x - prev.x, cur.y - prev.y) >= 0.004) {
        pts.push({ x: cur.x, y: cur.y });
      }
    } else if (state.drawTool === 'move' && state.draftTargetBox && state.draftTargetBoxFrame !== null) {
      state.draftTargetBox = {
        x: Math.min(state.dragOrigin.x, cur.x),
        y: Math.min(state.dragOrigin.y, cur.y),
        w: Math.abs(cur.x - state.dragOrigin.x),
        h: Math.abs(cur.y - state.dragOrigin.y),
      };
    } else {
      state.draftBox = {
        x: Math.min(state.dragOrigin.x, cur.x),
        y: Math.min(state.dragOrigin.y, cur.y),
        w: Math.abs(cur.x - state.dragOrigin.x),
        h: Math.abs(cur.y - state.dragOrigin.y),
      };
    }
    drawOverlay(true);
  });

  overlay.addEventListener('pointerleave', () => {
    if (hoverDrawRaf !== null) {
      cancelAnimationFrame(hoverDrawRaf);
      hoverDrawRaf = null;
    }
    if (!state.boxDragging && state.hoverOverlayPt) {
      state.hoverOverlayPt = null;
      drawOverlay(true);
    }
  });

  function cancelCanvasDrag(e) {
    if (!state.boxDragging) return;
    const preSnap = state.dragUndoSnap;
    const pid = state.dragPointerId;
    state.boxDragging = false;
    state.dragPointerId = null;
    state.dragUndoSnap = null;
    state.dragEditMode = null;
    state.activePenStroke = null;
    if (pid !== null) {
      try { overlay.releasePointerCapture(e?.pointerId ?? pid); } catch {}
    }
    if (preSnap) {
      state.draftBox = preSnap.draftBox ? { ...preSnap.draftBox } : null;
      state.draftBoxFrame = preSnap.draftBoxFrame ?? null;
      state.draftTargetBox = preSnap.draftTargetBox ? { ...preSnap.draftTargetBox } : null;
      state.draftTargetBoxFrame = preSnap.draftTargetBoxFrame ?? null;
      state.draftArrow = preSnap.draftArrow ? { ...preSnap.draftArrow } : null;
      state.draftArrowFrame = preSnap.draftArrowFrame ?? null;
      state.draftStrokes = Array.isArray(preSnap.draftStrokes) ? structuredClone(preSnap.draftStrokes) : [];
      state.draftStrokesFrame = preSnap.draftStrokesFrame ?? null;
    }
    updateComposerControls();
    drawOverlay(true);
  }
  overlay.addEventListener('pointercancel', cancelCanvasDrag);
  overlay.addEventListener('lostpointercapture', () => {
    if (!state.boxDragging) return;
    const preSnap = state.dragUndoSnap;
    const wasEdit = state.dragEditMode;
    state.boxDragging = false;
    state.dragPointerId = null;
    state.dragUndoSnap = null;
    state.dragEditMode = null;
    state.activePenStroke = null;
    const hasValidBox = Boolean(state.draftBox && state.draftBox.w >= 0.012 && state.draftBox.h >= 0.012);
    const hasValidTarget = Boolean(state.draftTargetBox && state.draftTargetBox.w >= 0.012 && state.draftTargetBox.h >= 0.012);
    const hasValidArrow = Boolean(
      state.draftArrow && Math.hypot(state.draftArrow.x2 - state.draftArrow.x1, state.draftArrow.y2 - state.draftArrow.y1) >= 0.015
    );
    const hasValidPen = Boolean(state.draftStrokes.length && state.draftStrokes[state.draftStrokes.length - 1]?.points?.length >= 2);
    const keepCurrent =
      Boolean(wasEdit) ||
      (state.drawTool === 'arrow' && hasValidArrow) ||
      (state.drawTool === 'pen' && hasValidPen) ||
      (state.drawTool === 'move' && (hasValidTarget || hasValidBox)) ||
      (state.drawTool === 'box' && hasValidBox);
    if (keepCurrent) {
      if (preSnap) pushUndo(preSnap);
    } else if (preSnap) {
      state.draftBox = preSnap.draftBox ? { ...preSnap.draftBox } : null;
      state.draftBoxFrame = preSnap.draftBoxFrame ?? null;
      state.draftTargetBox = preSnap.draftTargetBox ? { ...preSnap.draftTargetBox } : null;
      state.draftTargetBoxFrame = preSnap.draftTargetBoxFrame ?? null;
      state.draftArrow = preSnap.draftArrow ? { ...preSnap.draftArrow } : null;
      state.draftArrowFrame = preSnap.draftArrowFrame ?? null;
      state.draftStrokes = Array.isArray(preSnap.draftStrokes) ? structuredClone(preSnap.draftStrokes) : [];
      state.draftStrokesFrame = preSnap.draftStrokesFrame ?? null;
    }
    updateComposerControls();
    drawOverlay(true);
  });

  overlay.addEventListener('pointerup', (e) => {
    if (!state.boxDragging) return;
    state.boxDragging = false;
    state.dragPointerId = null;
    const preSnap = state.dragUndoSnap;
    const wasEdit = state.dragEditMode;
    state.dragUndoSnap = null;
    state.dragEditMode = null;
    try { overlay.releasePointerCapture(e.pointerId); } catch {}
    if (wasEdit) {
      const endPt = relCoords(e);
      if (Math.hypot(endPt.x - state.dragOrigin.x, endPt.y - state.dragOrigin.y) > 0.003 && preSnap) pushUndo(preSnap);
      updateComposerControls();
      drawOverlay(true);
      return;
    }
    let drewShape = false;
    if (state.drawTool === 'arrow') {
      if (!state.draftArrow || Math.hypot(state.draftArrow.x2 - state.draftArrow.x1, state.draftArrow.y2 - state.draftArrow.y1) < 0.015) {
        state.draftArrow = preSnap ? preSnap.draftArrow : null;
        state.draftArrowFrame = preSnap ? preSnap.draftArrowFrame : null;
        const hitAnn = hitTestSavedAnnotation(state.dragOrigin, currentFrameIndex());
        if (hitAnn) {
          state.activeId = hitAnn.id;
          renderAll();
        } else {
          togglePlayPause();
        }
      } else {
        drewShape = true;
        commentInput.focus();
      }
    } else if (state.drawTool === 'pen') {
      const stroke = state.activePenStroke;
      state.activePenStroke = null;
      if (!stroke || stroke.points.length < 2) {
        state.draftStrokes = preSnap ? structuredClone(preSnap.draftStrokes) : [];
        state.draftStrokesFrame = preSnap ? preSnap.draftStrokesFrame : null;
        const hitAnn = hitTestSavedAnnotation(state.dragOrigin, currentFrameIndex());
        if (hitAnn) {
          state.activeId = hitAnn.id;
          renderAll();
        } else {
          togglePlayPause();
        }
      } else {
        if (state.draftStrokes.length > 24) state.draftStrokes = state.draftStrokes.slice(-24);
        drewShape = true;
        commentInput.focus();
      }
    } else if (state.drawTool === 'move') {
      const wasSettingTarget = Boolean(preSnap && preSnap.draftBox);
      if (wasSettingTarget) {
        if (!state.draftTargetBox || state.draftTargetBox.w < 0.012 || state.draftTargetBox.h < 0.012) {
          if (state.draftBox && Math.hypot(relCoords(e).x - state.dragOrigin.x, relCoords(e).y - state.dragOrigin.y) < 0.012) {
            const endPt = relCoords(e);
            state.draftTargetBox = {
              x: Math.min(1 - state.draftBox.w, Math.max(0, endPt.x - state.draftBox.w / 2)),
              y: Math.min(1 - state.draftBox.h, Math.max(0, endPt.y - state.draftBox.h / 2)),
              w: state.draftBox.w,
              h: state.draftBox.h,
            };
            state.draftTargetBoxFrame = currentFrameIndex();
            drewShape = true;
            commentInput.focus();
          } else {
            state.draftTargetBox = preSnap ? preSnap.draftTargetBox : null;
            state.draftTargetBoxFrame = preSnap ? preSnap.draftTargetBoxFrame : null;
          }
        } else {
          drewShape = true;
          commentInput.focus();
        }
      } else if (!state.draftBox || state.draftBox.w < 0.012 || state.draftBox.h < 0.012) {
        state.draftBox = preSnap ? preSnap.draftBox : null;
        state.draftBoxFrame = preSnap ? preSnap.draftBoxFrame : null;
        togglePlayPause();
      } else {
        drewShape = true;
        showToast(t('moveNeedSource'), 2800);
      }
    } else {
      if (!state.draftBox || state.draftBox.w < 0.012 || state.draftBox.h < 0.012) {
        state.draftBox = preSnap ? preSnap.draftBox : null;
        state.draftBoxFrame = preSnap ? preSnap.draftBoxFrame : null;
        const hitAnn = hitTestSavedAnnotation(state.dragOrigin, currentFrameIndex());
        if (hitAnn) {
          state.activeId = hitAnn.id;
          renderAll();
        } else {
          togglePlayPause();
        }
      } else {
        drewShape = true;
        commentInput.focus();
      }
    }
    if (drewShape && preSnap) pushUndo(preSnap);
    updateComposerControls();
    drawOverlay(true);
  });

  btnGridMode.onclick = cycleGridMode;

  return {
    drawOverlay,
    invalidateOverlay,
    clearShapes,
    hasAnyDraftShape,
    clearStaleDraftOnNavigate,
    updateGridButtonUI,
    cycleGridMode,
  };
}
