/**
 * Zero-Install Browser Playground Backend Shim for Video Annotator (`docs/playground/`).
 *
 * Runs the EXACT same `web/index.html`, `web/styles.css`, and 15 `web/js/*.js` modules
 * 100% locally in the browser (zero server, zero uploads) by intercepting `/api/*`
 * `window.fetch` calls with an in-memory session store, client-side Canvas pixel diff,
 * client-side Auto-QC, Web Audio waveform decoder, real Markdown/SRT/EDL/FCPXML export,
 * and native `<input type="file">` / drag-and-drop local video support.
 */
(function () {
  'use strict';

  const origFetch = window.fetch.bind(window);

  // Sync optional ?lang=en|zh query param before web/js/app.js detects initial language
  try {
    const qsLang = new URLSearchParams(window.location.search).get('lang');
    if (qsLang === 'zh' || qsLang === 'en') {
      localStorage.setItem('va_lang', qsLang);
    }
  } catch {}

  window.__VA_STANDALONE__ = true;
  window.__VA_WORKSPACES__ = ['/demo'];
  window.__VA_BROWSER_PLAYGROUND__ = true;

  const SAMPLE_V1_URL = new URL('./samples/demo-v1.mp4', window.location.href).href;
  const SAMPLE_V2_URL = new URL('./samples/demo-v2.mp4', window.location.href).href;

  function makeSeededDemoV1Annotations() {
    const now = new Date().toISOString();
    return [
      {
        id: 'demo-badge-align',
        time: 1.0,
        frame: 30,
        end_time: null,
        end_frame: null,
        tag: 'layout',
        text: 'Align top badge flush left with headline (-56px X, -18px Y)',
        box: { x: 0.105, y: 0.125, w: 0.27, h: 0.088 },
        target_box: { x: 0.061, y: 0.1, w: 0.27, h: 0.088 },
        arrow: null,
        strokes: null,
        color_sample: null,
        ref_image: null,
        status: 'needs_review',
        resolution_note: 'Shifted badge -56px X, -18px Y to align with the headline grid.',
        created_at: now,
        updated_at: now,
      },
      {
        id: 'demo-card-contrast',
        time: 1.0,
        frame: 30,
        end_time: null,
        end_frame: null,
        tag: 'visual',
        text: 'Boost dimmed latency card contrast & fix clipped subtitle',
        box: { x: 0.602, y: 0.468, w: 0.342, h: 0.258 },
        target_box: null,
        arrow: null,
        strokes: null,
        color_sample: null,
        ref_image: null,
        status: 'needs_review',
        resolution_note: 'Raised card contrast and unclipped "34 edge regions".',
        created_at: now,
        updated_at: now,
      },
    ];
  }

  // ── In-Memory Session Store ───────────────────────────────────────
  let revCounter = 1;
  let refUploadSeq = 0;
  let activeMainSid = 'demo-v2';
  let lastSubmittedPrompt = '';
  const sessions = new Map();
  const pathToSid = new Map();
  const refImages = new Map(); // `${sid}:${filename}` -> { dataUrl, mime }
  const waveformCache = new Map(); // sid -> { has_audio, peaks, ceiling_ratio, detailRate, detailB64 }
  const qcCache = new Map(); // sid -> qcReport
  const diffCache = new Map(); // `${beforeSid}|${afterSid}|${offset}` -> diffReport

  function bumpRev() {
    revCounter += 1;
    return `pg-rev-${revCounter}`;
  }

  function registerBuiltInSessions() {
    const nowMs = Date.now();
    const sV1 = {
      session_id: 'demo-v1',
      video_path: '/demo/demo-v1.mp4',
      mediaUrl: SAMPLE_V1_URL,
      file: null,
      mtime_ms: nowMs - 60000,
      meta: {
        name: 'demo-v1.mp4',
        path: '/demo/demo-v1.mp4',
        duration: 3.0,
        fps: 30,
        width: 1280,
        height: 720,
        size_bytes: 106496,
        has_audio: false,
        browser_native: true,
        mtime_ms: nowMs - 60000,
      },
      annotations_doc: {
        version: 1,
        parent_video: null,
        last_snapshot: null,
        annotations: makeSeededDemoV1Annotations(),
      },
    };
    const sV2 = {
      session_id: 'demo-v2',
      video_path: '/demo/demo-v2.mp4',
      mediaUrl: SAMPLE_V2_URL,
      file: null,
      mtime_ms: nowMs,
      meta: {
        name: 'demo-v2.mp4',
        path: '/demo/demo-v2.mp4',
        duration: 3.0,
        fps: 30,
        width: 1280,
        height: 720,
        size_bytes: 115712,
        has_audio: false,
        browser_native: true,
        mtime_ms: nowMs,
      },
      annotations_doc: {
        version: 1,
        parent_video: '/demo/demo-v1.mp4',
        last_snapshot: null,
        annotations: [],
      },
    };
    sessions.set('demo-v1', sV1);
    sessions.set('demo-v2', sV2);
    pathToSid.set('/demo/demo-v1.mp4', 'demo-v1');
    pathToSid.set('/demo/demo-v2.mp4', 'demo-v2');
  }
  registerBuiltInSessions();

  window.__VA_GET_BROWSER_BLOB_URL__ = (sid) => {
    const entry = sessions.get(sid);
    return entry ? entry.mediaUrl || '' : '';
  };

  window.__VA_GET_BROWSER_REF_URL__ = (sid, fname) => {
    const stored = refImages.get(`${sid}:${fname}`);
    return stored ? stored.dataUrl : '';
  };

  async function probeBrowserVideoFile(file, blobUrl) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      let done = false;
      const finish = (meta) => {
        if (done) return;
        done = true;
        v.removeAttribute('src');
        try { v.load(); } catch {}
        resolve(meta);
      };
      const timer = setTimeout(() => {
        finish({ width: 1280, height: 720, duration: 10, has_audio: true });
      }, 3000);
      v.onloadedmetadata = () => {
        clearTimeout(timer);
        const hasAudio =
          typeof v.mozHasAudio === 'boolean'
            ? v.mozHasAudio
            : v.audioTracks
              ? v.audioTracks.length > 0
              : null;
        finish({
          width: v.videoWidth || 1280,
          height: v.videoHeight || 720,
          duration: Number.isFinite(v.duration) && v.duration > 0 ? Number(v.duration.toFixed(3)) : 10,
          has_audio: hasAudio,
        });
      };
      v.onerror = () => {
        clearTimeout(timer);
        finish({ width: 1280, height: 720, duration: 10, has_audio: false });
      };
      v.src = blobUrl;
    });
  }

  async function registerLocalVideoFile(file) {
    const cleanName = file.name || `local-video-${Date.now()}.mp4`;
    const virtualPath = `/local/${cleanName}`;
    const existingSid = pathToSid.get(virtualPath);
    if (existingSid) {
      const prev = sessions.get(existingSid);
      if (prev && prev.mediaUrl && prev.mediaUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(prev.mediaUrl); } catch {}
      }
    }
    const sid = existingSid || `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const blobUrl = URL.createObjectURL(file);
    const probed = await probeBrowserVideoFile(file, blobUrl);
    const nowMs = file.lastModified || Date.now();
    const entry = {
      session_id: sid,
      video_path: virtualPath,
      mediaUrl: blobUrl,
      file,
      mtime_ms: nowMs,
      meta: {
        name: cleanName,
        path: virtualPath,
        duration: probed.duration,
        fps: 30,
        width: probed.width,
        height: probed.height,
        size_bytes: file.size || 0,
        has_audio: probed.has_audio,
        browser_native: true,
        mtime_ms: nowMs,
      },
      annotations_doc: {
        version: 1,
        parent_video: null,
        last_snapshot: null,
        annotations: [],
      },
    };
    sessions.set(sid, entry);
    pathToSid.set(virtualPath, sid);
    waveformCache.delete(sid);
    qcCache.delete(sid);
    bumpRev();
    return entry;
  }

  window.__VA_HANDLE_BROWSER_DROP__ = async (file) => {
    const entry = await registerLocalVideoFile(file);
    return entry.video_path;
  };

  function pickLocalFileViaInput() {
    return new Promise((resolve) => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'video/*,.mp4,.webm,.mov,.m4v,.mkv';
      inp.style.display = 'none';
      let settled = false;
      const done = (f) => {
        if (settled) return;
        settled = true;
        inp.remove();
        resolve(f || null);
      };
      inp.onchange = () => done(inp.files && inp.files[0]);
      inp.oncancel = () => done(null);
      window.addEventListener(
        'focus',
        () => {
          setTimeout(() => {
            if (!settled && (!inp.files || !inp.files.length)) done(null);
          }, 450);
        },
        { once: true }
      );
      document.body.appendChild(inp);
      inp.click();
    });
  }

  // ── Parent-Page Sync (Live MCP Payload & Prompt Inspector) ────────
  function buildMcpPayloadSnapshot(entry) {
    if (!entry) return null;
    const allAnns = entry.annotations_doc.annotations || [];
    const parentSid = entry.annotations_doc.parent_video ? pathToSid.get(entry.annotations_doc.parent_video) : null;
    const parentEntry = parentSid ? sessions.get(parentSid) : null;
    const parentAnns = parentEntry ? parentEntry.annotations_doc.annotations || [] : [];
    const displayAnns = allAnns.length > 0 ? allAnns : parentAnns;
    const width = entry.meta.width || 1280;
    const height = entry.meta.height || 720;

    const formatted = displayAnns.map((a) => {
      const out = {
        id: a.id,
        time: Number((a.time || 0).toFixed(3)),
        frame: a.frame ?? Math.round((a.time || 0) * (entry.meta.fps || 30)),
        status: a.status || 'open',
        text: a.text || '',
      };
      if (a.end_time != null) out.end_time = Number(a.end_time.toFixed(3));
      if (a.box) out.box = a.box;
      if (a.target_box) {
        out.target_box = a.target_box;
        if (a.box) {
          out.move_delta = {
            dx_px: Math.round((a.target_box.x - a.box.x) * width),
            dy_px: Math.round((a.target_box.y - a.box.y) * height),
            scale_x: Number((a.target_box.w / Math.max(0.001, a.box.w)).toFixed(2)),
            scale_y: Number((a.target_box.h / Math.max(0.001, a.box.h)).toFixed(2)),
          };
        }
      }
      if (a.arrow) out.arrow = a.arrow;
      if (a.strokes?.length) out.strokes_count = a.strokes.length;
      if (a.color_sample) out.color_sample = a.color_sample;
      if (a.ref_image) out.ref_image = a.ref_image;
      if (a.resolution_note) out.resolution_note = a.resolution_note;
      return out;
    });

    const openAnns = allAnns.filter((a) => a.status === 'open');
    const autoPromptLines =
      openAnns.length > 0
        ? [
            `Please address the ${openAnns.length} video annotation(s) on \`${entry.meta.name}\`:`,
            ...openAnns.map((a, idx) => {
              const parts = [`${fmtTc(a.time || 0)} (Frame ${a.frame ?? 0})`];
              if (a.box) parts.push(`Box(${a.box.x.toFixed(2)},${a.box.y.toFixed(2)},${a.box.w.toFixed(2)}x${a.box.h.toFixed(2)})`);
              if (a.target_box && a.box) {
                const dx = Math.round((a.target_box.x - a.box.x) * width);
                const dy = Math.round((a.target_box.y - a.box.y) * height);
                parts.push(`MoveTo(dx=${dx}px, dy=${dy}px)`);
              }
              if (a.arrow) parts.push(`Arrow(${a.arrow.x1.toFixed(2)},${a.arrow.y1.toFixed(2)}->${a.arrow.x2.toFixed(2)},${a.arrow.y2.toFixed(2)})`);
              if (a.color_sample) parts.push(`Color(${a.color_sample.hex})`);
              return `${idx + 1}. [${parts.join(' · ')}] ${a.text}`;
            }),
            '',
            'Call `list_annotations` and `extract_annotation_frames` to inspect marked frames & 1:1 ROI crops, apply the edits, self-check with `compare_videos`, and update status to `needs_review`.',
          ].join('\n')
        : parentAnns.length > 0
          ? `Viewing \`${entry.meta.name}\` compared against \`${parentEntry?.meta.name || 'v1'}\` (${parentAnns.length} parent review note(s)).\nDraw a box/arrow/move-to on any frame and add a note to generate a live Agent prompt — or click Approve on the parent review banner.`
          : `No open annotations on \`${entry.meta.name}\` yet. Draw a box (B), Move-To target (G), Arrow (A), Pen (P), or Eyedropper (E) on the frame above and add a note.`;

    return {
      session_id: entry.session_id,
      video_name: entry.meta.name,
      source_scope: allAnns.length > 0 ? 'current' : parentAnns.length > 0 ? 'parent_review' : 'empty',
      open_count: openAnns.length,
      total_count: formatted.length,
      mcp_json: {
        tool: 'extract_annotation_frames',
        video_path: `./out/${entry.meta.name}`,
        ...(parentEntry ? { parent_video_path: `./out/${parentEntry.meta.name}`, compare_with_previous: true } : {}),
        annotations: formatted,
      },
      prompt: lastSubmittedPrompt || autoPromptLines,
    };
  }

  function emitParentState(eventKind = 'state', extra = {}) {
    if (!window.parent || window.parent === window) return;
    const entry = sessions.get(activeMainSid);
    const snap = buildMcpPayloadSnapshot(entry);
    try {
      window.parent.postMessage(
        {
          type: 'va-playground-sync',
          event: eventKind,
          snapshot: snap,
          ...extra,
        },
        '*'
      );
    } catch {}
  }

  // ── Helper Formatters (SRT / EDL / FCPXML / Markdown) ────────────
  function fmtTc(sec) {
    const totalMs = Math.round(Math.max(0, Number(sec) || 0) * 1000);
    const ms = totalMs % 1000;
    const totalS = Math.floor(totalMs / 1000);
    const ss = totalS % 60;
    const mm = Math.floor(totalS / 60);
    return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  function fmtSrt(sec) {
    const totalMs = Math.round(Math.max(0, Number(sec) || 0) * 1000);
    const ms = totalMs % 1000;
    const totalS = Math.floor(totalMs / 1000);
    const ss = totalS % 60;
    const totalM = Math.floor(totalS / 60);
    const mm = totalM % 60;
    const hh = Math.floor(totalM / 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  function fmtSmpte(sec, fps = 30) {
    const totalFrames = Math.max(0, Math.round((Number(sec) || 0) * fps));
    const f = totalFrames % fps;
    const totalSec = Math.floor(totalFrames / fps);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
  }

  function triggerBrowserDownload(filename, text, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function buildExportFile(entry, format) {
    const base = entry.meta.name.replace(/\.[^.]+$/, '');
    const fps = Math.round(entry.meta.fps || 30);
    const anns = entry.annotations_doc.annotations || [];
    if (format === 'markdown') {
      const lines = [
        `# Video Annotations — ${entry.meta.name}`,
        '',
        `- Resolution: ${entry.meta.width}×${entry.meta.height} @ ${fps}fps (${entry.meta.duration}s)`,
        `- Total annotations: ${anns.length}`,
        '',
        ...anns.map(
          (a, i) =>
            `${i + 1}. **[${fmtTc(a.time)} · F${a.frame ?? 0}]** (${a.status || 'open'}) ${a.text}` +
            (a.box ? ` — \`box(${a.box.x.toFixed(2)},${a.box.y.toFixed(2)},${a.box.w.toFixed(2)}×${a.box.h.toFixed(2)})\`` : '')
        ),
        '',
      ];
      return { filename: `${base}_annotations.md`, content: lines.join('\n'), mime: 'text/markdown;charset=utf-8' };
    }
    if (format === 'srt') {
      const blocks = anns.map((a, i) => {
        const t0 = a.time || 0;
        const t1 = a.end_time && a.end_time > t0 ? a.end_time : t0 + 1.5;
        return `${i + 1}\n${fmtSrt(t0)} --> ${fmtSrt(t1)}\n${a.text}\n`;
      });
      return { filename: `${base}_annotations.srt`, content: blocks.join('\n'), mime: 'text/plain;charset=utf-8' };
    }
    if (format === 'edl') {
      const lines = [`TITLE: ${base}`, 'FCM: NON-DROP FRAME', ''];
      anns.forEach((a, i) => {
        const idx = String(i + 1).padStart(3, '0');
        const tcIn = fmtSmpte(a.time || 0, fps);
        const tcOut = fmtSmpte((a.end_time && a.end_time > a.time ? a.end_time : (a.time || 0) + 1 / fps), fps);
        lines.push(`${idx}  001      V     C        ${tcIn} ${tcOut} ${tcIn} ${tcOut}`);
        lines.push(`* FROM CLIP NAME: ${entry.meta.name}`);
        lines.push(`|C:ResolveColorRed |M:${a.text.replace(/\|/g, '/')} |D:1`);
        lines.push('');
      });
      return { filename: `${base}_markers.edl`, content: lines.join('\n'), mime: 'text/plain;charset=utf-8' };
    }
    if (format === 'fcpxml') {
      const durF = Math.max(1, Math.round((entry.meta.duration || 3) * fps));
      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const markers = anns
        .map((a) => {
          const startF = Math.max(0, Math.round((a.time || 0) * fps));
          const spanF = a.end_time && a.end_time > a.time ? Math.max(1, Math.round((a.end_time - a.time) * fps)) : 1;
          return `          <marker start="${startF}/${fps}s" duration="${spanF}/${fps}s" value="${esc(a.text)}"/>`;
        })
        .join('\n');
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<!DOCTYPE fcpxml>\n` +
        `<fcpxml version="1.9">\n` +
        `  <resources>\n` +
        `    <format id="r1" frameDuration="1/${fps}s" width="${entry.meta.width}" height="${entry.meta.height}"/>\n` +
        `    <asset id="r2" name="${esc(entry.meta.name)}" duration="${durF}/${fps}s"/>\n` +
        `  </resources>\n` +
        `  <library><event name="Video Annotator"><project name="${esc(base)}">\n` +
        `    <sequence format="r1" duration="${durF}/${fps}s"><spine>\n` +
        `      <asset-clip name="${esc(entry.meta.name)}" ref="r2" duration="${durF}/${fps}s">\n` +
        `${markers}\n` +
        `      </asset-clip>\n` +
        `    </spine></sequence>\n` +
        `  </project></event></library>\n` +
        `</fcpxml>\n`;
      return { filename: `${base}_markers.fcpxml`, content: xml, mime: 'application/xml;charset=utf-8' };
    }
    return null;
  }

  // ── Client-Side Offscreen Video Frame Sampler (Real Pixel Diff & Auto-QC) ──
  async function loadOffscreenVideo(url) {
    return new Promise((resolve, reject) => {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.crossOrigin = 'anonymous';
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        v.onloadeddata = null;
        v.onerror = null;
        disposeOffscreen(v);
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error('video load timeout')), 8000);
      v.onloadeddata = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        v.onloadeddata = null;
        v.onerror = null;
        resolve(v);
      };
      v.onerror = () => fail(new Error('video decode failed'));
      v.src = url;
    });
  }

  function seekOffscreen(v, sec) {
    return new Promise((resolve) => {
      const target = Math.max(0, Math.min(Math.max(0, (v.duration || 0) - 0.04), sec));
      if (Math.abs((v.currentTime || 0) - target) < 0.015 && v.readyState >= 2) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        v.onseeked = null;
        resolve();
      };
      const timer = setTimeout(finish, 1200);
      v.onseeked = () => {
        clearTimeout(timer);
        finish();
      };
      try {
        v.currentTime = target;
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  }

  function disposeOffscreen(v) {
    if (!v) return;
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch {}
  }

  /** Real noise-filtered 8×8 block diff + connected-component bounding boxes (mirrors lib/vision_core.mjs) */
  function analyzeFramePairDiff(dBefore, dAfter, W, H) {
    const bw = 8;
    const bh = 8;
    const cols = Math.floor(W / bw);
    const rows = Math.floor(H / bh);
    const hot = new Uint8Array(cols * rows);
    let changedPixels = 0;
    let worstBlock = 0;

    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        let sumDiff = 0;
        let blockChanged = 0;
        for (let py = 0; py < bh; py++) {
          const y = gy * bh + py;
          for (let px = 0; px < bw; px++) {
            const x = gx * bw + px;
            const i = (y * W + x) * 4;
            const dr = Math.abs(dAfter[i] - dBefore[i]);
            const dg = Math.abs(dAfter[i + 1] - dBefore[i + 1]);
            const db = Math.abs(dAfter[i + 2] - dBefore[i + 2]);
            const m = Math.max(dr, dg, db);
            sumDiff += m;
            if (m >= 18) {
              changedPixels += 1;
              blockChanged += 1;
            }
          }
        }
        const meanBlock = sumDiff / (bw * bh);
        if (meanBlock > worstBlock) worstBlock = meanBlock;
        if (meanBlock >= 10 || blockChanged >= 10) {
          hot[gy * cols + gx] = 1;
        }
      }
    }

    // Group connected hot blocks (with 1-cell dilation gap tolerance) into distinct regions
    const seen = new Uint8Array(cols * rows);
    const regions = [];
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const idx = gy * cols + gx;
        if (!hot[idx] || seen[idx]) continue;
        let minX = gx, maxX = gx, minY = gy, maxY = gy, count = 0;
        const queue = [[gx, gy]];
        seen[idx] = 1;
        while (queue.length) {
          const [cx, cy] = queue.pop();
          count += 1;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const nx = cx + dx, ny = cy + dy;
              if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
              const nIdx = ny * cols + nx;
              if (hot[nIdx] && !seen[nIdx]) {
                seen[nIdx] = 1;
                queue.push([nx, ny]);
              }
            }
          }
        }
        if (count >= 2) {
          const padX = 0.008, padY = 0.01;
          const x = Math.max(0, (minX * bw) / W - padX);
          const y = Math.max(0, (minY * bh) / H - padY);
          const x2 = Math.min(1, ((maxX + 1) * bw) / W + padX);
          const y2 = Math.min(1, ((maxY + 1) * bh) / H + padY);
          regions.push({
            x: Number(x.toFixed(4)),
            y: Number(y.toFixed(4)),
            w: Number(Math.max(0.02, x2 - x).toFixed(4)),
            h: Number(Math.max(0.02, y2 - y).toFixed(4)),
            blocks: count,
          });
        }
      }
    }
    regions.sort((a, b) => b.blocks - a.blocks);
    return {
      changed_pct: Number(((changedPixels / (W * H)) * 100).toFixed(2)),
      worst_block_diff: Number(worstBlock.toFixed(2)),
      regions: regions.slice(0, 6),
    };
  }

  async function computeBrowserVideoDiff(mainEntry, cmpEntry, offsetSec = 0) {
    const cacheKey = `${cmpEntry.session_id}|${mainEntry.session_id}|${Number(offsetSec || 0).toFixed(3)}`;
    if (diffCache.has(cacheKey)) return diffCache.get(cacheKey);

    const W = 320, H = 180;
    const cA = document.createElement('canvas'); cA.width = W; cA.height = H;
    const cB = document.createElement('canvas'); cB.width = W; cB.height = H;
    const xA = cA.getContext('2d', { willReadFrequently: true });
    const xB = cB.getContext('2d', { willReadFrequently: true });

    let vMain = null, vCmp = null;
    try {
      const [rMain, rCmp] = await Promise.allSettled([
        loadOffscreenVideo(mainEntry.mediaUrl),
        loadOffscreenVideo(cmpEntry.mediaUrl),
      ]);
      if (rMain.status === 'fulfilled') vMain = rMain.value;
      if (rCmp.status === 'fulfilled') vCmp = rCmp.value;
      if (rMain.status !== 'fulfilled') throw rMain.reason;
      if (rCmp.status !== 'fulfilled') throw rCmp.reason;
      const dur = Math.max(0.5, Math.min(vMain.duration || mainEntry.meta.duration || 3, 60));
      const fps = mainEntry.meta.fps || 30;
      const sampleCount = Math.min(12, Math.max(6, Math.ceil(dur * 2)));
      const samples = [];
      for (let i = 0; i < sampleCount; i++) {
        const t = Number((((i + 0.5) / sampleCount) * dur).toFixed(3));
        await Promise.all([seekOffscreen(vMain, t), seekOffscreen(vCmp, Math.max(0, t + (Number(offsetSec) || 0)))]);
        xA.drawImage(vCmp, 0, 0, W, H);
        xB.drawImage(vMain, 0, 0, W, H);
        const m = analyzeFramePairDiff(xA.getImageData(0, 0, W, H).data, xB.getImageData(0, 0, W, H).data, W, H);
        samples.push({ time: t, frame: Math.round(t * fps), ...m });
      }

      const changedSamples = samples.filter((s) => s.changed_pct >= 0.4 || s.worst_block_diff >= 8);
      const changedSegments = [];
      for (const s of changedSamples) {
        const last = changedSegments[changedSegments.length - 1];
        const step = dur / sampleCount;
        if (last && s.time - last.end_time <= step * 1.6) {
          last.end_time = Number(Math.min(dur, s.time + step * 0.5).toFixed(3));
          if (s.changed_pct > last.peak_changed_pct) {
            last.peak_changed_pct = s.changed_pct;
            last.peak_time = s.time;
            last.regions = s.regions;
          }
        } else {
          changedSegments.push({
            start_time: Number(Math.max(0, s.time - step * 0.5).toFixed(3)),
            end_time: Number(Math.min(dur, s.time + step * 0.5).toFixed(3)),
            peak_time: s.time,
            peak_changed_pct: s.changed_pct,
            regions: s.regions,
          });
        }
      }
      const maxPct = samples.reduce((acc, s) => Math.max(acc, s.changed_pct), 0);
      const verdict =
        changedSegments.length === 0 ? 'identical' : maxPct >= 35 ? 'widespread_change' : 'localized_change';
      const result = {
        verdict,
        identical: verdict === 'identical',
        summary: {
          max_changed_pct: maxPct,
          changed_segment_count: changedSegments.length,
        },
        changed_segments: changedSegments,
        key_frames: changedSamples.length ? changedSamples : samples.slice(0, 1),
      };
      diffCache.set(cacheKey, result);
      return result;
    } finally {
      disposeOffscreen(vMain);
      disposeOffscreen(vCmp);
    }
  }

  async function computeBrowserQc(entry, force = false) {
    if (!force && qcCache.has(entry.session_id)) return qcCache.get(entry.session_id);
    const W = 160, H = 90;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    let v = null;
    const issues = [];
    const scenes = [];
    let blackCount = 0;
    let freezeCount = 0;

    try {
      v = await loadOffscreenVideo(entry.mediaUrl);
      const dur = Math.max(0.5, v.duration || entry.meta.duration || 3);
      const fps = entry.meta.fps || 30;
      const steps = Math.min(30, Math.max(8, Math.ceil(dur * 2)));
      let prevLuma = null;
      let freezeStart = null;

      for (let i = 0; i < steps; i++) {
        const t = Number(((i / Math.max(1, steps - 1)) * Math.max(0.1, dur - 0.05)).toFixed(3));
        await seekOffscreen(v, t);
        ctx.drawImage(v, 0, 0, W, H);
        const px = ctx.getImageData(0, 0, W, H).data;
        const luma = new Uint8Array(W * H);
        let sum = 0;
        for (let p = 0, j = 0; p < px.length; p += 4, j++) {
          const y = Math.round(0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2]);
          luma[j] = y;
          sum += y;
        }
        const mean = sum / (W * H);
        if (mean < 12) {
          blackCount += 1;
          issues.push({
            id: `qc-black-${i}`,
            kind: 'black',
            severity: 'warn',
            time: t,
            frame: Math.round(t * fps),
            label: `Near-black frame (${mean.toFixed(0)}/255 luma)`,
            suggested_note: `Check unexpected black frame at ${fmtTc(t)}`,
          });
        }
        if (prevLuma) {
          let diffSum = 0;
          for (let j = 0; j < luma.length; j++) diffSum += Math.abs(luma[j] - prevLuma[j]);
          const mad = diffSum / luma.length;
          if (mad > 26) {
            scenes.push({ time: t, frame: Math.round(t * fps), score: Number((mad / 255).toFixed(2)) });
          }
          if (mad < 0.45 && dur > 3.5) {
            if (freezeStart === null) freezeStart = t;
          } else {
            if (freezeStart !== null && t - freezeStart >= 1.8) {
              freezeCount += 1;
              issues.push({
                id: `qc-freeze-${i}`,
                kind: 'freeze',
                severity: 'info',
                time: freezeStart,
                end_time: t,
                frame: Math.round(freezeStart * fps),
                end_frame: Math.round(t * fps),
                label: `Static / frozen segment (${(t - freezeStart).toFixed(1)}s)`,
                suggested_note: `Verify static hold from ${fmtTc(freezeStart)} to ${fmtTc(t)}`,
              });
            }
            freezeStart = null;
          }
        }
        prevLuma = luma;
      }
    } catch {} finally {
      disposeOffscreen(v);
    }

    if (entry.file && entry.meta.has_audio === null) {
      await computeBrowserWaveform(entry);
    }
    const report = {
      ok: true,
      analyzed_at: new Date().toISOString(),
      summary: {
        status: issues.some((i) => i.severity !== 'info') ? 'warn' : 'ok',
        issue_count: issues.length,
        alert_count: issues.filter((i) => i.severity !== 'info').length,
        info_count: issues.filter((i) => i.severity === 'info').length,
        black_frames: blackCount,
        freeze_frames: freezeCount,
        silence_gaps: 0,
        scene_cuts: scenes.length,
        loudness_status: entry.meta.has_audio === true ? 'unavailable' : 'no_audio',
        loudness_lufs: null,
        true_peak_dbtp: null,
      },
      scenes,
      issues,
    };
    qcCache.set(entry.session_id, report);
    return report;
  }

  const MAX_WAVEFORM_DECODE_BYTES = 64 * 1024 * 1024;
  async function computeBrowserWaveform(entry) {
    if (waveformCache.has(entry.session_id)) return waveformCache.get(entry.session_id);
    if (entry.meta.has_audio === false || !entry.file || entry.file.size > MAX_WAVEFORM_DECODE_BYTES) {
      const empty = { has_audio: false, peaks: [], ceiling_ratio: 0, detailRate: 0, detailB64: '' };
      waveformCache.set(entry.session_id, empty);
      return empty;
    }
    let ac = null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('no AudioContext');
      ac = new AC();
      const buf = await entry.file.arrayBuffer();
      const decoded = await ac.decodeAudioData(buf);
      entry.meta.has_audio = true;
      const ch = decoded.getChannelData(0);
      const bucketCount = 600;
      const step = Math.max(1, Math.floor(ch.length / bucketCount));
      const peaks = [];
      let maxVal = 0.001;
      for (let i = 0; i < bucketCount; i++) {
        let p = 0;
        const start = i * step;
        const end = Math.min(ch.length, start + step);
        for (let j = start; j < end; j += 4) {
          const a = Math.abs(ch[j]);
          if (a > p) p = a;
        }
        peaks.push(p);
        if (p > maxVal) maxVal = p;
      }
      const normPeaks = peaks.map((p) => Number((p / maxVal).toFixed(3)));
      const detailRate = 100;
      const detailLen = Math.min(30000, Math.max(1, Math.round(decoded.duration * detailRate)));
      const detailBytes = new Uint8Array(detailLen);
      const dStep = Math.max(1, Math.floor(ch.length / detailLen));
      for (let i = 0; i < detailLen; i++) {
        let p = 0;
        const start = i * dStep;
        const end = Math.min(ch.length, start + dStep);
        for (let j = start; j < end; j += 4) {
          const a = Math.abs(ch[j]);
          if (a > p) p = a;
        }
        detailBytes[i] = Math.min(255, Math.round((p / maxVal) * 255));
      }
      let bin = '';
      for (let i = 0; i < detailBytes.length; i++) bin += String.fromCharCode(detailBytes[i]);
      const out = {
        has_audio: true,
        peaks: normPeaks,
        ceiling_ratio: Number(maxVal.toFixed(3)),
        detailRate,
        detailB64: btoa(bin),
      };
      waveformCache.set(entry.session_id, out);
      return out;
    } catch {
      if (entry.meta.has_audio === null) entry.meta.has_audio = false;
      const empty = { has_audio: false, peaks: [], ceiling_ratio: 0, detailRate: 0, detailB64: '' };
      waveformCache.set(entry.session_id, empty);
      return empty;
    } finally {
      if (ac) {
        try { ac.close(); } catch {}
      }
    }
  }

  // ── API Response Helpers ──────────────────────────────────────────
  function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  function listSessionsPayload() {
    return Array.from(sessions.values()).map((s) => ({
      session_id: s.session_id,
      video_path: s.video_path,
      name: s.meta.name,
      duration: s.meta.duration,
      fps: s.meta.fps,
      open_count: (s.annotations_doc.annotations || []).filter((a) => a.status === 'open').length,
      total_count: (s.annotations_doc.annotations || []).length,
    }));
  }

  function buildParentReviewFor(entry) {
    if (!entry?.annotations_doc?.parent_video) return null;
    const pSid = pathToSid.get(entry.annotations_doc.parent_video);
    const pEntry = pSid ? sessions.get(pSid) : null;
    if (!pEntry) return null;
    const items = (pEntry.annotations_doc.annotations || []).filter(
      (a) => a.status === 'needs_review' || a.status === 'open'
    );
    return {
      session_id: pEntry.session_id,
      video_path: pEntry.video_path,
      name: pEntry.meta.name,
      meta: pEntry.meta,
      items,
      total_count: (pEntry.annotations_doc.annotations || []).length,
    };
  }

  function buildActivatePayload(entry) {
    return {
      ok: true,
      session_id: entry.session_id,
      meta: entry.meta,
      annotations_doc: entry.annotations_doc,
      parent_review: buildParentReviewFor(entry),
      prev_snapshot: null,
      sessions: listSessionsPayload(),
      rev: `pg-rev-${revCounter}`,
      ffmpeg_status: { ready: true, available: true, bundled: false, source: 'browser-playground' },
      ai_waiter: { active: false, host: '' },
      host_target: { host: '', thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' },
      target_session_seq: 0,
    };
  }

  function readReqJson(init) {
    if (!init || !init.body) return {};
    if (typeof init.body === 'string') {
      try { return JSON.parse(init.body); } catch { return {}; }
    }
    return {};
  }

  // ── Intercept `/api/*` Fetch Requests ─────────────────────────────
  window.fetch = async function patchedPlaygroundFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input || '');
    let parsed;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return origFetch(input, init);
    }
    const apiIdx = parsed.pathname.indexOf('/api/');
    if (apiIdx === -1) {
      return origFetch(input, init);
    }
    const route = parsed.pathname.slice(apiIdx);
    const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();

    if (route === '/api/health') {
      return jsonResponse({ ok: true, mode: 'browser-playground' });
    }

    if (route === '/api/activate' && method === 'POST') {
      const body = await readReqJson(init);
      let entry = null;
      if (body.sid && sessions.has(body.sid)) {
        entry = sessions.get(body.sid);
      } else if (body.video_path && pathToSid.has(body.video_path)) {
        entry = sessions.get(pathToSid.get(body.video_path));
      } else if (!body.forCompare) {
        entry = sessions.get(activeMainSid) || sessions.get('demo-v2');
      }
      if (!entry) {
        return jsonResponse({ error: `Video not found in browser playground: ${body.video_path || body.sid || ''}` }, 404);
      }
      if (!body.forCompare) {
        activeMainSid = entry.session_id;
        lastSubmittedPrompt = '';
        setTimeout(() => emitParentState('activate'), 0);
      }
      return jsonResponse(buildActivatePayload(entry));
    }

    if (route === '/api/rev' && method === 'GET') {
      const sid = parsed.searchParams.get('sid') || activeMainSid;
      const entry = sessions.get(sid);
      return jsonResponse({
        rev: `pg-rev-${revCounter}`,
        sid: entry ? entry.session_id : null,
        video_mtime_ms: entry ? entry.mtime_ms : 0,
        sessions_count: sessions.size,
        ai_waiter: { active: false, host: '' },
        host_target: { host: '', thread_id: '', is_desktop: false, terminal_app: '', mode: 'none' },
        target_session_seq: 0,
      });
    }

    if (route === '/api/sessions' && method === 'GET') {
      return jsonResponse({ sessions: listSessionsPayload() });
    }

    if (route === '/api/session-annotations' && method === 'GET') {
      const sid = parsed.searchParams.get('sid') || activeMainSid;
      const entry = sessions.get(sid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      return jsonResponse({
        session_id: entry.session_id,
        annotations: structuredClone(entry.annotations_doc.annotations || []),
        annotations_doc: entry.annotations_doc,
        parent_review: buildParentReviewFor(entry),
        rev: `pg-rev-${revCounter}`,
      });
    }

    if (route === '/api/session-annotations' && method === 'POST') {
      const body = readReqJson(init);
      const entry = sessions.get(body.sid || activeMainSid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      if (Array.isArray(body.annotations)) {
        entry.annotations_doc.annotations = structuredClone(body.annotations);
        entry.annotations_doc.version = (entry.annotations_doc.version || 1) + 1;
      }
      const rev = bumpRev();
      lastSubmittedPrompt = '';
      setTimeout(() => emitParentState('annotations-saved'), 0);
      return jsonResponse({
        ok: true,
        annotations: entry.annotations_doc.annotations,
        document: entry.annotations_doc,
        annotations_doc: entry.annotations_doc,
        rev,
      });
    }

    if (route === '/api/load-demo' && method === 'POST') {
      registerBuiltInSessions();
      activeMainSid = 'demo-v2';
      diffCache.clear();
      qcCache.clear();
      bumpRev();
      setTimeout(() => emitParentState('demo-loaded'), 0);
      return jsonResponse({ ok: true, session_id: 'demo-v2', parent_session_id: 'demo-v1' });
    }

    if (route === '/api/discover' && method === 'POST') {
      const videos = Array.from(sessions.values()).map((s) => ({
        name: s.meta.name,
        path: s.video_path,
        parent: s.video_path.startsWith('/local/') ? 'Local (0 upload)' : 'Built-in Demo',
        size_bytes: s.meta.size_bytes,
        mtime_ms: s.mtime_ms,
      }));
      return jsonResponse({ videos });
    }

    if (route === '/api/browse-dir' && method === 'POST') {
      const videos = Array.from(sessions.values()).map((s) => ({
        name: s.meta.name,
        path: s.video_path,
        size_bytes: s.meta.size_bytes,
      }));
      return jsonResponse({
        current_dir: '/browser-playground',
        parent_dir: '',
        shortcuts: [{ label: 'Built-in Demo', path: '/browser-playground' }],
        dirs: [],
        videos,
      });
    }

    if (route === '/api/pick-file' && method === 'POST') {
      const body = readReqJson(init);
      const file = await pickLocalFileViaInput();
      if (!file) return jsonResponse({ ok: true, cancelled: true });
      const entry = await registerLocalVideoFile(file);
      if (!body.forCompare) activeMainSid = entry.session_id;
      return jsonResponse({ ok: true, session_id: entry.session_id, path: entry.video_path, meta: entry.meta });
    }

    if (route === '/api/video-diff' && method === 'POST') {
      const body = await readReqJson(init);
      const mainEntry = sessions.get(body.sid || activeMainSid);
      const cmpEntry = sessions.get(body.compare_sid);
      if (!mainEntry || !cmpEntry) return jsonResponse({ error: 'Compare session missing' }, 404);
      const report = await computeBrowserVideoDiff(mainEntry, cmpEntry, body.offset_sec || 0);
      setTimeout(() => emitParentState('video-diff', { diff: report }), 0);
      return jsonResponse(report);
    }

    if (route === '/api/qc' && method === 'POST') {
      const body = await readReqJson(init);
      const entry = sessions.get(body.sid || activeMainSid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      const report = await computeBrowserQc(entry, Boolean(body.force));
      return jsonResponse(report);
    }

    if (route === '/api/session-waveform' && method === 'GET') {
      const sid = parsed.searchParams.get('sid') || activeMainSid;
      const entry = sessions.get(sid);
      if (!entry) return jsonResponse({ peaks: [], ceiling_ratio: 0 });
      const wf = await computeBrowserWaveform(entry);
      return jsonResponse({ has_audio: wf.has_audio, peaks: wf.peaks, ceiling_ratio: wf.ceiling_ratio });
    }

    if (route === '/api/session-waveform-detail' && method === 'GET') {
      const sid = parsed.searchParams.get('sid') || activeMainSid;
      const entry = sessions.get(sid);
      if (!entry) return jsonResponse({ has_audio: false, rate: 0, b64: '' });
      const wf = await computeBrowserWaveform(entry);
      return jsonResponse({ has_audio: wf.has_audio, rate: wf.detailRate, b64: wf.detailB64 });
    }

    if (route === '/api/parent-review-action' && method === 'POST') {
      const body = readReqJson(init);
      const entry = sessions.get(body.sid || activeMainSid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      const pSid =
        body.parent_sid ||
        (entry.annotations_doc.parent_video ? pathToSid.get(entry.annotations_doc.parent_video) : null);
      const pEntry = pSid ? sessions.get(pSid) : null;
      if (!pEntry) return jsonResponse({ error: 'Parent review session not found' }, 404);
      const action = body.action;
      const now = new Date().toISOString();
      if (action === 'approve_all') {
        for (const a of pEntry.annotations_doc.annotations) {
          if (a.status === 'needs_review' || a.status === 'open') {
            a.status = 'resolved';
            a.updated_at = now;
          }
        }
      } else if (action === 'reopen_one' && body.annotation_id) {
        const item = pEntry.annotations_doc.annotations.find((a) => a.id === body.annotation_id);
        if (item) {
          item.status = 'open';
          item.updated_at = now;
          const clone = {
            ...structuredClone(item),
            id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            status: 'open',
            updated_at: now,
          };
          entry.annotations_doc.annotations.push(clone);
        }
      } else if (body.annotation_id) {
        const item = pEntry.annotations_doc.annotations.find((a) => a.id === body.annotation_id);
        if (item) {
          item.status = body.status || 'resolved';
          item.updated_at = now;
        }
      }
      const rev = bumpRev();
      setTimeout(() => emitParentState('parent-review-action'), 0);
      return jsonResponse({
        ok: true,
        annotations: entry.annotations_doc.annotations,
        document: entry.annotations_doc,
        annotations_doc: entry.annotations_doc,
        parent_review: buildParentReviewFor(entry),
        rev,
      });
    }

    if (route === '/api/link-parent' && method === 'POST') {
      const body = readReqJson(init);
      const entry = sessions.get(body.sid || activeMainSid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      if ('parent_video_path' in body) {
        entry.annotations_doc.parent_video = body.parent_video_path || null;
      } else if (body.parent_sid) {
        const pEntry = sessions.get(body.parent_sid);
        if (!pEntry) return jsonResponse({ error: 'Parent session not found' }, 404);
        entry.annotations_doc.parent_video = pEntry.video_path;
      }
      const rev = bumpRev();
      setTimeout(() => emitParentState('link-parent'), 0);
      return jsonResponse({ ok: true, parent_review: buildParentReviewFor(entry), rev });
    }

    if (route === '/api/upload-ref-image' && method === 'POST') {
      const body = await readReqJson(init);
      const sid = body.sid || activeMainSid;
      const rawName = String(body.filename || 'ref.png').replace(/[^A-Za-z0-9_.-]/g, '_') || 'ref.png';
      const fname = `ref-${Date.now().toString(36)}-${++refUploadSeq}-${rawName}`;
      const dataUrl = String(body.data_url || '');
      if (!dataUrl.startsWith('data:image/')) return jsonResponse({ error: 'Invalid image data' }, 400);
      const mime = dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/png';
      refImages.set(`${sid}:${fname}`, { dataUrl, mime });
      return jsonResponse({ ok: true, ref_image: fname, file_name: fname, preview_url: dataUrl });
    }

    if (route === '/api/ref-image' && method === 'GET') {
      const sid = parsed.searchParams.get('sid') || activeMainSid;
      const fname = parsed.searchParams.get('file') || '';
      const stored = refImages.get(`${sid}:${fname}`);
      if (!stored) return jsonResponse({ error: 'Reference image not found' }, 404);
      const b64 = stored.dataUrl.split(',')[1] || '';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { status: 200, headers: { 'Content-Type': stored.mime } });
    }

    if (route === '/api/export' && method === 'POST') {
      const body = await readReqJson(init);
      const entry = sessions.get(body.sid || activeMainSid);
      if (!entry) return jsonResponse({ error: 'Session not found' }, 404);
      if (body.format === 'burned_mp4') {
        return jsonResponse(
          { error: 'Burned MP4 export uses local FFmpeg — run "npx video-annotator demo" locally to export MP4.' },
          400
        );
      }
      const built = buildExportFile(entry, body.format);
      if (!built) return jsonResponse({ error: `Unsupported export format: ${body.format}` }, 400);
      triggerBrowserDownload(built.filename, built.content, built.mime);
      return jsonResponse({ ok: true, output_path: built.filename });
    }

    if (route === '/api/session-submit' && method === 'POST') {
      const body = await readReqJson(init);
      const msg = String(body.message || '');
      if (msg) {
        lastSubmittedPrompt = msg;
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(msg).catch(() => {});
        }
      }
      const rev = bumpRev();
      setTimeout(() => emitParentState('submitted', { submittedPrompt: msg }), 0);
      return jsonResponse({
        ok: true,
        delivered: false,
        delivery_mode: 'clipboard',
        rev,
      });
    }

    if (route === '/api/ensure-ffmpeg' && method === 'POST') {
      return jsonResponse({ ok: true, ready: true, available: true });
    }

    if (route === '/api/check-release' && method === 'GET') {
      return jsonResponse({
        ok: true,
        current_version: '1.0.0',
        latest_version: '1.0.0',
        update_available: false,
        release_url: 'https://github.com/oldsixxiaolv/video-annotator/releases/latest',
        published_at: '',
        notes: { zh: '', en: '' },
      });
    }

    if (route === '/api/pick-color' && method === 'POST') {
      return jsonResponse({ ok: false, unsupported: true });
    }

    return jsonResponse({ ok: true });
  };

  // Hide local-FFmpeg-only burned MP4 option inside zero-install browser playground
  const hideUnsupportedPlaygroundControls = () => {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
    const mp4Btn = document.querySelector('#exportMenu button[data-export="burned_mp4"]');
    if (mp4Btn) mp4Btn.style.display = 'none';
  };
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', hideUnsupportedPlaygroundControls, { once: true });
  } else {
    hideUnsupportedPlaygroundControls();
  }

  // ── Outer Landing Page postMessage Bridge ─────────────────────────
  window.addEventListener('message', async (ev) => {
    const data = ev.data;
    if (!data || data.type !== 'va-host-cmd') return;
    if (data.action === 'set-lang' && window.__va?.setLang) {
      window.__va.setLang(data.lang);
      emitParentState('lang-changed');
    } else if (data.action === 'toggle-compare' && window.__va?.toggleCompare) {
      window.__va.toggleCompare();
    } else if (data.action === 'run-qc' && window.__va?.runQc) {
      window.__va.runQc(false);
    } else if (data.action === 'load-demo' && window.__va?.activateSession) {
      registerBuiltInSessions();
      activeMainSid = 'demo-v2';
      diffCache.clear();
      qcCache.clear();
      await window.__va.activateSession({ sid: 'demo-v2', autoCompareParent: true });
    } else if (data.action === 'load-local-file' && data.file && window.__va?.activateSession) {
      const entry = await registerLocalVideoFile(data.file);
      activeMainSid = entry.session_id;
      await window.__va.activateSession({ sid: entry.session_id });
    } else if (data.action === 'pick-local' && window.__va?.activateSession) {
      const file = await pickLocalFileViaInput();
      if (file) {
        const entry = await registerLocalVideoFile(file);
        activeMainSid = entry.session_id;
        await window.__va.activateSession({ sid: entry.session_id });
      }
    }
  });
})();
