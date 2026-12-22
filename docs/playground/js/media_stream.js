/**
 * Zero-long-socket media loader: 2 MiB RAM Blob path (<=128 MiB) and stateless fMP4 MSE rolling buffer.
 */
import { apiFetchBuffer } from './api.js';

export const BLOB_VIDEO_MAX_BYTES = 128 * 1024 * 1024; // <=128 MiB browser-native loads via parallel 2 MiB chunks into RAM Blob (0 sockets!)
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

  function splitAvMseMime(mseMime) {
    const m = /^video\/(mp4|webm);\s*codecs="([^"]+)"$/i.exec(String(mseMime || '').trim());
    if (!m) return null;
    const container = m[1].toLowerCase();
    const parts = m[2].split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length !== 2) return null;
    const vMime = `video/${container}; codecs="${parts[0]}"`;
    const aMime = `audio/${container}; codecs="${parts[1]}"`;
    try {
      if (MediaSource.isTypeSupported(vMime) && MediaSource.isTypeSupported(aMime)) {
        return { vMime, aMime };
      }
    } catch {}
    return null;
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
   * - Browser-native <= 128 MiB: bounded-parallel 2 MiB /api/video-chunk -> RAM Blob URL (0 sockets, native decode!).
   * - Browser-native > 128 MiB: `-c copy` timestamp-aligned keyframe fMP4 segments via MediaSource (MSE).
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

    // Path A: Browser-native <= 128 MiB -> bounded-parallel 2 MiB chunk fetch into RAM Blob URL
    if (!useTranscode && totalBytes > 0 && totalBytes <= BLOB_VIDEO_MAX_BYTES) {
      try {
        const chunkStep = 2 * 1024 * 1024;
        const chunkCount = Math.ceil(totalBytes / chunkStep);
        const chunks = new Array(chunkCount);
        let mime = 'video/mp4';
        let nextIdx = 0;
        const workerCount = Math.min(4, chunkCount);
        const runWorker = async () => {
          while (true) {
            if (state.disposed) return;
            const idx = nextIdx++;
            if (idx >= chunkCount) return;
            const off = idx * chunkStep;
            const len = Math.min(chunkStep, totalBytes - off);
            const { res, ab } = await apiFetchBuffer(
              `/api/video-chunk?sid=${encodeURIComponent(sid)}&start=${off}&len=${len}`,
              { signal: ctrl.signal, timeoutMs: 15000 }
            );
            if (state.disposed) return;
            if (!res.ok) throw new Error(`chunk HTTP ${res.status}`);
            const hdrMime = res.headers.get('X-Mime-Type');
            if (hdrMime) mime = hdrMime;
            chunks[idx] = ab;
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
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
          // Separate Video & Audio SourceBuffers in copy-mode prevent overlapping AAC tails
          // from triggering Chromium MSE muxed coded-frame-group resets across B-frame GOPs.
          const splitMime = !state.transcode && vMeta?.has_audio !== false ? splitAvMseMime(mseMime) : null;
          const sb = ms.addSourceBuffer(splitMime ? splitMime.vMime : mseMime);
          sb.mode = 'segments';
          const sbAudio = splitMime ? ms.addSourceBuffer(splitMime.aMime) : null;
          if (sbAudio) sbAudio.mode = 'segments';
          const buffers = sbAudio ? [sb, sbAudio] : [sb];
          state.sourceBuffer = sb;

          let busy = false;
          let pendingSeek = null;
          let eofCalled = false;

          const waitOneIdle = (buf) =>
            buf.updating
              ? new Promise((r) => buf.addEventListener('updateend', r, { once: true }))
              : Promise.resolve();
          const waitSbIdle = () => Promise.all(buffers.map(waitOneIdle));

          const getOneEndAround = (buf, t) => {
            const b = buf.buffered;
            for (let i = 0; i < b.length; i++) {
              const s = b.start(i);
              const e = b.end(i);
              if (t >= s - 0.35 && t <= e + 0.1) return e;
            }
            return -1;
          };

          const getBufferedEndAround = (t) => {
            let minEnd = Infinity;
            for (const buf of buffers) {
              const e = getOneEndAround(buf, t);
              if (e < 0) return -1;
              if (e < minEnd) minEnd = e;
            }
            return Number.isFinite(minEnd) ? minEnd : -1;
          };

          const evictOne = async (buf, curT, aggressive) => {
            if (state.disposed || ms.readyState !== 'open') return;
            const b = buf.buffered;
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
                await waitOneIdle(buf);
                if (!state.disposed && ms.readyState === 'open') {
                  try { buf.remove(s, e); await waitOneIdle(buf); } catch {}
                }
              } else if (s < curT - (aggressive ? 4 : 32) && e >= curT) {
                // Preserve up to 32s behind playhead so sparse long-GOP clips never lose their active IDR
                await waitOneIdle(buf);
                if (!state.disposed && ms.readyState === 'open') {
                  try { buf.remove(s, curT - (aggressive ? 2 : 26)); await waitOneIdle(buf); } catch {}
                }
              }
            }
          };

          const evictDistant = async (curT, aggressive = false) => {
            for (const buf of buffers) {
              await evictOne(buf, curT, aggressive);
            }
          };

          const appendToBuf = async (buf, ab, segOffset, curT) => {
            await waitOneIdle(buf);
            if (state.disposed || ms.readyState === 'closed') return;
            buf.appendWindowStart = 0;
            buf.timestampOffset = Number.isFinite(segOffset) ? segOffset : 0;
            try {
              buf.appendBuffer(ab);
            } catch (appendErr) {
              if (appendErr && appendErr.name === 'QuotaExceededError') {
                await evictDistant(curT, true);
                await waitOneIdle(buf);
                if (state.disposed || ms.readyState === 'closed') return;
                buf.appendBuffer(ab);
              } else {
                throw appendErr;
              }
            }
            await waitOneIdle(buf);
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
            const targetRunway = state.transcode ? 12 : 16;
            if (!isSeek && curEnd >= 0 && curEnd - safeT >= targetRunway) return;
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
              const segDur = state.transcode ? 5 : 8;
              const txFlag = state.transcode ? '&transcode=1' : '';
              const baseUrl = `/api/video-segment?sid=${encodeURIComponent(sid)}&slot=${encodeURIComponent(slot)}&t=${fetchT.toFixed(3)}&dur=${segDur}${txFlag}`;
              const segCtrl = new AbortController();
              state.segAbort = segCtrl;
              let segEnd = 0;
              if (sbAudio) {
                const [vRes, aRes] = await Promise.all([
                  apiFetchBuffer(`${baseUrl}&track=video`, { signal: segCtrl.signal, timeoutMs: 30000 }),
                  apiFetchBuffer(`${baseUrl}&track=audio`, { signal: segCtrl.signal, timeoutMs: 30000 }),
                ]);
                if (state.disposed || ms.readyState === 'closed') return;
                if (!vRes.res.ok) { reportSegErr(`HTTP ${vRes.res.status}`); return; }
                if (!aRes.res.ok) { reportSegErr(`HTTP ${aRes.res.status}`); return; }
                if (!vRes.ab?.byteLength || !aRes.ab?.byteLength) { reportSegErr('empty'); return; }
                const vOff = parseFloat(vRes.res.headers.get('X-Seg-Offset') || '0');
                const aOff = parseFloat(aRes.res.headers.get('X-Seg-Offset') || '0');
                segEnd = Math.min(
                  parseFloat(vRes.res.headers.get('X-Seg-End') || '0'),
                  parseFloat(aRes.res.headers.get('X-Seg-End') || '0')
                );
                const curT = el.currentTime || safeT;
                await evictDistant(curT);
                if (state.disposed || ms.readyState === 'closed') return;
                await Promise.all([
                  appendToBuf(sb, vRes.ab, vOff, curT),
                  appendToBuf(sbAudio, aRes.ab, aOff, curT),
                ]);
              } else {
                const { res, ab } = await apiFetchBuffer(baseUrl, { signal: segCtrl.signal, timeoutMs: 30000 });
                if (state.disposed || ms.readyState === 'closed') return;
                if (!res.ok) { reportSegErr(`HTTP ${res.status}`); return; }
                const segOffset = parseFloat(res.headers.get('X-Seg-Offset') || '0');
                segEnd = parseFloat(res.headers.get('X-Seg-End') || '0');
                if (!ab || !ab.byteLength) { reportSegErr('empty'); return; }
                const curT = el.currentTime || safeT;
                await evictDistant(curT);
                if (state.disposed || ms.readyState === 'closed') return;
                await appendToBuf(sb, ab, segOffset, curT);
              }
              if (state.disposed) return;
              appended = true;

              if (segEnd >= dur - 0.25 && !eofCalled && ms.readyState === 'open') {
                await waitSbIdle();
                if (!state.disposed && ms.readyState === 'open') {
                  try { ms.endOfStream(); eofCalled = true; } catch {}
                }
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
            const runway = state.transcode ? 12 : 16;
            if (bEnd < 0 || (bEnd - ct < runway && bEnd < dur - 0.25)) {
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
