/**
 * Zero-dependency, single-file, offline-shareable HTML review report.
 *
 * `renderHtmlReport(meta, annotations, opts)` returns one self-contained `.html` string
 * (inline light-mode CSS with prefers-color-scheme dark fallback + inline vanilla JS,
 * no network requests, strict CSP) with:
 *   - clean header bar: video title, single monospace metadata line, primary Copy prompt button
 *   - horizontal hairline status summary + inline status filters
 *   - one 2-column row per annotation: full-width keyframe on left, airy note + markup
 *     specs + resolution left-border callout + stacked 1:1 crop / filmstrip / diff strip on right
 *   - 1-click "Copy prompt" (clean Markdown referencing exact timestamps / frames / boxes)
 *
 * Pure function: no fs / child_process / network. Every untrusted string is HTML-escaped,
 * image sources must be strict `data:image/*;base64,` URIs, colors must be strict #RRGGBB,
 * and the embedded JSON payload is `<`/`>`/`&`/U+2028/U+2029-escaped against `</script>` breakout.
 */

export const REPORT_REPO_URL = 'https://github.com/oldsixxiaolv/video-annotator';
export const REPORT_SITE_URL = 'https://github.lvyihang.top/video-annotator/';

/** Embedding budget shared with lib/exporter.mjs so shared reports stay lightweight. */
export const HTML_REPORT_LIMITS = Object.freeze({
  maxEmbeddedFrames: 12,
  maxEmbeddedBytes: 6 * 1024 * 1024,
});

const STATUS_LABELS = Object.freeze({ open: 'Open', needs_review: 'Needs Review', resolved: 'Resolved' });
const DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

export function escapeHtml(value, { apos = '&#39;' } = {}) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, apos);
}

/** Returns the URI only when it is a strict base64 raster `data:` URI, else ''. */
export function safeImageDataUri(value) {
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
    out.push(badge('b-box', `Box${p ? ` ${p.w}×${p.h}px` : ''}`, ` title="x=${f2(a.box.x)} y=${f2(a.box.y)} w=${f2(a.box.w)} h=${f2(a.box.h)}"`));
  }
  if (isBox(a.target_box)) {
    const d = moveDelta(a.box, a.target_box, meta.width, meta.height);
    out.push(badge('b-move', d ? `Move ${signed(d.dx_px)}, ${signed(d.dy_px)}px` : 'Target box'));
  }
  if (isArrow(a.arrow)) out.push(badge('b-arrow', 'Arrow'));
  if (Array.isArray(a.strokes) && a.strokes.length) {
    out.push(badge('b-pen', `Pen ×${a.strokes.length}`));
  }
  const hex = safeHex(a.color_sample?.hex);
  if (hex) {
    out.push(badge('b-color', `<i class="va-swatch" style="background:${hex}"></i>${hex}`));
  }
  if (a.ref_image) out.push(badge('b-ref', `Ref ${escapeHtml(String(a.ref_image).split(/[\\/]/).pop())}`));
  const dm = frame?.diff_metrics;
  if (dm && Number.isFinite(Number(dm.box_change_pct))) {
    out.push(
      badge(
        dm.unintended_outside_change ? 'b-warn' : 'b-diff',
        `Δ in-box ${num(dm.box_change_pct)}% · out ${num(dm.outside_change_pct)}%${dm.unintended_outside_change ? ' (outside ROI)' : ''}`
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
      <div class="va-card-meta">
        <span class="va-num">#${n}</span>
        <span class="va-tc">${escapeHtml(tc)}</span>
        <span class="va-sep" aria-hidden="true">·</span>
        <span class="va-frame">${escapeHtml(fr)}</span>
        ${tag}
      </div>
      <span class="va-status s-${status}"><i class="va-sdot" aria-hidden="true"></i>${STATUS_LABELS[status]}</span>
    </header>
    <div class="va-badges">${markupBadges(a, meta, frame)}</div>
    <p class="va-text">${text ? escapeHtml(text) : '<em class="va-muted">(no note)</em>'}</p>
    ${note ? `<div class="va-resolution"><span class="va-res-label">Resolution</span><p>${escapeHtml(note)}</p></div>` : ''}
    ${extras ? `<div class="va-extras">${extras}</div>` : ''}
    <footer class="va-card-foot">
      <button type="button" class="va-btn va-btn-ghost" data-copy-index="${i}">Copy prompt</button>
      ${a.id ? `<code class="va-id" title="annotation_id">${escapeHtml(oneLine(a.id))}</code>` : ''}
    </footer>
  </div>
</article>`;
}

function qcMetaSegments(qc) {
  const s = qc && typeof qc === 'object' ? qc.summary || qc : null;
  if (!s || typeof s !== 'object') return [];
  const segs = [];
  const st = s.status === 'warn' ? 'warn' : s.status === 'ok' ? 'ok' : '';
  if (st) {
    segs.push(
      st === 'ok'
        ? '<span class="va-meta-ok">QC OK</span>'
        : `<span class="va-meta-warn">QC ${Math.trunc(num(s.alert_count))} alert(s)</span>`
    );
  }
  const add = (v, label) => {
    if (Number.isFinite(Number(v)) && Number(v) > 0) segs.push(`${Math.trunc(Number(v))} ${label}`);
  };
  add(s.black_frames, 'black');
  add(s.freeze_frames, 'freeze');
  add(s.silence_gaps, 'silence');
  add(s.scene_cuts, 'cuts');
  if (s.loudness_lufs != null && Number.isFinite(Number(s.loudness_lufs))) {
    segs.push(`${Number(s.loudness_lufs).toFixed(1)} LUFS`);
  }
  return segs;
}

function diffMetaSegments(diff) {
  if (!diff || typeof diff !== 'object') return [];
  const segs = [];
  if (diff.verdict) {
    const v = oneLine(diff.verdict);
    const label = escapeHtml(v.replace(/_/g, ' '));
    segs.push(v === 'identical' ? `<span class="va-meta-ok">A/B ${label}</span>` : `A/B ${label}`);
  }
  const s = diff.summary || {};
  if (Number.isFinite(Number(s.changed_segments_count))) {
    segs.push(`${Math.trunc(Number(s.changed_segments_count))} changed seg`);
  }
  if (Number.isFinite(Number(s.max_changed_pct))) {
    segs.push(`max Δ ${Number(s.max_changed_pct)}%`);
  }
  if (s.unintended_outside_change) segs.push('<span class="va-meta-warn">change outside ROI</span>');
  return segs;
}

const REPORT_CSS = `
:root{
  --bg:#fafafa;--card:#ffffff;--surface:#f4f4f5;--media-bg:#f4f4f5;--line:#e4e4e7;--line-strong:#d4d4d8;
  --ink:#09090b;--muted:#52525b;--subtle:#71717a;
  --btn-bg:#18181b;--btn-ink:#ffffff;--btn-hover:#27272a;--btn-badge:rgba(255,255,255,.2);
  --open:#dc2626;--review:#d97706;--done:#16a34a;--done-bg:#f0fdf4;--done-line:#86efac;--warn-bg:#fffbeb;
  --zinc:#a1a1aa;--frame-ring:#e4e4e7;--roi-outline:#dc2626;
  --font-sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Noto Sans CJK SC",sans-serif;
  --font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
  color-scheme:light;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#0c0c0e;--card:#141417;--surface:#1c1c21;--media-bg:#09090b;--line:#27272a;--line-strong:#3f3f46;
    --ink:#f4f4f5;--muted:#a1a1aa;--subtle:#71717a;
    --btn-bg:#ffffff;--btn-ink:#09090b;--btn-hover:#e4e4e7;--btn-badge:rgba(9,9,11,.12);
    --open:#ef4444;--review:#f59e0b;--done:#22c55e;--done-bg:rgba(34,197,94,.08);--done-line:rgba(34,197,94,.5);--warn-bg:rgba(245,158,11,.08);
    --zinc:#52525b;--frame-ring:#27272a;--roi-outline:#ef4444;
    color-scheme:dark;
  }
}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 var(--font-sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.va-wrap{max-width:1120px;margin:0 auto;padding:36px 24px 56px}
.va-header{padding-bottom:20px;border-bottom:1px solid var(--line)}
.va-topbar{display:flex;align-items:center;justify-content:space-between;gap:16px}
.va-title-group{min-width:0}
.va-eyebrow{font-size:11px;font-weight:500;letter-spacing:.04em;text-transform:uppercase;color:var(--subtle);margin-bottom:4px}
.va-header h1{margin:0;font-size:22px;font-weight:650;line-height:1.25;letter-spacing:-.02em;color:var(--ink);word-break:break-word}
.va-meta{margin:8px 0 0;font:12px/1.6 var(--font-mono);color:var(--muted);display:flex;flex-wrap:wrap;align-items:center;gap:0}
.va-meta-sep{color:var(--line-strong);margin:0 8px;user-select:none}
.va-meta-ok{color:var(--done);font-weight:500}
.va-meta-warn{color:var(--review);font-weight:500}
.va-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 20px;padding:12px 0;border-bottom:1px solid var(--line);margin-bottom:20px}
.va-summary{display:flex;flex-wrap:wrap;align-items:center;gap:14px;font-size:13px;color:var(--muted)}
.va-summary-item{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.va-summary-item b{font-weight:600;color:var(--ink);font-variant-numeric:tabular-nums}
.va-dot{width:6px;height:6px;border-radius:50%;flex:none}
.va-dot-total{background:var(--zinc)}
.va-dot-open{background:var(--open)}
.va-dot-review{background:var(--review)}
.va-dot-done{background:var(--done)}
.va-filters{display:flex;flex-wrap:wrap;align-items:center;gap:2px}
.va-btn{appearance:none;border:1px solid transparent;background:transparent;color:var(--muted);border-radius:6px;padding:5px 10px;font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;transition:color .12s,background .12s,border-color .12s}
.va-btn:hover{color:var(--ink);background:var(--surface)}
.va-btn:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.va-btn[aria-pressed="true"]{color:var(--ink);background:var(--card);border-color:var(--line);font-weight:600}
.va-btn small{color:var(--subtle);margin-left:4px;font-weight:400;font-variant-numeric:tabular-nums}
.va-btn-primary{background:var(--btn-bg);border-color:var(--btn-bg);color:var(--btn-ink);padding:8px 14px;font-size:13px;font-weight:550;border-radius:7px;display:inline-flex;align-items:center;gap:8px;white-space:nowrap;flex:none}
.va-btn-primary:hover{background:var(--btn-hover);border-color:var(--btn-hover);color:var(--btn-ink)}
.va-btn-primary:disabled{opacity:.45;cursor:not-allowed}
.va-btn-primary small{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:18px;padding:0 6px;margin:0;border-radius:4px;background:var(--btn-badge);color:var(--btn-ink);font-size:11.5px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums}
.va-btn-primary small:empty{display:none}
.va-btn-ghost{padding:4px 9px;font-size:12px;border-color:var(--line);background:var(--card);color:var(--muted)}
.va-btn-ghost:hover{color:var(--ink);border-color:var(--line-strong);background:var(--surface)}
.va-list{display:flex;flex-direction:column;gap:16px}
.va-card{display:grid;grid-template-columns:minmax(0,52%) minmax(0,1fr);background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.va-card[hidden]{display:none}
.va-media{background:var(--media-bg);padding:16px;display:flex;align-items:center;justify-content:center;border-right:1px solid var(--line)}
.va-media .va-fig{margin:0;width:100%}
.va-media img{display:block;width:100%;height:auto;border-radius:4px;outline:1px solid var(--roi-outline);outline-offset:-1px}
.va-noframe{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-height:180px;color:var(--subtle);padding:24px}
.va-noframe span{font:600 18px var(--font-mono);color:var(--muted)}
.va-body{padding:20px 22px;display:flex;flex-direction:column;gap:12px;min-width:0}
.va-card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.va-card-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.va-num{font-weight:650;font-size:14px;color:var(--ink);font-variant-numeric:tabular-nums}
.va-tc,.va-frame{font:12px/1 var(--font-mono);color:var(--muted);font-variant-numeric:tabular-nums}
.va-sep{color:var(--line-strong);font-size:12px}
.va-tag{font:11.5px/1 var(--font-mono);color:var(--muted);background:var(--surface);border:1px solid var(--line);border-radius:4px;padding:3px 6px}
.va-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--muted);white-space:nowrap}
.va-sdot{width:6px;height:6px;border-radius:50%;flex:none}
.s-open .va-sdot{background:var(--open)}
.s-open.va-status{color:var(--open)}
.s-needs_review .va-sdot{background:var(--review)}
.s-needs_review.va-status{color:var(--review)}
.s-resolved .va-sdot{background:var(--done)}
.s-resolved.va-status{color:var(--done)}
.va-badges{display:flex;flex-wrap:wrap;gap:6px}
.va-badges:empty{display:none}
.va-badge{display:inline-flex;align-items:center;gap:5px;font:11.5px/1.2 var(--font-mono);color:var(--muted);background:var(--surface);border:1px solid var(--line);border-radius:4px;padding:3px 7px}
.b-warn{color:var(--review);border-color:var(--review);background:var(--warn-bg)}
.va-swatch{display:inline-block;width:10px;height:10px;border-radius:2px;border:1px solid rgba(0,0,0,.18);flex:none}
.va-text{margin:0;white-space:pre-wrap;word-break:break-word;font-size:14.5px;line-height:1.6;color:var(--ink)}
.va-resolution{margin:0;padding:8px 12px;border-left:2px solid var(--done-line);background:var(--done-bg);border-radius:0 4px 4px 0}
.va-res-label{display:block;font-size:11px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--done);margin-bottom:2px}
.va-resolution p{margin:0;white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.5;color:var(--ink)}
.va-muted{color:var(--subtle)}
.va-extras{display:flex;flex-direction:column;gap:8px;margin-top:2px}
.va-extras .va-fig{margin:0;background:var(--surface);border:1px solid var(--line);border-radius:6px;overflow:hidden}
.va-extras img{display:block;width:100%;height:auto}
.va-extras figcaption{font:11px/1.3 var(--font-mono);color:var(--subtle);padding:5px 8px;border-top:1px solid var(--line);background:var(--card)}
.va-zoom{cursor:zoom-in}
.va-card-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:10px;border-top:1px solid var(--line)}
.va-id{font:11px/1 var(--font-mono);color:var(--subtle)}
.va-empty{display:none;text-align:center;color:var(--subtle);padding:48px 24px;border:1px dashed var(--line);border-radius:10px}
.va-empty.show{display:block}
.va-lightbox{position:fixed;inset:0;z-index:50;background:rgba(9,9,11,.9);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;cursor:zoom-out}
.va-lightbox[hidden]{display:none}
.va-lightbox img{max-width:96vw;max-height:86vh;border-radius:4px;image-rendering:auto}
.va-lightbox p{color:#a1a1aa;font:12px/1.4 var(--font-mono);margin:12px 0 0}
.va-lb-close{position:absolute;top:14px;right:18px;font-size:20px;line-height:1;background:none;border:0;color:#f4f4f5;cursor:pointer;padding:6px}
.va-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(16px);opacity:0;background:var(--btn-bg);color:var(--btn-ink);border-radius:7px;padding:9px 14px;font-size:13px;font-weight:500;transition:opacity .18s,transform .18s;pointer-events:none;z-index:60}
.va-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.va-foot{margin-top:32px;padding-top:16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;color:var(--subtle);font-size:12px}
.va-foot a{color:var(--muted);text-decoration:none;border-bottom:1px solid var(--line-strong)}
.va-foot a:hover{color:var(--ink)}
@media (max-width:780px){
  .va-wrap{padding:24px 16px 40px}
  .va-topbar{flex-direction:column;align-items:flex-start}
  .va-card{grid-template-columns:1fr}
  .va-media{border-right:0;border-bottom:1px solid var(--line);padding:12px}
  .va-body{padding:16px}
  .va-header h1{font-size:19px}
}
@media print{
  .va-btn-primary,.va-filters,.va-card-foot .va-btn,.va-lightbox,.va-toast{display:none!important}
  .va-card[hidden]{display:grid!important}
  body{background:#fff;color:#09090b}
  .va-card,.va-header{break-inside:avoid}
}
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
export function renderHtmlReport(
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
  const metaParts = [
    escapeHtml(res),
    `${escapeHtml(fmtFps(m.fps))} fps`,
    escapeHtml(fmtTc(m.duration)),
    ...(m.total_frames ? [`${m.total_frames} frames`] : []),
    ...qcMetaSegments(qcReport),
    ...diffMetaSegments(diffSummary),
  ];
  const metaLine = metaParts.join('<span class="va-meta-sep" aria-hidden="true">·</span>');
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
  <header class="va-header">
    <div class="va-topbar">
      <div class="va-title-group">
        <div class="va-eyebrow">Video Annotator Review</div>
        <h1>${escapeHtml(m.name)}</h1>
      </div>
      <button type="button" class="va-btn va-btn-primary" id="va-copy-all" title="Copy a Markdown fix prompt for Claude Code / Cursor / Codex">Copy prompt<small></small></button>
    </div>
    <p class="va-meta">${metaLine}</p>
  </header>
  <nav class="va-toolbar" aria-label="Status summary and filters">
    <div class="va-summary">
      <span class="va-summary-item"><i class="va-dot va-dot-total" aria-hidden="true"></i><b>${anns.length}</b> total</span>
      <span class="va-summary-item"><i class="va-dot va-dot-open" aria-hidden="true"></i><b>${counts.open}</b> open</span>
      <span class="va-summary-item"><i class="va-dot va-dot-review" aria-hidden="true"></i><b>${counts.needs_review}</b> needs review</span>
      <span class="va-summary-item"><i class="va-dot va-dot-done" aria-hidden="true"></i><b>${counts.resolved}</b> resolved</span>
    </div>
    <div class="va-filters" role="group" aria-label="Filter annotations">
      ${filterBtn('all', 'All', anns.length)}
      ${filterBtn('open', 'Open', counts.open)}
      ${filterBtn('needs_review', 'Needs Review', counts.needs_review)}
      ${filterBtn('resolved', 'Resolved', counts.resolved)}
    </div>
  </nav>
  <main class="va-list">${cards.join('')}
    <div class="va-empty${anns.length ? '' : ' show'}" id="va-empty">${anns.length ? 'No notes match this filter.' : 'No annotations yet.'}</div>
  </main>
  <footer class="va-foot">
    <span>Generated ${escapeHtml(when.replace('T', ' ').replace(/\.\d+Z$/, 'Z'))} with <a href="${REPORT_REPO_URL}" target="_blank" rel="noopener noreferrer">Video Annotator</a></span>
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
