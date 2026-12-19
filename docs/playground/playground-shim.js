/**
 * Zero-Install Browser Playground Backend Shim for Video Annotator (`docs/playground/`).
 *
 * Runs the EXACT same `web/index.html`, `web/styles.css`, and 15 `web/js/*.js` modules
 * 100% locally in the browser (zero server, zero uploads) by intercepting `/api/*`
 * `window.fetch` calls with an in-memory session store, client-side Canvas pixel diff,
 * client-side Auto-QC, Web Audio waveform decoder, real Markdown/SRT/EDL/FCPXML export,
 * a single-file offline HTML review report (client-side annotated keyframes),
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
    // Single-file HTML review report captures keyframes client-side → returns a Promise.
    if (format === 'html') return buildHtmlReportFile(entry);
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

  // ── Single-File Shareable HTML Review Report ─────────────────────
  // Verbatim port of lib/html_report.mjs (keep in sync) so the zero-install playground
  // downloads the exact same offline `.review.html` as `export_annotations({ format: 'html' })`.
  const VaReport = (() => {
const REPORT_REPO_URL = 'https://github.com/oldsixxiaolv/video-annotator';
const REPORT_SITE_URL = 'https://github.lvyihang.top/video-annotator/';

/** Embedding budget shared with lib/exporter.mjs so shared reports stay lightweight. */
const HTML_REPORT_LIMITS = Object.freeze({
  maxEmbeddedFrames: 12,
  maxEmbeddedBytes: 6 * 1024 * 1024,
});

const STATUS_LABELS = Object.freeze({ open: 'Open', needs_review: 'Needs Review', resolved: 'Resolved' });
const DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Returns the URI only when it is a strict base64 raster `data:` URI, else ''. */
function safeImageDataUri(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s && DATA_URI_RE.test(s) ? s : '';
}

function safeHex(value) {
  const s = String(value ?? '').trim();
  return HEX_RE.test(s) ? s.toUpperCase() : '';
}

/** JSON safe to inline inside <script type="application/json">. */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const f2 = (v) => num(v).toFixed(2);
const pad2 = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');
const signed = (n) => `${n >= 0 ? '+' : ''}${n}`;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

function fmtTc(seconds) {
  const totalMs = Math.round(Math.max(0, num(seconds)) * 1000);
  const totalS = Math.floor(totalMs / 1000);
  const totalM = Math.floor(totalS / 60);
  const h = Math.floor(totalM / 60);
  const body = `${pad2(totalM % 60)}:${pad2(totalS % 60)}.${pad3(totalMs % 1000)}`;
  return h > 0 ? `${pad2(h)}:${body}` : body;
}

function fmtFps(fps) {
  const f = num(fps, 30);
  return Number.isInteger(f) ? String(f) : String(Number(f.toPrecision(5)));
}

function isBox(b) {
  return Boolean(b && typeof b === 'object' && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(b[k]))));
}

function isArrow(a) {
  return Boolean(a && typeof a === 'object' && ['x1', 'y1', 'x2', 'y2'].every((k) => Number.isFinite(Number(a[k]))));
}

function boxPx(b, W, H) {
  return {
    x: Math.round(num(b.x) * W),
    y: Math.round(num(b.y) * H),
    w: Math.max(1, Math.round(num(b.w) * W)),
    h: Math.max(1, Math.round(num(b.h) * H)),
  };
}

function moveDelta(box, target, W, H) {
  if (!isBox(box) || !isBox(target) || !(W > 0) || !(H > 0)) return null;
  const a = boxPx(box, W, H);
  const b = boxPx(target, W, H);
  return {
    dx_px: Math.round(b.x + b.w / 2 - (a.x + a.w / 2)),
    dy_px: Math.round(b.y + b.h / 2 - (a.y + a.h / 2)),
    scale_x: Math.round((b.w / a.w) * 1000) / 1000,
  };
}

function normStatus(s) {
  return Object.prototype.hasOwnProperty.call(STATUS_LABELS, s) ? s : 'open';
}

function normMeta(raw = {}) {
  const path = String(raw.path || '');
  return {
    path,
    name: String(raw.name || path.split(/[\\/]/).pop() || 'video'),
    width: Math.max(0, Math.trunc(num(raw.width))),
    height: Math.max(0, Math.trunc(num(raw.height))),
    fps: num(raw.fps, 30) > 0 ? num(raw.fps, 30) : 30,
    duration: Math.max(0, num(raw.duration)),
    total_frames: Math.max(0, Math.trunc(num(raw.total_frames))),
  };
}

// ── Agent prompt (Markdown) ──────────────────────────────────────────────────

function promptBlock(a, meta, frame) {
  const status = normStatus(a.status);
  const W = meta.width;
  const H = meta.height;
  let tc = fmtTc(a.time);
  if (a.end_time != null && num(a.end_time) > num(a.time)) tc += ` → ${fmtTc(a.end_time)}`;
  let fr = `F${Math.trunc(num(a.frame))}`;
  if (a.end_frame != null && num(a.end_frame) > num(a.frame)) fr += `–F${Math.trunc(num(a.end_frame))}`;
  const tag = oneLine(a.tag) ? ` [${oneLine(a.tag)}]` : '';
  const lines = [`{n}. **[${tc} · ${fr}]** (${status})${tag} ${oneLine(a.text) || '(no note)'}`];
  if (isBox(a.box)) {
    const p = W > 0 && H > 0 ? boxPx(a.box, W, H) : null;
    lines.push(
      `   - Box (normalized x,y,w,h): ${f2(a.box.x)}, ${f2(a.box.y)}, ${f2(a.box.w)}, ${f2(a.box.h)}` +
        (p ? ` → ${p.w}×${p.h}px at (${p.x}, ${p.y})` : '')
    );
  }
  if (isBox(a.target_box)) {
    const d = moveDelta(a.box, a.target_box, W, H);
    lines.push(
      d
        ? `   - Move-To: dx=${signed(d.dx_px)}px, dy=${signed(d.dy_px)}px, scale=${d.scale_x.toFixed(2)}x (target box ${f2(a.target_box.x)}, ${f2(a.target_box.y)}, ${f2(a.target_box.w)}, ${f2(a.target_box.h)})`
        : `   - Target box (normalized): ${f2(a.target_box.x)}, ${f2(a.target_box.y)}, ${f2(a.target_box.w)}, ${f2(a.target_box.h)}`
    );
  }
  if (isArrow(a.arrow)) {
    lines.push(`   - Arrow (normalized): (${f2(a.arrow.x1)}, ${f2(a.arrow.y1)}) → (${f2(a.arrow.x2)}, ${f2(a.arrow.y2)})`);
  }
  if (Array.isArray(a.strokes) && a.strokes.length) {
    lines.push(`   - Pen sketch: ${a.strokes.length} stroke${a.strokes.length === 1 ? '' : 's'} (see keyframe)`);
  }
  const hex = safeHex(a.color_sample?.hex);
  if (hex) lines.push(`   - Sampled color: ${hex}`);
  if (a.ref_image) lines.push(`   - Reference image: ${oneLine(String(a.ref_image).split(/[\\/]/).pop())}`);
  if (oneLine(a.resolution_note)) lines.push(`   - Previous resolution note: ${oneLine(a.resolution_note)}`);
  const dm = frame?.diff_metrics;
  if (dm && Number.isFinite(Number(dm.box_change_pct))) {
    lines.push(
      `   - Last compare: ${num(dm.box_change_pct)}% changed inside box, ${num(dm.outside_change_pct)}% outside` +
        (dm.unintended_outside_change ? ' ⚠ unintended change outside the box' : '')
    );
  }
  if (a.id) lines.push(`   - annotation_id: \`${oneLine(a.id)}\``);
  return lines.join('\n');
}

function promptHeader(meta) {
  return [
    `## Video review fixes — \`${meta.name}\``,
    '',
    `${meta.width}×${meta.height} @ ${fmtFps(meta.fps)} fps · ${fmtTc(meta.duration)}. Apply the {count} review note(s) below.`,
    'Each note references an exact timestamp + frame; boxes are normalized [0..1] (x, y, w, h) with pixel equivalents.',
  ].join('\n');
}

function promptFooter(meta) {
  const p = meta.path || meta.name;
  return [
    '---',
    `Source video: \`${p}\``,
    `After fixing: re-render, self-verify with \`video-annotator extract "${p}" --status all --compare\` (or MCP \`extract_annotation_frames\` with compare), then mark each item \`needs_review\` via \`update_annotation_status\`.`,
  ].join('\n');
}

// ── HTML fragments ───────────────────────────────────────────────────────────

function badge(cls, label, extra = '') {
  return `<span class="va-badge ${cls}"${extra}>${label}</span>`;
}

function markupBadges(a, meta, frame) {
  const out = [];
  if (isBox(a.box)) {
    const p = meta.width > 0 && meta.height > 0 ? boxPx(a.box, meta.width, meta.height) : null;
    out.push(badge('b-box', `▢ Box${p ? ` ${p.w}×${p.h}px` : ''}`, ` title="x=${f2(a.box.x)} y=${f2(a.box.y)} w=${f2(a.box.w)} h=${f2(a.box.h)}"`));
  }
  if (isBox(a.target_box)) {
    const d = moveDelta(a.box, a.target_box, meta.width, meta.height);
    out.push(badge('b-move', d ? `⇢ Move-To dx ${signed(d.dx_px)} / dy ${signed(d.dy_px)}px` : '⇢ Target box'));
  }
  if (isArrow(a.arrow)) out.push(badge('b-arrow', '↗ Arrow'));
  if (Array.isArray(a.strokes) && a.strokes.length) {
    out.push(badge('b-pen', `✎ Pen ×${a.strokes.length}`));
  }
  const hex = safeHex(a.color_sample?.hex);
  if (hex) {
    out.push(badge('b-color', `<i class="va-swatch" style="background:${hex}"></i>${hex}`));
  }
  if (a.ref_image) out.push(badge('b-ref', `🖼 Ref ${escapeHtml(String(a.ref_image).split(/[\\/]/).pop())}`));
  const dm = frame?.diff_metrics;
  if (dm && Number.isFinite(Number(dm.box_change_pct))) {
    out.push(
      badge(
        dm.unintended_outside_change ? 'b-warn' : 'b-diff',
        `Δ in-box ${num(dm.box_change_pct)}% · outside ${num(dm.outside_change_pct)}%${dm.unintended_outside_change ? ' ⚠' : ''}`
      )
    );
  }
  return out.join('');
}

function figure(uri, alt, caption, cls = '') {
  const src = safeImageDataUri(uri);
  if (!src) return '';
  return `<figure class="va-fig ${cls}"><img class="va-zoom" loading="lazy" src="${src}" alt="${escapeHtml(alt)}">${
    caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''
  }</figure>`;
}

function renderCard(a, i, meta, frame) {
  const status = normStatus(a.status);
  const n = i + 1;
  let tc = fmtTc(a.time);
  if (a.end_time != null && num(a.end_time) > num(a.time)) tc += ` → ${fmtTc(a.end_time)}`;
  let fr = `F${Math.trunc(num(a.frame))}`;
  if (a.end_frame != null && num(a.end_frame) > num(a.frame)) fr += `–${Math.trunc(num(a.end_frame))}`;
  const main = figure(frame?.image_data_uri, `#${n} keyframe at ${tc} (${fr})`, '', 'va-main');
  const extras = [
    figure(frame?.crop_data_uri, `#${n} 1:1 ROI crop`, '1:1 ROI crop'),
    figure(frame?.filmstrip_data_uri, `#${n} motion filmstrip`, 'Motion filmstrip', 'va-wide'),
    figure(frame?.diff_data_uri, `#${n} BEFORE | AFTER | DIFF`, 'BEFORE | AFTER | DIFF ×4', 'va-wide'),
  ].join('');
  const tag = oneLine(a.tag) ? `<span class="va-tag">${escapeHtml(oneLine(a.tag))}</span>` : '';
  const text = String(a.text ?? '').trim();
  const note = String(a.resolution_note ?? '').trim();
  return `
<article class="va-card" data-status="${status}" id="note-${n}">
  <div class="va-media">${
    main || `<div class="va-noframe"><span>${escapeHtml(fr)}</span><small>No keyframe embedded</small></div>`
  }</div>
  <div class="va-body">
    <header class="va-card-head">
      <span class="va-num">#${n}</span>
      <span class="va-tc">${escapeHtml(tc)}</span>
      <span class="va-frame">${escapeHtml(fr)}</span>
      <span class="va-status s-${status}">${STATUS_LABELS[status]}</span>
      ${tag}
    </header>
    <div class="va-badges">${markupBadges(a, meta, frame)}</div>
    <p class="va-text">${text ? escapeHtml(text) : '<em class="va-muted">(no note)</em>'}</p>
    ${note ? `<p class="va-resolution"><b>Resolution:</b> ${escapeHtml(note)}</p>` : ''}
    ${extras ? `<div class="va-extras">${extras}</div>` : ''}
    <footer class="va-card-foot">
      <button type="button" class="va-btn va-btn-ghost" data-copy-index="${i}">Copy prompt</button>
      ${a.id ? `<code class="va-id" title="annotation_id">${escapeHtml(oneLine(a.id))}</code>` : ''}
    </footer>
  </div>
</article>`;
}

function qcPills(qc) {
  const s = qc && typeof qc === 'object' ? qc.summary || qc : null;
  if (!s || typeof s !== 'object') return '';
  const pills = [];
  const st = s.status === 'warn' ? 'warn' : s.status === 'ok' ? 'ok' : '';
  if (st) pills.push(`<span class="va-pill p-${st}">QC ${st === 'ok' ? '✓ OK' : `⚠ ${Math.trunc(num(s.alert_count))} alert(s)`}</span>`);
  const add = (v, label) => {
    if (Number.isFinite(Number(v)) && Number(v) > 0) pills.push(`<span class="va-pill">${Math.trunc(Number(v))} ${label}</span>`);
  };
  add(s.black_frames, 'black');
  add(s.freeze_frames, 'freeze');
  add(s.silence_gaps, 'silence');
  add(s.scene_cuts, 'cuts');
  if (s.loudness_lufs != null && Number.isFinite(Number(s.loudness_lufs))) {
    pills.push(`<span class="va-pill">${Number(s.loudness_lufs).toFixed(1)} LUFS</span>`);
  }
  return pills.join('');
}

function diffPills(diff) {
  if (!diff || typeof diff !== 'object') return '';
  const pills = [];
  if (diff.verdict) {
    const v = oneLine(diff.verdict);
    const cls = v === 'identical' ? 'p-ok' : 'p-info';
    pills.push(`<span class="va-pill ${cls}">A/B ${escapeHtml(v.replace(/_/g, ' '))}</span>`);
  }
  const s = diff.summary || {};
  if (Number.isFinite(Number(s.changed_segments_count))) {
    pills.push(`<span class="va-pill">${Math.trunc(Number(s.changed_segments_count))} changed segment(s)</span>`);
  }
  if (Number.isFinite(Number(s.max_changed_pct))) {
    pills.push(`<span class="va-pill">max Δ ${Number(s.max_changed_pct)}%</span>`);
  }
  if (s.unintended_outside_change) pills.push('<span class="va-pill p-warn">⚠ change outside ROI</span>');
  return pills.join('');
}

const REPORT_CSS = `
:root{--bg:#0a0c11;--panel:#11141b;--panel2:#161a23;--line:#222837;--text:#e7e9ef;--muted:#8a93a8;--accent:#7c6cff;--accent2:#4fa3ff;--open:#f05252;--review:#f5a524;--done:#22c55e;--radius:14px;color-scheme:dark}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Noto Sans CJK SC",sans-serif;-webkit-font-smoothing:antialiased}
.va-wrap{max-width:1180px;margin:0 auto;padding:32px 20px 48px}
.va-hero{background:radial-gradient(1200px 300px at 0% 0%,rgba(124,108,255,.18),transparent 60%),radial-gradient(900px 260px at 100% 0%,rgba(79,163,255,.12),transparent 60%),var(--panel);border:1px solid var(--line);border-radius:18px;padding:24px 24px 20px}
.va-brand{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;letter-spacing:.08em;text-transform:uppercase}
.va-dot{width:8px;height:8px;border-radius:50%;background:linear-gradient(135deg,var(--accent),var(--accent2));box-shadow:0 0 12px var(--accent)}
.va-hero h1{margin:8px 0 10px;font-size:24px;line-height:1.25;word-break:break-all}
.va-chips,.va-pills{display:flex;flex-wrap:wrap;gap:6px}
.va-chip{font:12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#c9cede;background:var(--panel2);border:1px solid var(--line);border-radius:999px;padding:6px 10px}
.va-pills{margin-top:10px}.va-pill{font-size:12px;border-radius:999px;padding:4px 10px;background:#1b2030;border:1px solid var(--line);color:#c9cede}
.va-pill.p-ok{color:#86efac;border-color:rgba(34,197,94,.4);background:rgba(34,197,94,.08)}.va-pill.p-warn{color:#fcd34d;border-color:rgba(245,165,36,.45);background:rgba(245,165,36,.08)}.va-pill.p-info{color:#a5b4fc;border-color:rgba(124,108,255,.45);background:rgba(124,108,255,.1)}
.va-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:18px}
.va-stat{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:10px 14px}.va-stat b{display:block;font-size:22px;line-height:1.2}.va-stat span{color:var(--muted);font-size:12px}
.va-stat.s-open b{color:var(--open)}.va-stat.s-needs_review b{color:var(--review)}.va-stat.s-resolved b{color:var(--done)}
.va-toolbar{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin:18px 0 14px;padding:10px 0;background:linear-gradient(var(--bg) 70%,rgba(10,12,17,0))}
.va-filters{display:flex;flex-wrap:wrap;gap:6px}
.va-btn{appearance:none;border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:10px;padding:8px 12px;font:inherit;font-size:13px;cursor:pointer;transition:border-color .15s,background .15s,transform .05s}
.va-btn:hover{border-color:#3a4258}.va-btn:active{transform:translateY(1px)}.va-btn:focus-visible{outline:2px solid var(--accent2);outline-offset:2px}
.va-btn[aria-pressed="true"]{background:#1e2333;border-color:var(--accent);color:#fff}.va-btn small{color:var(--muted);margin-left:4px}
.va-btn-primary{background:linear-gradient(135deg,var(--accent),var(--accent2));border-color:transparent;color:#fff;font-weight:600;box-shadow:0 6px 20px rgba(124,108,255,.25)}
.va-btn-primary:hover{border-color:transparent;filter:brightness(1.08)}.va-btn-ghost{padding:6px 10px;font-size:12px}
.va-list{display:flex;flex-direction:column;gap:14px}
.va-card{display:grid;grid-template-columns:minmax(0,44%) minmax(0,1fr);background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
.va-card[data-status="open"]{box-shadow:inset 3px 0 0 var(--open)}.va-card[data-status="needs_review"]{box-shadow:inset 3px 0 0 var(--review)}.va-card[data-status="resolved"]{box-shadow:inset 3px 0 0 var(--done)}
.va-card[hidden]{display:none}
.va-media{background:#07080c;display:flex;align-items:center;justify-content:center;min-height:180px;border-right:1px solid var(--line)}
.va-media .va-fig{margin:0;width:100%}.va-media img{display:block;width:100%;height:auto}
.va-noframe{display:flex;flex-direction:column;align-items:center;gap:4px;color:var(--muted);padding:24px}.va-noframe span{font:600 20px ui-monospace,Menlo,monospace;color:#c9cede}
.va-body{padding:14px 16px;display:flex;flex-direction:column;gap:10px;min-width:0}
.va-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.va-num{font-weight:700;font-size:15px;margin-right:2px}
.va-tc,.va-frame,.va-id{font:12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:5px 7px;color:#d4d8e4}
.va-frame{color:#a5b4fc}
.va-status{font-size:11px;font-weight:600;border-radius:999px;padding:4px 9px;letter-spacing:.02em}
.s-open.va-status{color:#fecaca;background:rgba(240,82,82,.14);border:1px solid rgba(240,82,82,.45)}.s-needs_review.va-status{color:#fde68a;background:rgba(245,165,36,.12);border:1px solid rgba(245,165,36,.45)}.s-resolved.va-status{color:#bbf7d0;background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.45)}
.va-tag{font-size:11px;color:#c4b5fd;background:rgba(124,108,255,.12);border:1px solid rgba(124,108,255,.35);border-radius:6px;padding:3px 7px}
.va-badges{display:flex;flex-wrap:wrap;gap:6px}.va-badges:empty{display:none}
.va-badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;border-radius:7px;padding:3px 8px;border:1px solid var(--line);background:#141824;color:#d4d8e4}
.b-box{border-color:rgba(240,82,82,.4)}.b-move{border-color:rgba(34,197,94,.4);color:#bbf7d0}.b-arrow{border-color:rgba(240,82,82,.35)}.b-pen{border-color:rgba(249,115,22,.4)}.b-diff{border-color:rgba(79,163,255,.4)}.b-warn{border-color:rgba(245,165,36,.55);color:#fde68a}
.va-swatch{display:inline-block;width:12px;height:12px;border-radius:3px;border:1px solid rgba(255,255,255,.35)}
.va-text{margin:0;white-space:pre-wrap;word-break:break-word;font-size:14.5px}
.va-resolution{margin:0;color:#bbf7d0;background:rgba(34,197,94,.07);border:1px solid rgba(34,197,94,.25);border-radius:8px;padding:6px 10px;white-space:pre-wrap;word-break:break-word;font-size:13px}
.va-muted{color:var(--muted)}
.va-extras{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}
.va-extras .va-fig{margin:0;background:#07080c;border:1px solid var(--line);border-radius:8px;overflow:hidden}.va-extras .va-wide{grid-column:1/-1}
.va-extras img{display:block;width:100%;height:auto}.va-extras figcaption{font-size:11px;color:var(--muted);padding:4px 8px}
.va-zoom{cursor:zoom-in}
.va-card-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:auto}
.va-empty{display:none;text-align:center;color:var(--muted);padding:40px;border:1px dashed var(--line);border-radius:var(--radius)}.va-empty.show{display:block}
.va-lightbox{position:fixed;inset:0;z-index:50;background:rgba(3,4,8,.92);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;cursor:zoom-out}
.va-lightbox[hidden]{display:none}.va-lightbox img{max-width:96vw;max-height:86vh;border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,.6);image-rendering:auto}
.va-lightbox p{color:var(--muted);font-size:13px;margin:10px 0 0}
.va-lb-close{position:absolute;top:14px;right:18px;font-size:22px;line-height:1;background:none;border:0;color:#fff;cursor:pointer}
.va-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(20px);opacity:0;background:#1d2232;border:1px solid var(--line);color:#fff;border-radius:10px;padding:10px 16px;font-size:13px;transition:opacity .2s,transform .2s;pointer-events:none;z-index:60}
.va-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.va-foot{margin-top:28px;padding-top:16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;color:var(--muted);font-size:12px}
.va-foot a{color:#b9c2ff;text-decoration:none}.va-foot a:hover{text-decoration:underline}
@media (max-width:760px){.va-card{grid-template-columns:1fr}.va-media{border-right:0;border-bottom:1px solid var(--line)}.va-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.va-hero h1{font-size:20px}}
@media print{.va-toolbar,.va-card-foot .va-btn,.va-lightbox,.va-toast{display:none!important}.va-card[hidden]{display:grid!important}body{background:#fff;color:#111}.va-card,.va-hero{break-inside:avoid}}
`;

const REPORT_JS = `
(function(){'use strict';
var data={};try{data=JSON.parse(document.getElementById('va-report-data').textContent||'{}');}catch(e){}
var items=data.items||[];var filter='all';
var cards=[].slice.call(document.querySelectorAll('.va-card'));
var btns=[].slice.call(document.querySelectorAll('[data-filter]'));
var copyBtn=document.getElementById('va-copy-all');var empty=document.getElementById('va-empty');
var toast=document.getElementById('va-toast');var tTimer=0;
function showToast(msg){if(!toast)return;toast.textContent=msg;toast.classList.add('show');clearTimeout(tTimer);tTimer=setTimeout(function(){toast.classList.remove('show');},1800);}
function selected(){var s=items.filter(function(it){return filter==='all'?it.status!=='resolved':it.status===filter;});if(!s.length&&filter==='all')s=items.slice();return s;}
function buildPrompt(list){var body=list.map(function(it,i){return it.block.replace(/^\\{n\\}/,String(i+1));}).join('\\n');var h=String(data.header||'');var k=h.lastIndexOf('{count}');if(k>=0)h=h.slice(0,k)+list.length+h.slice(k+7);return [h,body,String(data.footer||'')].join('\\n\\n');}
function applyFilter(f){filter=f;var shown=0;btns.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-filter')===f?'true':'false');});
cards.forEach(function(c){var on=f==='all'||c.getAttribute('data-status')===f;c.hidden=!on;if(on)shown++;});
if(empty)empty.classList.toggle('show',shown===0);
if(copyBtn){var n=selected().length;copyBtn.disabled=n===0;copyBtn.querySelector('small').textContent=n?'('+n+')':'';}}
function fallbackCopy(text){var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.top='-1000px';ta.style.opacity='0';document.body.appendChild(ta);ta.select();var ok=false;try{ok=document.execCommand('copy');}catch(e){}ta.remove();return ok;}
function copyText(text,label){var done=function(){showToast(label);};var fail=function(){if(fallbackCopy(text))done();else{showToast('Copy blocked — prompt opened below');window.prompt('Copy this prompt:',text);}};
if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(text).then(done,fail);}else{fail();}}
btns.forEach(function(b){b.addEventListener('click',function(){applyFilter(b.getAttribute('data-filter'));});});
if(copyBtn)copyBtn.addEventListener('click',function(){var l=selected();if(!l.length)return;copyText(buildPrompt(l),'Copied agent prompt for '+l.length+' note(s)');});
document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('[data-copy-index]');if(!b)return;var it=items[Number(b.getAttribute('data-copy-index'))];if(it)copyText(buildPrompt([it]),'Copied prompt for #'+(Number(b.getAttribute('data-copy-index'))+1));});
var lb=document.getElementById('va-lightbox');var lbImg=lb&&lb.querySelector('img');var lbCap=lb&&lb.querySelector('p');
function closeLb(){if(!lb)return;lb.hidden=true;if(lbImg)lbImg.removeAttribute('src');}
document.addEventListener('click',function(e){var t=e.target;if(t&&t.classList&&t.classList.contains('va-zoom')&&lb){lbImg.src=t.src;lbImg.alt=t.alt;lbCap.textContent=t.alt;lb.hidden=false;return;}if(lb&&!lb.hidden&&(t===lb||t===lbImg||(t.classList&&t.classList.contains('va-lb-close'))))closeLb();});
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeLb();});
applyFilter('all');})();
`;

/**
 * @param {object} meta  video metadata ({ path, name, width, height, fps, duration, total_frames })
 * @param {object[]} annotations  store annotations
 * @param {object} [opts]
 * @param {object[]} [opts.extractedFrames]  [{ annotation_id, image_data_uri?, crop_data_uri?, filmstrip_data_uri?, diff_data_uri?, diff_metrics? }]
 * @param {object|null} [opts.diffSummary]  compare_videos result (verdict + summary)
 * @param {object|null} [opts.qcReport]  inspect_video_qc result (summary)
 * @param {string} [opts.videoName]  display name override
 * @param {string} [opts.generatedAt]  ISO timestamp override (deterministic tests)
 * @returns {string} self-contained HTML document
 */
function renderHtmlReport(
  meta,
  annotations,
  { extractedFrames = [], diffSummary = null, qcReport = null, videoName = '', generatedAt = '' } = {}
) {
  const m = normMeta(meta || {});
  if (videoName) m.name = String(videoName);
  const anns = Array.isArray(annotations) ? annotations.filter((a) => a && typeof a === 'object') : [];
  const frameById = new Map();
  for (const f of Array.isArray(extractedFrames) ? extractedFrames : []) {
    if (f && f.annotation_id != null) frameById.set(String(f.annotation_id), f);
  }
  const counts = { open: 0, needs_review: 0, resolved: 0 };
  for (const a of anns) counts[normStatus(a.status)]++;

  const cards = anns.map((a, i) => renderCard(a, i, m, frameById.get(String(a.id))));
  const payload = {
    header: promptHeader(m),
    footer: promptFooter(m),
    items: anns.map((a) => ({ status: normStatus(a.status), block: promptBlock(a, m, frameById.get(String(a.id))) })),
  };
  const when = generatedAt || new Date().toISOString();
  const res = m.width && m.height ? `${m.width}×${m.height}` : 'unknown size';
  const pills = qcPills(qcReport) + diffPills(diffSummary);
  const filterBtn = (key, label, count) =>
    `<button type="button" class="va-btn" data-filter="${key}" aria-pressed="${key === 'all'}">${label}<small>${count}</small></button>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="Video Annotator">
<title>Review — ${escapeHtml(m.name)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="va-wrap">
  <section class="va-hero">
    <div class="va-brand"><span class="va-dot"></span>Video Annotator · Review Report</div>
    <h1>${escapeHtml(m.name)}</h1>
    <div class="va-chips">
      <span class="va-chip">${escapeHtml(res)}</span>
      <span class="va-chip">${escapeHtml(fmtFps(m.fps))} fps</span>
      <span class="va-chip">${escapeHtml(fmtTc(m.duration))}</span>
      ${m.total_frames ? `<span class="va-chip">${m.total_frames} frames</span>` : ''}
      <span class="va-chip" title="Generated">${escapeHtml(when.replace('T', ' ').replace(/\.\d+Z$/, 'Z'))}</span>
    </div>
    ${pills ? `<div class="va-pills">${pills}</div>` : ''}
    <div class="va-stats">
      <div class="va-stat"><b>${anns.length}</b><span>Total notes</span></div>
      <div class="va-stat s-open"><b>${counts.open}</b><span>Open</span></div>
      <div class="va-stat s-needs_review"><b>${counts.needs_review}</b><span>Needs review</span></div>
      <div class="va-stat s-resolved"><b>${counts.resolved}</b><span>Resolved</span></div>
    </div>
  </section>
  <nav class="va-toolbar" aria-label="Filters">
    <div class="va-filters" role="group">
      ${filterBtn('all', 'All', anns.length)}
      ${filterBtn('open', 'Open', counts.open)}
      ${filterBtn('needs_review', 'Needs Review', counts.needs_review)}
      ${filterBtn('resolved', 'Resolved', counts.resolved)}
    </div>
    <button type="button" class="va-btn va-btn-primary" id="va-copy-all" title="Copy a Markdown fix prompt for Claude Code / Cursor / Codex">⧉ Copy Agent Prompt<small></small></button>
  </nav>
  <main class="va-list">${cards.join('')}
    <div class="va-empty${anns.length ? '' : ' show'}" id="va-empty">${anns.length ? 'No notes match this filter.' : 'No annotations yet.'}</div>
  </main>
  <footer class="va-foot">
    <span>Reviewed locally with <a href="${REPORT_REPO_URL}" target="_blank" rel="noopener noreferrer">Video Annotator</a> · frame-accurate video review for AI agents</span>
    <a href="${REPORT_SITE_URL}" target="_blank" rel="noopener noreferrer">Try it in your browser →</a>
  </footer>
</div>
<div class="va-lightbox" id="va-lightbox" hidden role="dialog" aria-modal="true" aria-label="Image preview"><button type="button" class="va-lb-close" aria-label="Close">✕</button><img alt=""><p></p></div>
<div class="va-toast" id="va-toast" role="status" aria-live="polite"></div>
<script type="application/json" id="va-report-data">${jsonForScript(payload)}</script>
<script>${REPORT_JS}</script>
</body>
</html>
`;
}

return { renderHtmlReport, escapeHtml, HTML_REPORT_LIMITS };
  })();

  /** Draw the same red box / green dashed Move-To / red arrow / pen markup the FFmpeg exporter burns in. */
  function drawReportOverlay(ctx, a, W, H) {
    const isB = (b) => b && typeof b === 'object' && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(b[k])));
    const lw = Math.max(2, Math.round(Math.min(W, H) * 0.005));
    const arrowTo = (x1, y1, x2, y2, color, dashed) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.setLineDash(dashed ? [lw * 3, lw * 2] : []);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(10, Math.min(Math.hypot(x2 - x1, y2 - y1) * 0.42, Math.min(W, H) * 0.05));
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(ang + (s * 28 * Math.PI) / 180), y2 - head * Math.sin(ang + (s * 28 * Math.PI) / 180));
        ctx.stroke();
      }
      ctx.restore();
    };
    if (isB(a.box)) {
      const [x, y, w, h] = [a.box.x * W, a.box.y * H, a.box.w * W, a.box.h * H];
      ctx.save();
      ctx.fillStyle = 'rgba(239,68,68,0.15)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(239,68,68,0.95)';
      ctx.lineWidth = lw;
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
    if (isB(a.target_box)) {
      const t = a.target_box;
      const [x, y, w, h] = [t.x * W, t.y * H, t.w * W, t.h * H];
      ctx.save();
      ctx.fillStyle = 'rgba(34,197,94,0.13)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(34,197,94,0.96)';
      ctx.lineWidth = lw;
      ctx.setLineDash([lw * 3, lw * 2]);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
      if (isB(a.box)) {
        arrowTo((a.box.x + a.box.w / 2) * W, (a.box.y + a.box.h / 2) * H, x + w / 2, y + h / 2, 'rgba(34,197,94,0.96)', true);
      }
    }
    const ar = a.arrow;
    if (ar && typeof ar === 'object' && ['x1', 'y1', 'x2', 'y2'].every((k) => Number.isFinite(Number(ar[k])))) {
      arrowTo(ar.x1 * W, ar.y1 * H, ar.x2 * W, ar.y2 * H, 'rgba(239,68,68,0.96)', false);
    }
    if (Array.isArray(a.strokes)) {
      for (const s of a.strokes) {
        if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
        ctx.save();
        ctx.strokeStyle = /^#[0-9a-fA-F]{6}$/.test(String(s.color || '')) ? s.color : '#f97316';
        ctx.lineWidth = Math.max(2, (Number(s.width) || 3) * (Math.min(W, H) / 720));
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        s.points.forEach((p, i) => (i ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H)));
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  /**
   * Capture annotated JPEG keyframes (+ 1:1 ROI crops) client-side for the HTML report.
   * Never throws: decode / CORS-taint / time-budget failures degrade to text-only cards.
   */
  async function captureReportFrames(entry, anns) {
    const out = [];
    if (!anns.length || !entry.mediaUrl || typeof document === 'undefined') return out;
    const { maxEmbeddedFrames, maxEmbeddedBytes } = VaReport.HTML_REPORT_LIMITS;
    const picked = anns
      .map((a, i) => ({ a, i }))
      .sort((x, y) => (x.a.status === 'resolved') - (y.a.status === 'resolved') || x.i - y.i)
      .slice(0, maxEmbeddedFrames)
      .sort((x, y) => x.i - y.i);
    let v = null;
    try {
      v = await loadOffscreenVideo(entry.mediaUrl);
    } catch {
      return out;
    }
    const deadline = Date.now() + 9000; // stay well inside the UI's 15 s export timeout
    let budget = maxEmbeddedBytes;
    try {
      const W0 = v.videoWidth || entry.meta.width || 1280;
      const H0 = v.videoHeight || entry.meta.height || 720;
      const scale = Math.min(1, 960 / W0);
      const W = Math.max(2, Math.round(W0 * scale));
      const H = Math.max(2, Math.round(H0 * scale));
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      for (const { a } of picked) {
        if (Date.now() > deadline || budget <= 0) break;
        await seekOffscreen(v, Number(a.time) || 0);
        ctx.drawImage(v, 0, 0, W, H);
        drawReportOverlay(ctx, a, W, H);
        let uri = '';
        try {
          uri = canvas.toDataURL('image/jpeg', 0.82);
        } catch {
          break; // tainted canvas (cross-origin media) — fall back to text-only cards
        }
        if (uri.length > budget) break;
        budget -= uri.length;
        const frame = { annotation_id: a.id, image_data_uri: uri };
        const b = a.box;
        if (b && Number(b.w) * Number(b.h) < 0.8 && W0 >= 64 && H0 >= 64) {
          try {
            const padX = Math.max(24, Math.round(b.w * W0 * 0.35));
            const padY = Math.max(24, Math.round(b.h * H0 * 0.35));
            const cx = Math.max(0, Math.round(b.x * W0) - padX);
            const cy = Math.max(0, Math.round(b.y * H0) - padY);
            const cw = Math.max(32, Math.min(W0 - cx, Math.round(b.w * W0) + padX * 2));
            const ch = Math.max(32, Math.min(H0 - cy, Math.round(b.h * H0) + padY * 2));
            const s2 = Math.min(1, 640 / cw);
            const crop = document.createElement('canvas');
            crop.width = Math.max(2, Math.round(cw * s2));
            crop.height = Math.max(2, Math.round(ch * s2));
            crop.getContext('2d').drawImage(v, cx, cy, cw, ch, 0, 0, crop.width, crop.height);
            const cu = crop.toDataURL('image/jpeg', 0.86);
            if (cu.length <= budget) {
              budget -= cu.length;
              frame.crop_data_uri = cu;
            }
          } catch {}
        }
        out.push(frame);
      }
    } finally {
      disposeOffscreen(v);
    }
    return out;
  }

  async function buildHtmlReportFile(entry) {
    const base = entry.meta.name.replace(/\.[^.]+$/, '');
    const anns = entry.annotations_doc.annotations || [];
    let frames = [];
    try {
      frames = await captureReportFrames(entry, anns);
    } catch {}
    const html = VaReport.renderHtmlReport(entry.meta, anns, {
      extractedFrames: frames,
      qcReport: qcCache.get(entry.session_id) || null,
      videoName: entry.meta.name,
    });
    return { filename: `${base}.review.html`, content: html, mime: 'text/html;charset=utf-8' };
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
      const built = await buildExportFile(entry, body.format);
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
    // Ensure the single-file HTML review report option exists even before docs/playground/index.html is re-synced
    const menu = document.querySelector('#exportMenu');
    if (menu && !menu.querySelector('button[data-export="html"]')) {
      const htmlBtn = document.createElement('button');
      htmlBtn.type = 'button';
      htmlBtn.setAttribute('role', 'menuitem');
      htmlBtn.dataset.export = 'html';
      htmlBtn.textContent = 'HTML 审片报告 (.html)';
      const mdBtn = menu.querySelector('button[data-export="markdown"]');
      if (mdBtn && mdBtn.nextSibling) menu.insertBefore(htmlBtn, mdBtn.nextSibling);
      else menu.appendChild(htmlBtn);
    }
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
