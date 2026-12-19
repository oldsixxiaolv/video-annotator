/**
 * Zero-dependency, single-file, offline-shareable HTML review report.
 *
 * `renderHtmlReport(meta, annotations, opts)` returns one self-contained `.html` string
 * (inline dark-theme CSS + inline vanilla JS, no network requests, strict CSP) with:
 *   - video metadata header + open / needs_review / resolved counters (+ optional QC / diff pills)
 *   - status filter buttons
 *   - one card per annotation: #N, timecode + frame badge, status pill, markup badges
 *     (Box / Move-To dx,dy / Arrow / Pen / #HEX swatch), note, embedded base64 keyframe,
 *     optional 1:1 ROI crop, motion filmstrip and BEFORE|AFTER|DIFF strip (click → lightbox)
 *   - 1-click "Copy Agent Prompt" (clean Markdown referencing exact timestamps / frames / boxes)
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
.va-btn-primary small{color:rgba(255,255,255,.95);background:rgba(0,0,0,.22);border-radius:999px;padding:1px 6px;font-weight:600;margin-left:6px}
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
