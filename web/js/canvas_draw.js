/**
 * Canvas 2D annotation geometry rendering, alignment grid, color eyedropper, and box handle hit-testing.
 */

export function hitTestBoxHandles(box, pt, prefix) {
  const x1 = box.x, y1 = box.y, x2 = box.x + box.w, y2 = box.y + box.h;
  const corners = [
    ['nw', x1, y1, x2, y2],
    ['ne', x2, y1, x1, y2],
    ['sw', x1, y2, x2, y1],
    ['se', x2, y2, x1, y1],
  ];
  for (const [c, cx, cy, ax, ay] of corners) {
    if (Math.hypot(pt.x - cx, pt.y - cy) < 0.026) return { kind: `${prefix}-corner`, corner: c, ax, ay };
  }
  if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) {
    return { kind: `${prefix}-move`, dx: pt.x - x1, dy: pt.y - y1, w: box.w, h: box.h };
  }
  return null;
}

export function createCanvasDrawer({ ctx, overlay, player, getMeta, getDrawState, t }) {
  function traceRoundedRect(x, y, w, h, r) {
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, r);
    else ctx.rect(x, y, w, h);
  }

  function drawBox(box, stroke, fill, label) {
    const dpr = window.devicePixelRatio || 1;
    const w = overlay.width, h = overlay.height;
    const x = box.x * w, y = box.y * h, bw = box.w * w, bh = box.h * h;
    ctx.save();
    ctx.fillStyle = fill; ctx.strokeStyle = stroke; ctx.lineWidth = 2 * dpr;
    traceRoundedRect(x, y, bw, bh, 4 * dpr);
    ctx.fill(); ctx.stroke();
    if (label) {
      ctx.font = `500 ${11 * dpr}px ui-monospace, Menlo, monospace`;
      const padX = 6 * dpr;
      const tw = ctx.measureText(label).width + padX * 2;
      const th = 18 * dpr;
      const lx = Math.min(Math.max(0, w - tw), Math.max(0, x));
      const ly = Math.max(0, y - th - 3 * dpr);
      ctx.fillStyle = stroke;
      traceRoundedRect(lx, ly, tw, th, 4 * dpr);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(label, lx + padX, ly + 12.5 * dpr);
    }
    ctx.restore();
  }

  function drawArrow(arrow, stroke, label) {
    const dpr = window.devicePixelRatio || 1;
    const w = overlay.width, h = overlay.height;
    const x1 = arrow.x1 * w, y1 = arrow.y1 * h, x2 = arrow.x2 * w, y2 = arrow.y2 * h;
    const dist = Math.hypot(x2 - x1, y2 - y1);
    if (dist < 3 * dpr) return;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = Math.min(dist * 0.55, 14 * dpr);
    const spread = Math.PI / 6.4;
    const sx = x2 - headLen * 0.65 * Math.cos(angle);
    const sy = y2 - headLen * 0.65 * Math.sin(angle);

    ctx.save();
    ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 5 * dpr; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(sx, sy); ctx.stroke();
    ctx.strokeStyle = stroke; ctx.lineWidth = 2.8 * dpr;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(sx, sy); ctx.stroke();
    ctx.fillStyle = stroke;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - spread), y2 - headLen * Math.sin(angle - spread));
    ctx.lineTo(x2 - headLen * Math.cos(angle + spread), y2 - headLen * Math.sin(angle + spread));
    ctx.closePath(); ctx.fill();
    if (label) {
      ctx.font = `500 ${11 * dpr}px ui-monospace, Menlo, monospace`;
      const padX = 6 * dpr;
      const tw = ctx.measureText(label).width + padX * 2;
      const th = 18 * dpr;
      const lx = Math.min(w - tw, Math.max(0, x1 - tw / 2));
      const ly = Math.max(0, y1 - th - 6 * dpr);
      ctx.fillStyle = stroke;
      traceRoundedRect(lx, ly, tw, th, 4 * dpr);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(label, lx + padX, ly + 12.5 * dpr);
    }
    ctx.restore();
  }

  function isFrameInAnn(a, frameIdx) {
    const fps = getMeta().fps || 30;
    const s = typeof a.frame === 'number' ? a.frame : Math.round((a.time || 0) * fps);
    if (a.end_time && a.end_time > a.time) {
      const e = typeof a.end_frame === 'number' ? a.end_frame : Math.round(a.end_time * fps);
      return frameIdx >= s && frameIdx <= e;
    }
    return frameIdx === s;
  }

  function formatMoveBadge(srcBox, dstBox) {
    if (!dstBox) return '';
    const vw = getMeta().width || overlay.width || 1920;
    const vh = getMeta().height || overlay.height || 1080;
    if (!srcBox) return t('targetTag');
    const dx = Math.round(((dstBox.x + dstBox.w / 2) - (srcBox.x + srcBox.w / 2)) * vw);
    const dy = Math.round(((dstBox.y + dstBox.h / 2) - (srcBox.y + srcBox.h / 2)) * vh);
    const sx = dstBox.w / Math.max(0.001, srcBox.w);
    const sy = dstBox.h / Math.max(0.001, srcBox.h);
    const sc = Math.abs(sx - 1) > 0.04 || Math.abs(sy - 1) > 0.04 ? ` · ${((sx + sy) / 2).toFixed(2)}×` : '';
    return `${dx >= 0 ? '+' : ''}${dx}px, ${dy >= 0 ? '+' : ''}${dy}px${sc}`;
  }

  function drawTargetMove(srcBox, dstBox, stroke = '#22c55e', fill = 'rgba(34,197,94,0.13)', label = '') {
    if (!dstBox) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.setLineDash([6 * dpr, 4 * dpr]);
    drawBox(dstBox, stroke, fill, label || formatMoveBadge(srcBox, dstBox));
    if (srcBox) {
      drawArrow(
        { x1: srcBox.x + srcBox.w / 2, y1: srcBox.y + srcBox.h / 2, x2: dstBox.x + dstBox.w / 2, y2: dstBox.y + dstBox.h / 2 },
        stroke,
        ''
      );
    }
    ctx.restore();
  }

  function drawStrokes(strokes, fallbackColor = '#f97316') {
    if (!Array.isArray(strokes) || !strokes.length) return;
    const dpr = window.devicePixelRatio || 1;
    const w = overlay.width, h = overlay.height;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
      const lw = Math.max(2, Number(s.width) || 3) * dpr;
      ctx.beginPath();
      ctx.moveTo(s.points[0].x * w, s.points[0].y * h);
      for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x * w, s.points[i].y * h);
      ctx.strokeStyle = 'rgba(0,0,0,0.45)';
      ctx.lineWidth = lw + 2 * dpr;
      ctx.stroke();
      ctx.strokeStyle = s.color || fallbackColor;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawAlignmentGrid(mode, activeGuideBox = null, cursorPt = null) {
    const showGrid =
      mode === 'fine' ||
      mode === 'thirds' ||
      (mode === 'auto' &&
        (getDrawState().boxDragging ||
          Boolean(getDrawState().draftBox || getDrawState().draftTargetBox) ||
          (getDrawState().hoverOverlayPt && (getDrawState().drawTool === 'box' || getDrawState().drawTool === 'move'))));
    if (!showGrid) return;
    const dpr = window.devicePixelRatio || 1;
    const w = overlay.width, h = overlay.height;
    if (w < 40 || h < 40) return;
    const divs = mode === 'thirds' ? 3 : 12;
    const vw = getMeta().width || Math.round(w / dpr) || 1920;
    const vh = getMeta().height || Math.round(h / dpr) || 1080;

    ctx.save();
    // 1. Fine 12x12 subdivisions (with dark under-stroke for contrast on both light & dark footage)
    if (divs === 12) {
      ctx.lineWidth = 1 * dpr;
      for (let i = 1; i < 12; i++) {
        if (i % 4 === 0 || i === 6) continue;
        const x = Math.round((w * i) / 12) + 0.5;
        const y = Math.round((h * i) / 12) + 0.5;
        ctx.strokeStyle = 'rgba(0,0,0,0.22)';
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,0.16)';
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      }
    }
    // 2. Major 3x3 rule-of-thirds lines
    ctx.lineWidth = 1.2 * dpr;
    for (const frac of [1 / 3, 2 / 3]) {
      const x = Math.round(w * frac) + 0.5;
      const y = Math.round(h * frac) + 0.5;
      ctx.strokeStyle = 'rgba(0,0,0,0.32)';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.34)';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    // 3. Center 50% crosshair
    ctx.save();
    ctx.setLineDash([5 * dpr, 4 * dpr]);
    ctx.strokeStyle = 'rgba(56,189,248,0.52)';
    ctx.lineWidth = 1.2 * dpr;
    const cx = Math.round(w * 0.5) + 0.5, cy = Math.round(h * 0.5) + 0.5;
    ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.moveTo(0, cy); ctx.lineTo(w, cy); ctx.stroke();
    ctx.restore();

    // 4. Pixel ruler ticks on top & left edges when fine grid is active
    if (divs === 12 && w >= 240 * dpr) {
      ctx.font = `500 ${9.5 * dpr}px ui-monospace, Menlo, monospace`;
      ctx.fillStyle = 'rgba(255,255,255,0.72)';
      for (const f of [0.25, 0.5, 0.75]) {
        const tx = Math.round(w * f);
        const ty = Math.round(h * f);
        ctx.fillText(`${Math.round(vw * f)}`, tx + 3 * dpr, 11 * dpr);
        ctx.fillText(`${Math.round(vh * f)}`, 4 * dpr, ty - 3 * dpr);
      }
    }

    // 5. Full-frame guide lines + exact pixel HUD pill while dragging or hovering Box/Move
    const pt = cursorPt || (activeGuideBox ? { x: activeGuideBox.x, y: activeGuideBox.y } : null);
    if (pt && (getDrawState().boxDragging || (getDrawState().hoverOverlayPt && (getDrawState().drawTool === 'box' || getDrawState().drawTool === 'move')))) {
      const px = Math.round(pt.x * w) + 0.5;
      const py = Math.round(pt.y * h) + 0.5;
      ctx.save();
      ctx.setLineDash([3 * dpr, 3 * dpr]);
      ctx.strokeStyle = 'rgba(147,197,253,0.55)';
      ctx.lineWidth = 1 * dpr;
      ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.moveTo(0, py); ctx.lineTo(w, py); ctx.stroke();
      ctx.restore();
      const hud = activeGuideBox && activeGuideBox.w > 0.002 && activeGuideBox.h > 0.002
        ? `x:${Math.round(activeGuideBox.x * vw)} y:${Math.round(activeGuideBox.y * vh)} · ${Math.round(activeGuideBox.w * vw)}×${Math.round(activeGuideBox.h * vh)}px`
        : `x:${Math.round(pt.x * vw)} y:${Math.round(pt.y * vh)}px`;
      ctx.font = `600 ${10.5 * dpr}px ui-monospace, Menlo, monospace`;
      const pad = 6 * dpr;
      const tw = ctx.measureText(hud).width + pad * 2;
      const th = 18 * dpr;
      const hx = Math.min(w - tw - 6 * dpr, Math.max(6 * dpr, px + 10 * dpr));
      const hy = Math.min(h - th - 6 * dpr, Math.max(6 * dpr, py + 12 * dpr));
      ctx.fillStyle = 'rgba(9,11,16,0.84)';
      traceRoundedRect(hx, hy, tw, th, 4 * dpr);
      ctx.fill();
      ctx.strokeStyle = 'rgba(147,197,253,0.45)';
      ctx.lineWidth = 1 * dpr;
      ctx.stroke();
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(hud, hx + pad, hy + 12.5 * dpr);
    }
    ctx.restore();
  }

  function relCoords(e, snapGrid = false) {
    const r = overlay.getBoundingClientRect();
    let x = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
    let y = Math.min(1, Math.max(0, (e.clientY - r.top) / (r.height || 1)));
    if (snapGrid && getDrawState().gridMode !== 'off') {
      const step = getDrawState().gridMode === 'thirds' ? 1 / 3 : 1 / 12;
      const sx = Math.round(x / step) * step;
      const sy = Math.round(y / step) * step;
      if (Math.abs(x - sx) < step * 0.35) x = Math.min(1, Math.max(0, sx));
      if (Math.abs(y - sy) < step * 0.35) y = Math.min(1, Math.max(0, sy));
    }
    return { x, y };
  }

  function sampleVideoPixelHex(pt) {
    if (!player || player.readyState < 2 || !player.videoWidth || !player.videoHeight) return null;
    try {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      const g = c.getContext('2d', { willReadFrequently: true });
      const sx = Math.min(player.videoWidth - 1, Math.max(0, Math.round(pt.x * player.videoWidth)));
      const sy = Math.min(player.videoHeight - 1, Math.max(0, Math.round(pt.y * player.videoHeight)));
      g.drawImage(player, sx, sy, 1, 1, 0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      const hex = `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
      return hex;
    } catch {
      return null;
    }
  }

  return {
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
  };
}
