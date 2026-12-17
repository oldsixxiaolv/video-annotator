/**
 * Zero-long-socket media loader: 2 MiB RAM Blob path (<=16 MiB) and stateless fMP4 MSE rolling buffer.
 */
import { apiFetchBuffer } from './api.js';

export const BLOB_VIDEO_MAX_BYTES = 16 * 1024 * 1024; // <=16 MiB browser-native loads via 2 MiB chunks into RAM Blob (0 sockets!)
export const TRANSCODE_AV_MIME = 'video/mp4; codecs="avc1.42E01F, mp4a.40.2"';
export const TRANSCODE_VO_MIME = 'video/mp4; codecs="avc1.42E01F"';

export function createMediaStreamController({
  player,
  transcodeSessions,
  resetPlayerStream,
  updateTimelineVisual,
  showToast,
  t,
}) {
  const videoControllers = new WeakMap();

  function disposeVideoController(el) {
    if (!el) return;
    const st = videoControllers.get(el);
    if (st) {
      st.disposed = true;
      if (st.abortCtrl) { try { st.abortCtrl.abort(); } catch {} }
      if (st.segAbort) { try { st.segAbort.abort(); } catch {} }
      if (st.timer) clearInterval(st.timer);
      if (st.onSeeking) el.removeEventListener('seeking', st.onSeeking);
      if (st.onWaiting) el.removeEventListener('waiting', st.onWaiting);
      if (st.mediaSource && st.mediaSource.readyState === 'open') {
        try { st.mediaSource.endOfStream(); } catch {}
      }
      if (st.blobUrl) {
        const oldUrl = st.blobUrl;
        setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch {} }, 250);
      }
      videoControllers.delete(el);
    }
  }

  function resolveMseMime(vMeta, forceTranscode = false) {
    if (!window.MediaSource || typeof MediaSource.isTypeSupported !== 'function') return '';
    if (forceTranscode) {
      const txMime = vMeta?.has_audio === false ? TRANSCODE_VO_MIME : TRANSCODE_AV_MIME;
      try { if (MediaSource.isTypeSupported(txMime)) return txMime; } catch {}
      return TRANSCODE_VO_MIME;
    }
    const candidates = [];
    if (vMeta?.mse_mime) candidates.push(vMeta.mse_mime);
    if (vMeta?.codec === 'h264') {
      candidates.push(vMeta.has_audio ? 'video/mp4; codecs="avc1.640033, mp4a.40.2"' : 'video/mp4; codecs="avc1.640033"');
      candidates.push(vMeta.has_audio ? 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"' : 'video/mp4; codecs="avc1.42E01E"');
    }
    for (const m of candidates) {
      try { if (MediaSource.isTypeSupported(m)) return m; } catch {}
    }
    return '';
  }

  function seekOnMetadata(el, state, restoreTime) {
    if (restoreTime === null || !(restoreTime > 0)) return;
    el.addEventListener('loadedmetadata', () => {
      if (!state.disposed) {
        try { el.currentTime = Math.min(el.duration || restoreTime, restoreTime); } catch {}
        if (el === player) updateTimelineVisual();
      }
    }, { once: true });
  }

  /**
   * Universal zero-long-socket media loader:
   * - Browser-native <= 16 MiB: sequential 2 MiB /api/video-chunk -> RAM Blob URL (0 sockets!).
   * - Browser-native > 16 MiB: `-c copy` keyframe fMP4 segments via MediaSource (MSE).
   * - Non-native codecs (HEVC/hev1, ProRes, 10-bit, MKV, AC3/DTS, odd-dim): automatic `transcode=1`
   *   ultrafast H.264+AAC fMP4 segments via MediaSource (MSE) — 0 black screens, 0 persistent sockets!
   */
  async function attachVideoMedia(el, sid, vMeta, { slot = 'main', restoreTime = null, forceTranscode = false } = {}) {
    resetPlayerStream(el);

    const totalBytes = Number(vMeta?.size_bytes) || 0;
    const dur = Number(vMeta?.duration) || 0;
    const nativeMse = resolveMseMime(vMeta, false);
    const useTranscode = Boolean(
      forceTranscode ||
      transcodeSessions.has(sid) ||
      vMeta?.browser_native === false ||
      !nativeMse
    );
    if (useTranscode) transcodeSessions.add(sid);

    const ctrl = new AbortController();
    const state = {
      disposed: false,
      sid,
      vMeta,
      slot,
      transcode: useTranscode,
      abortCtrl: ctrl,
      segAbort: null,
      blobUrl: '',
      mediaSource: null,
      sourceBuffer: null,
      timer: null,
      onSeeking: null,
      onWaiting: null,
    };
    videoControllers.set(el, state);

    // Optional browser-only static playground hook (0 upload direct Blob URL playback)
    const browserBlobUrl =
      typeof window !== 'undefined' && typeof window.__VA_GET_BROWSER_BLOB_URL__ === 'function'
        ? window.__VA_GET_BROWSER_BLOB_URL__(sid)
        : '';
    if (browserBlobUrl) {
      seekOnMetadata(el, state, restoreTime);
      el.src = browserBlobUrl;
      return;
    }

    // Path A: Browser-native <= 16 MiB -> fast sequential 2 MiB chunk fetch into RAM Blob URL
    if (!useTranscode && totalBytes > 0 && totalBytes <= BLOB_VIDEO_MAX_BYTES) {
      try {
        const chunks = [];
        const chunkStep = 2 * 1024 * 1024;
        let mime = 'video/mp4';
        for (let off = 0; off < totalBytes; off += chunkStep) {
          if (state.disposed) return;
          const len = Math.min(chunkStep, totalBytes - off);
          const { res, ab } = await apiFetchBuffer(
            `/api/video-chunk?sid=${encodeURIComponent(sid)}&start=${off}&len=${len}`,
            { signal: ctrl.signal, timeoutMs: 15000 }
          );
          if (state.disposed) return;
          if (!res.ok) throw new Error(`chunk HTTP ${res.status}`);
          const hdrMime = res.headers.get('X-Mime-Type');
          if (hdrMime) mime = hdrMime;
          chunks.push(ab);
        }
        if (state.disposed) return;
        const blobUrl = URL.createObjectURL(new Blob(chunks, { type: mime }));
        state.blobUrl = blobUrl;
        seekOnMetadata(el, state, restoreTime);
        el.src = blobUrl;
        return;
      } catch (err) {
        if (state.disposed || err?.name === 'AbortError') return;
      }
    }

    // Path B: MediaSource Extensions (MSE) fed by stateless fMP4 segments (-c copy or ultrafast transcode=1)
    const mseMime = useTranscode ? resolveMseMime(vMeta, true) : nativeMse;
    if (mseMime && dur > 0) {
      const ms = new MediaSource();
      const blobUrl = URL.createObjectURL(ms);
      state.mediaSource = ms;
      state.blobUrl = blobUrl;

      ms.addEventListener('sourceopen', () => {
        if (state.disposed || ms.readyState !== 'open') return;
        try {
          ms.duration = Math.max(1, dur);
          const sb = ms.addSourceBuffer(mseMime);
          sb.mode = 'segments';
          state.sourceBuffer = sb;

          let busy = false;
          let pendingSeek = null;
          let eofCalled = false;

          const waitSbIdle = () =>
            sb.updating
              ? new Promise((r) => sb.addEventListener('updateend', r, { once: true }))
              : Promise.resolve();

          const getBufferedEndAround = (t) => {
            const b = sb.buffered;
            for (let i = 0; i < b.length; i++) {
              const s = b.start(i);
              const e = b.end(i);
              if (t >= s - 0.35 && t <= e + 0.1) return e;
            }
            return -1;
          };

          const evictDistant = async (curT, aggressive = false) => {
            if (state.disposed || ms.readyState !== 'open') return;
            const b = sb.buffered;
            const ranges = [];
            let totalBuf = 0;
            for (let i = 0; i < b.length; i++) {
              const s = b.start(i);
              const e = b.end(i);
              ranges.push([s, e]);
              totalBuf += e - s;
            }
            if (!aggressive && totalBuf <= 32) return;
            const keepBack = aggressive ? 2 : 14;
            const keepFwd = aggressive ? 4 : 22;
            for (let i = ranges.length - 1; i >= 0; i--) {
              if (state.disposed || ms.readyState !== 'open') return;
              const [s, e] = ranges[i];
              if (e < curT - keepBack || s > curT + keepFwd) {
                await waitSbIdle();
                if (!state.disposed && ms.readyState === 'open') {
                  try { sb.remove(s, e); await waitSbIdle(); } catch {}
                }
              } else if (s < curT - (aggressive ? 4 : 32) && e >= curT) {
                // Preserve up to 32s behind playhead so sparse long-GOP clips never lose their active IDR
                await waitSbIdle();
                if (!state.disposed && ms.readyState === 'open') {
                  try { sb.remove(s, curT - (aggressive ? 2 : 26)); await waitSbIdle(); } catch {}
                }
              }
            }
          };

          let lastSegErrAt = 0;
          const reportSegErr = (reason) => {
            if (state.disposed || el !== player) return;
            const now = Date.now();
            if (now - lastSegErrAt < 4000) return;
            lastSegErrAt = now;
            showToast(t('segLoadFail', reason));
          };

          const fetchAndAppend = async (targetT, isSeek = false) => {
            if (state.disposed || ms.readyState === 'closed') return;
            if (busy) {
              if (isSeek) pendingSeek = targetT;
              return;
            }
            const safeT = Math.max(0, Math.min(dur - 0.05, targetT));
            if (isSeek && safeT < dur - 1) eofCalled = false;
            const curEnd = getBufferedEndAround(safeT);
            if (!isSeek && curEnd >= 0 && curEnd - safeT >= 12) return;
            if (!isSeek && curEnd >= dur - 0.25) {
              if (!eofCalled && ms.readyState === 'open') {
                await waitSbIdle();
                if (!state.disposed && ms.readyState === 'open') {
                  try { ms.endOfStream(); eofCalled = true; } catch {}
                }
              }
              return;
            }

            busy = true;
            let appended = false;
            try {
              const fetchT = !isSeek && curEnd >= 0 ? Math.min(dur - 0.1, curEnd + 0.02) : safeT;
              const segDur = state.transcode ? 5 : 6;
              const txFlag = state.transcode ? '&transcode=1' : '';
              const segCtrl = new AbortController();
              state.segAbort = segCtrl;
              const { res, ab } = await apiFetchBuffer(
                `/api/video-segment?sid=${encodeURIComponent(sid)}&slot=${encodeURIComponent(slot)}&t=${fetchT.toFixed(3)}&dur=${segDur}${txFlag}`,
                { signal: segCtrl.signal, timeoutMs: 30000 }
              );
              if (state.disposed || ms.readyState === 'closed') return;
              if (!res.ok) { reportSegErr(`HTTP ${res.status}`); return; }
              const segOffset = parseFloat(res.headers.get('X-Seg-Offset') || '0');
              const segEnd = parseFloat(res.headers.get('X-Seg-End') || '0');
              if (!ab || !ab.byteLength) { reportSegErr('empty'); return; }

              await evictDistant(el.currentTime || safeT);
              if (state.disposed || ms.readyState === 'closed') return;
              await waitSbIdle();
              if (state.disposed || ms.readyState === 'closed') return;

              sb.appendWindowStart = 0;
              sb.timestampOffset = Number.isFinite(segOffset) ? segOffset : 0;
              try {
                sb.appendBuffer(ab);
              } catch (appendErr) {
                if (appendErr && appendErr.name === 'QuotaExceededError') {
                  await evictDistant(el.currentTime || safeT, true);
                  await waitSbIdle();
                  if (state.disposed || ms.readyState === 'closed') return;
                  sb.appendBuffer(ab);
                } else {
                  throw appendErr;
                }
              }
              await waitSbIdle();
              if (state.disposed) return;
              appended = true;

              if (segEnd >= dur - 0.25 && !eofCalled && ms.readyState === 'open') {
                try { ms.endOfStream(); eofCalled = true; } catch {}
              }
            } catch (segErr) {
              if (!state.disposed && segErr?.name !== 'AbortError') {
                reportSegErr(segErr?.name || 'decode');
              }
            } finally {
              busy = false;
              state.segAbort = null;
              if (!state.disposed && pendingSeek !== null) {
                const nextSeek = pendingSeek;
                pendingSeek = null;
                fetchAndAppend(nextSeek, true);
              } else if (appended && !eofCalled) {
                pump();
              }
            }
          };

          const pump = () => {
            if (state.disposed) return;
            const ct = el.currentTime || 0;
            const bEnd = getBufferedEndAround(ct);
            if (bEnd < 0 || (bEnd - ct < 12 && bEnd < dur - 0.25)) {
              fetchAndAppend(ct, bEnd < 0);
            }
          };

          state.onSeeking = () => {
            if (state.disposed) return;
            const ct = el.currentTime || 0;
            if (getBufferedEndAround(ct) < 0) {
              if (state.segAbort) { try { state.segAbort.abort(); } catch {} }
              fetchAndAppend(ct, true);
            }
          };
          state.onWaiting = pump;
          el.addEventListener('seeking', state.onSeeking);
          el.addEventListener('waiting', state.onWaiting);
          state.timer = setInterval(() => {
            if (!document.hidden) pump();
          }, 450);

          const initT = restoreTime !== null && restoreTime > 0 ? Math.min(dur - 0.1, restoreTime) : 0;
          fetchAndAppend(initT, true).then(() => {
            if (state.disposed) return;
            if (initT > 0) {
              try { el.currentTime = initT; } catch {}
            } else if (sb.buffered.length > 0 && sb.buffered.start(0) > 0 && sb.buffered.start(0) < 0.5) {
              try { el.currentTime = sb.buffered.start(0); } catch {}
            }
            if (el === player) updateTimelineVisual();
          });
        } catch {
          if (!state.disposed && !state.transcode) {
            attachVideoMedia(el, sid, vMeta, { slot, restoreTime, forceTranscode: true });
          }
        }
      }, { once: true });

      el.src = blobUrl;
    }
  }

  return { videoControllers, disposeVideoController, resolveMseMime, attachVideoMedia };
}
