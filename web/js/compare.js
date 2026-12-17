/**
 * A/B split compare controller: frame-locked secondary player, split curtain,
 * difference blend mode, frame offset controls, and background AI auto-diff overlay fetch.
 */
import { apiFetch } from './api.js';

export function createCompareController({
  dom,
  state,
  t,
  showToast,
  attachVideoMedia,
  resetPlayerStream,
  openVideoPicker,
  onCompareVisualChange,
}) {
  const {
    player,
    comparePlayer,
    compareBar,
    compareHud,
    compareDivider,
    compareTagA,
    compareTagB,
    btnCompare,
    compareBtnLabel,
    btnExitCompare,
    videoFrame,
  } = dom;

  let autoDiffAbort = null;
  const cmp = {
    sid: null,
    name: '',
    split: 0.5,
    dragging: false,
    peekHidden: false,
    offsetSec: 0,
    lastSeekAt: 0,
    autoDiff: null,
  };

  function resetCompareState() {
    if (autoDiffAbort) {
      autoDiffAbort.abort();
      autoDiffAbort = null;
    }
    Object.assign(cmp, {
      sid: null,
      name: '',
      dragging: false,
      peekHidden: false,
      offsetSec: 0,
      lastSeekAt: 0,
      autoDiff: null,
    });
  }

  function updateCompareClip() {
    comparePlayer.style.mixBlendMode = 'normal';
    const pct = Math.min(98, Math.max(2, cmp.split * 100));
    comparePlayer.style.clipPath = `inset(0 0 0 ${pct}%)`;
    compareDivider.style.left = `${pct}%`;
    compareDivider.style.display = 'flex';
  }

  function updateCompareOffsetUI() {}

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

  function stepCompareOffset(deltaSec) {
    cmp.offsetSec = Math.round((cmp.offsetSec + deltaSec) * 1e6) / 1e6;
    updateCompareOffsetUI();
    syncCompareTime(true);
  }

  async function fetchAutoVideoDiff(mainSid, compareSid) {
    if (!mainSid || !compareSid || mainSid === compareSid) return;
    if (autoDiffAbort) autoDiffAbort.abort();
    const ctrl = new AbortController();
    autoDiffAbort = ctrl;
    try {
      const res = await apiFetch('/api/video-diff', {
        method: 'POST',
        signal: ctrl.signal,
        timeoutMs: 25000,
        body: JSON.stringify({
          sid: mainSid,
          compare_sid: compareSid,
          offset_sec: cmp.offsetSec || 0,
        }),
      });
      if (!res.ok || state.sessionId !== mainSid || cmp.sid !== compareSid) return;
      const body = await res.json();
      if (state.sessionId !== mainSid || cmp.sid !== compareSid || body.error) return;
      cmp.autoDiff = body;
      onCompareVisualChange();
    } catch {} finally {
      if (autoDiffAbort === ctrl) autoDiffAbort = null;
    }
  }

  function getActiveAutoDiffRegions(tNow) {
    const diff = cmp.sid && !cmp.peekHidden ? cmp.autoDiff : null;
    if (!diff || diff.identical) return [];
    const segs = Array.isArray(diff.changed_segments) ? diff.changed_segments : [];
    const kfs = Array.isArray(diff.key_frames) ? diff.key_frames : [];
    const activeSeg = segs.find(
      (s) => tNow >= (s.start_time || 0) - 0.12 && tNow <= (s.end_time ?? s.start_time ?? 0) + 0.12
    );
    let bestKf = null;
    let bestDist = Infinity;
    for (const kf of kfs) {
      const isChanged = (Number(kf.changed_pct) || 0) >= 0.5 || (Number(kf.worst_block_diff) || 0) >= 6;
      if (!isChanged) continue;
      const d = Math.abs((kf.time || 0) - tNow);
      if (d < bestDist) {
        bestDist = d;
        bestKf = kf;
      }
    }
    const src = bestKf && (bestDist <= 0.35 || activeSeg) ? bestKf : activeSeg;
    if (!src) return [];
    const rawBoxes =
      Array.isArray(src.regions) && src.regions.length > 0
        ? src.regions
        : src.region_bbox
          ? [src.region_bbox]
          : [];
    const rawPct = Number(src.changed_pct ?? src.peak_changed_pct ?? 0);
    const pctLabel = rawPct > 0 && rawPct < 0.1 ? '<0.1' : rawPct.toFixed(1);
    return rawBoxes.map((box) => ({ box, pctLabel }));
  }

  function activateCompareVideo(sid, name, vMeta = {}) {
    cmp.sid = sid;
    cmp.name = name || 'B';
    cmp.peekHidden = false;
    cmp.autoDiff = null;
    comparePlayer.style.display = 'block';
    compareHud.classList.add('active');
    if (compareBar) {
      compareBar.classList.add('active');
      compareBar.classList.remove('peeking');
    }
    btnCompare.classList.add('btn-compare-active');
    compareBtnLabel.textContent = t('comparing');
    if (compareTagA) {
      compareTagA.textContent = t('compareA');
      compareTagA.title = t('compareATitle', state.meta?.name || '');
    }
    compareTagB.textContent = t('compareB');
    compareTagB.title = t('compareBTitle', cmp.name);
    comparePlayer.playbackRate = player.playbackRate || 1;
    updateCompareClip();
    comparePlayer.onloadedmetadata = () => {
      syncCompareTime(true);
      if (!player.paused) comparePlayer.play().catch(() => {});
    };
    attachVideoMedia(comparePlayer, sid, vMeta, { slot: 'compare', restoreTime: player.currentTime || 0 });
    onCompareVisualChange({ layoutChanged: true });
    if (state.sessionId && sid) fetchAutoVideoDiff(state.sessionId, sid);
  }

  function exitCompareMode() {
    resetCompareState();
    updateCompareOffsetUI();
    resetPlayerStream(comparePlayer);
    comparePlayer.style.mixBlendMode = 'normal';
    comparePlayer.style.display = 'none';
    compareHud.classList.remove('active');
    if (compareBar) compareBar.classList.remove('active', 'peeking');
    btnCompare.classList.remove('btn-compare-active');
    compareBtnLabel.textContent = t('compare');
    onCompareVisualChange({ layoutChanged: true });
  }

  function toggleComparePeek() {
    if (!cmp.sid) {
      if (state.prevSnapshot?.session_id) {
        activateCompareVideo(
          state.prevSnapshot.session_id,
          state.prevSnapshot.name,
          state.prevSnapshot.meta || {}
        );
        showToast(t('compareBToast', state.prevSnapshot.name));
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
      if (compareBar) compareBar.classList.add('peeking');
      showToast(t('peekAOnly'));
    } else {
      comparePlayer.style.display = 'block';
      compareHud.classList.add('active');
      if (compareBar) compareBar.classList.remove('peeking');
      syncCompareTime(true);
      if (!player.paused) comparePlayer.play().catch(() => {});
      showToast(t('peekRestored'));
    }
    onCompareVisualChange({ pinsChanged: false });
  }

  btnCompare.onclick = () => {
    if (cmp.sid) {
      exitCompareMode();
      return;
    }
    openVideoPicker('compare');
  };
  btnExitCompare.onclick = (e) => {
    e.stopPropagation();
    exitCompareMode();
  };
  compareDivider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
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

  return {
    cmp,
    resetCompareState,
    updateCompareClip,
    updateCompareOffsetUI,
    syncCompareTime,
    stepCompareOffset,
    fetchAutoVideoDiff,
    getActiveAutoDiffRegions,
    activateCompareVideo,
    exitCompareMode,
    toggleComparePeek,
  };
}
