/**
 * Atomic, mtime-cached JSON storage for frame-accurate video annotations (<stem>.annotations.json).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { atomicWriteJson, expandTilde, safeRegularFileStat, withFileLock } from './fs_atomic.mjs';

export const SCHEMA_VERSION = '1.0';
export const ANNOTATION_STATUSES = Object.freeze(['open', 'needs_review', 'resolved']);
export const VALID_STATUSES = new Set(ANNOTATION_STATUSES);

export class CorruptAnnotationsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CorruptAnnotationsError';
    this.status = 422;
  }
}

export function annotationsPathFor(videoPath) {
  const expanded = resolve(expandTilde(videoPath));
  let real = expanded;
  try {
    real = realpathSync(expanded);
  } catch {}
  const ext = extname(real);
  const stem = basename(real, ext);
  return join(dirname(real), `${stem}.annotations.json`);
}

let lastMicroMs = 0;
let microSeq = 0;

/** Microsecond-monotonic ISO timestamp so rapid saves within the same ms always advance updated_at. */
export function utcNowMicro() {
  const now = Date.now();
  if (now === lastMicroMs) {
    microSeq = (microSeq + 1) % 1000;
  } else {
    lastMicroMs = now;
    microSeq = 0;
  }
  const iso = new Date(now).toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, -1)}${String(microSeq).padStart(3, '0')}Z`;
}

function parseFiniteFloat(value, fieldName) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    throw new Error(`Field '${fieldName}' must be a finite number.`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new Error(`Field '${fieldName}' must be finite.`);
  }
  return num;
}

function parseNonnegInt(value, fieldName) {
  let num;
  try {
    num = parseFiniteFloat(value, fieldName);
  } catch {
    throw new Error(`Field '${fieldName}' must be a non-negative integer.`);
  }
  const truncated = Math.trunc(num);
  if (truncated < 0) {
    throw new Error(`Field '${fieldName}' must be a non-negative integer.`);
  }
  return truncated;
}

function clamp01(value, fieldName) {
  const f = parseFiniteFloat(value, fieldName);
  return Math.round(Math.min(1.0, Math.max(0.0, f)) * 1e6) / 1e6;
}

export function normalizeBox(box) {
  if (box === null || box === undefined) return null;
  if (typeof box !== 'object' || Array.isArray(box)) {
    throw new Error("Field 'box' must be an object or null.");
  }
  const x = clamp01(box.x, 'box.x');
  const y = clamp01(box.y, 'box.y');
  let w = clamp01(box.w, 'box.w');
  let h = clamp01(box.h, 'box.h');
  if (w <= 0 || h <= 0) return null;
  w = Math.round(Math.min(w, 1.0 - x) * 1e6) / 1e6;
  h = Math.round(Math.min(h, 1.0 - y) * 1e6) / 1e6;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

export function normalizeArrow(arrow) {
  if (arrow === null || arrow === undefined) return null;
  if (typeof arrow !== 'object' || Array.isArray(arrow)) {
    throw new Error("Field 'arrow' must be an object or null.");
  }
  const x1 = clamp01(arrow.x1, 'arrow.x1');
  const y1 = clamp01(arrow.y1, 'arrow.y1');
  const x2 = clamp01(arrow.x2, 'arrow.x2');
  const y2 = clamp01(arrow.y2, 'arrow.y2');
  if (Math.hypot(x2 - x1, y2 - y1) < 0.002) return null;
  return { x1, y1, x2, y2 };
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function normalizeStrokes(strokes) {
  if (strokes === null || strokes === undefined) return null;
  if (!Array.isArray(strokes)) {
    throw new Error("Field 'strokes' must be an array or null.");
  }
  const out = [];
  for (const raw of strokes.slice(0, 24)) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.points)) continue;
    const pts = [];
    for (const pt of raw.points.slice(0, 160)) {
      if (!pt || typeof pt !== 'object') continue;
      const x = clamp01(pt.x, 'stroke.x');
      const y = clamp01(pt.y, 'stroke.y');
      if (pts.length > 0) {
        const prev = pts[pts.length - 1];
        if (Math.hypot(x - prev.x, y - prev.y) < 0.001) continue;
      }
      pts.push({ x, y });
    }
    if (pts.length < 2) continue;
    const color = typeof raw.color === 'string' && HEX_COLOR_RE.test(raw.color.trim())
      ? raw.color.trim().toLowerCase()
      : '#f97316';
    const wRaw = Number(raw.width);
    const width = Number.isFinite(wRaw) ? Math.max(1, Math.min(12, Math.round(wRaw))) : 3;
    out.push({ color, width, points: pts });
  }
  return out.length ? out : null;
}

export function normalizeColorSample(sample) {
  if (sample === null || sample === undefined) return null;
  if (typeof sample !== 'object' || Array.isArray(sample)) {
    throw new Error("Field 'color_sample' must be an object or null.");
  }
  const hex = String(sample.hex || '').trim().toUpperCase();
  if (!HEX_COLOR_RE.test(hex)) return null;
  const x = sample.x !== undefined && sample.x !== null ? clamp01(sample.x, 'color_sample.x') : null;
  const y = sample.y !== undefined && sample.y !== null ? clamp01(sample.y, 'color_sample.y') : null;
  return { hex, ...(x !== null ? { x } : {}), ...(y !== null ? { y } : {}) };
}

export function normalizeRefImage(ref) {
  if (ref === null || ref === undefined || ref === '') return null;
  if (typeof ref !== 'string') throw new Error("Field 'ref_image' must be a string or null.");
  const clean = ref.trim();
  if (!clean || clean.length > 1024 || /[\0\r\n]/.test(clean)) return null;
  return clean;
}

export function computeMoveDelta(box, targetBox, width, height) {
  if (!box || !targetBox || !(width > 0) || !(height > 0)) return null;
  const fromPx = {
    x: Math.round(box.x * width),
    y: Math.round(box.y * height),
    w: Math.max(1, Math.round(box.w * width)),
    h: Math.max(1, Math.round(box.h * height)),
  };
  const toPx = {
    x: Math.round(targetBox.x * width),
    y: Math.round(targetBox.y * height),
    w: Math.max(1, Math.round(targetBox.w * width)),
    h: Math.max(1, Math.round(targetBox.h * height)),
  };
  const fromCx = fromPx.x + fromPx.w / 2;
  const fromCy = fromPx.y + fromPx.h / 2;
  const toCx = toPx.x + toPx.w / 2;
  const toCy = toPx.y + toPx.h / 2;
  return {
    from_px: fromPx,
    to_px: toPx,
    dx_px: Math.round(toCx - fromCx),
    dy_px: Math.round(toCy - fromCy),
    scale_x: Math.round((toPx.w / fromPx.w) * 1000) / 1000,
    scale_y: Math.round((toPx.h / fromPx.h) * 1000) / 1000,
  };
}

export function normalizeAnnotation(item, fps = 30.0) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Each annotation must be a JSON object.');
  }
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30.0;
  const startRaw = item.time ?? 0.0;
  const startTime = Math.max(0.0, Math.round(parseFiniteFloat(startRaw, 'time') * 1e6) / 1e6);

  const frame =
    item.frame === null || item.frame === undefined
      ? Math.floor(startTime * safeFps + 1e-4)
      : parseNonnegInt(item.frame, 'frame');

  let endTime = null;
  let endFrame = null;
  if (item.end_time !== null && item.end_time !== undefined && item.end_time !== '') {
    const et = Math.round(parseFiniteFloat(item.end_time, 'end_time') * 1e6) / 1e6;
    if (et > startTime) {
      endTime = et;
      endFrame =
        item.end_frame !== null && item.end_frame !== undefined
          ? parseNonnegInt(item.end_frame, 'end_frame')
          : Math.floor(et * safeFps + 1e-4);
    }
  }

  const status = String(item.status || 'open').toLowerCase();
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid status '${status}'. Expected 'open', 'needs_review', or 'resolved'.`);
  }

  const now = utcNowMicro();
  let annId = String(item.id || '').trim();
  if (!annId) {
    annId = `ann-${Date.now()}-${randomBytes(3).toString('hex')}`;
  }

  const KNOWN_KEYS = new Set([
    'id', 'time', 'frame', 'end_time', 'end_frame', 'tag', 'text', 'box', 'target_box', 'arrow',
    'strokes', 'color_sample', 'ref_image', 'status', 'resolution_note', 'created_at', 'updated_at',
  ]);
  const preservedExtras = {};
  for (const [k, v] of Object.entries(item)) {
    if (KNOWN_KEYS.has(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v !== undefined) preservedExtras[k] = v;
  }

  return {
    ...preservedExtras,
    id: annId,
    time: startTime,
    frame,
    end_time: endTime,
    end_frame: endFrame,
    tag: String(item.tag || '').trim(),
    text: String(item.text || '').trim(),
    box: normalizeBox(item.box),
    target_box: normalizeBox(item.target_box),
    arrow: normalizeArrow(item.arrow),
    strokes: normalizeStrokes(item.strokes),
    color_sample: normalizeColorSample(item.color_sample),
    ref_image: normalizeRefImage(item.ref_image),
    status,
    resolution_note: String(item.resolution_note || '').trim(),
    created_at: String(item.created_at || now),
    updated_at: String(item.updated_at || now),
  };
}

function sortAnnotations(items) {
  return [...items].sort((a, b) => {
    const dt = a.time - b.time;
    if (dt !== 0) return dt;
    return String(a.created_at).localeCompare(String(b.created_at));
  });
}

// In-memory mtime+size cache so hot Sidecar reads never re-parse unchanged JSON
const DOC_MEM_CACHE = new Map();
const MAX_DOC_MEM_CACHE = 128;

function docCachePut(pathKey, entry) {
  if (DOC_MEM_CACHE.has(pathKey)) {
    DOC_MEM_CACHE.delete(pathKey);
  } else if (DOC_MEM_CACHE.size >= MAX_DOC_MEM_CACHE) {
    DOC_MEM_CACHE.delete(DOC_MEM_CACHE.keys().next().value);
  }
  DOC_MEM_CACHE.set(pathKey, entry);
}

/**
 * Lightweight zero-clone metadata peek for hot `/api/rev` polling:
 * returns `{ mtimeMs, size, parentVideo }` using `DOC_MEM_CACHE` when unchanged.
 */
export function peekAnnotationRevMetaSync(videoPath, fps = 30.0) {
  const annPath = annotationsPathFor(videoPath);
  const st = safeRegularFileStat(annPath);
  if (!st) {
    DOC_MEM_CACHE.delete(annPath);
    return { mtimeMs: 0, size: 0, parentVideo: null };
  }
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = DOC_MEM_CACHE.get(annPath);
  if (hit && hit.stamp === stamp) {
    return { mtimeMs: st.mtimeMs, size: st.size, parentVideo: hit.doc?.parent_video || null };
  }
  let parentVideo = null;
  try {
    const store = new AnnotationStore(videoPath, fps);
    store.loadDocumentSync();
    parentVideo = DOC_MEM_CACHE.get(annPath)?.doc?.parent_video || null;
  } catch {}
  return { mtimeMs: st.mtimeMs, size: st.size, parentVideo };
}

export class AnnotationStore {
  constructor(videoPath, fps = 30.0) {
    const expanded = resolve(expandTilde(videoPath));
    try {
      this.videoPath = realpathSync(expanded);
    } catch {
      this.videoPath = expanded;
    }
    this.fps = Number.isFinite(fps) && fps > 0 ? fps : 30.0;
    this.path = annotationsPathFor(this.videoPath);
    this.lockPath = join(dirname(this.path), `.${basename(this.path)}.lock`);
  }

  emptyDocument() {
    return {
      schema_version: SCHEMA_VERSION,
      video: {
        name: basename(this.videoPath),
        path: this.videoPath,
        fps: this.fps,
      },
      parent_video: null,
      last_snapshot: null,
      updated_at: utcNowMicro(),
      last_submit: null,
      annotations: [],
    };
  }

  #commit(doc) {
    atomicWriteJson(this.path, doc);
    const st = safeRegularFileStat(this.path);
    if (st) {
      docCachePut(this.path, { stamp: `${st.size}:${st.mtimeMs}`, doc });
    }
  }

  loadDocumentSync({ bypassCache = false } = {}) {
    const st = safeRegularFileStat(this.path);
    if (!st) {
      if (!existsSync(this.path)) {
        DOC_MEM_CACHE.delete(this.path);
        return this.emptyDocument();
      }
      throw new CorruptAnnotationsError(`Refusing non-regular annotation file at ${this.path}`);
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!bypassCache) {
      const hit = DOC_MEM_CACHE.get(this.path);
      if (hit && hit.stamp === stamp) {
        return structuredClone(hit.doc);
      }
    }

    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf-8'));
    } catch (err) {
      throw new CorruptAnnotationsError(
        `Corrupt annotation sidecar JSON at ${this.path} (left untouched): ${err.message}`
      );
    }

    let doc;
    if (Array.isArray(raw)) {
      const items = sortAnnotations(raw.map((x) => normalizeAnnotation(x, this.fps)));
      doc = { ...this.emptyDocument(), annotations: items };
    } else if (raw && typeof raw === 'object') {
      if (!Array.isArray(raw.annotations)) {
        throw new CorruptAnnotationsError(`Corrupt annotation sidecar at ${this.path}: 'annotations' must be a list.`);
      }
      const items = sortAnnotations(raw.annotations.map((x) => normalizeAnnotation(x, this.fps)));
      const parentVid =
        typeof raw.parent_video === 'string' && raw.parent_video.trim() ? raw.parent_video.trim() : null;
      doc = {
        ...this.emptyDocument(),
        parent_video: parentVid,
        last_snapshot: raw.last_snapshot && typeof raw.last_snapshot === 'object' ? raw.last_snapshot : null,
        updated_at: String(raw.updated_at || utcNowMicro()),
        last_submit: raw.last_submit ?? null,
        annotations: items,
      };
    } else {
      throw new CorruptAnnotationsError(`Corrupt annotation sidecar at ${this.path}: root must be object or array.`);
    }

    docCachePut(this.path, { stamp, doc });
    return structuredClone(doc);
  }

  listSync(status = null) {
    const items = this.loadDocumentSync().annotations;
    if (status && VALID_STATUSES.has(status)) {
      return items.filter((a) => a.status === status);
    }
    return items;
  }

  async replaceAll(annotations, { parentVideo = undefined, baseStates = null } = {}) {
    if (!Array.isArray(annotations)) {
      throw new Error('Annotations payload must be a list.');
    }
    const normalized = sortAnnotations(annotations.map((x) => normalizeAnnotation(x, this.fps)));
    return await withFileLock(this.lockPath, async () => {
      const existing = existsSync(this.path) ? this.loadDocumentSync({ bypassCache: true }) : null;
      if (
        existing?.annotations?.length &&
        baseStates &&
        typeof baseStates === 'object' &&
        !Array.isArray(baseStates)
      ) {
        const existingById = new Map(existing.annotations.map((a) => [a.id, a]));
        for (const item of normalized) {
          const diskItem = existingById.get(item.id);
          const base = baseStates[item.id];
          if (!diskItem || !base || typeof base !== 'object') continue;
          let preserved = false;
          if (typeof base.status === 'string' && item.status === base.status && diskItem.status !== base.status) {
            item.status = diskItem.status;
            preserved = true;
          }
          const baseNote = typeof base.resolution_note === 'string' ? base.resolution_note : '';
          if ((item.resolution_note || '') === baseNote && (diskItem.resolution_note || '') !== baseNote) {
            item.resolution_note = diskItem.resolution_note;
            preserved = true;
          }
          if (preserved && diskItem.updated_at > item.updated_at) {
            item.updated_at = diskItem.updated_at;
          }
        }
      }
      const nextParent =
        parentVideo !== undefined
          ? parentVideo
            ? String(parentVideo).trim()
            : null
          : existing
            ? existing.parent_video ?? null
            : null;
      const doc = {
        ...this.emptyDocument(),
        parent_video: nextParent,
        last_snapshot: existing ? existing.last_snapshot ?? null : null,
        last_submit: existing ? existing.last_submit : null,
        annotations: normalized,
      };
      this.#commit(doc);
      return structuredClone(doc);
    });
  }

  async setParentVideo(parentVideoPath) {
    let cleanParent =
      typeof parentVideoPath === 'string' && parentVideoPath.trim()
        ? resolve(expandTilde(parentVideoPath.trim()))
        : null;
    if (cleanParent) {
      try {
        cleanParent = realpathSync(cleanParent);
      } catch {}
    }
    const normalizedParent = cleanParent && cleanParent !== this.videoPath ? cleanParent : null;
    return await withFileLock(this.lockPath, async () => {
      const doc = existsSync(this.path) ? this.loadDocumentSync({ bypassCache: true }) : this.emptyDocument();
      doc.parent_video = normalizedParent;
      doc.updated_at = utcNowMicro();
      this.#commit(doc);
      return structuredClone(doc);
    });
  }

  async recordSnapshot(snapshotInfo) {
    return await withFileLock(this.lockPath, async () => {
      const doc = existsSync(this.path) ? this.loadDocumentSync({ bypassCache: true }) : this.emptyDocument();
      doc.last_snapshot = snapshotInfo && typeof snapshotInfo === 'object' ? snapshotInfo : null;
      this.#commit(doc);
      return structuredClone(doc);
    });
  }

  async markSubmitted(note = '') {
    return await withFileLock(this.lockPath, async () => {
      const doc = this.loadDocumentSync({ bypassCache: true });
      const openItems = doc.annotations.filter((a) => a.status === 'open');
      const submitInfo = {
        submit_id: `sub-${Date.now()}-${randomBytes(3).toString('hex')}`,
        submitted_at: utcNowMicro(),
        open_count: openItems.length,
        annotation_ids: openItems.map((a) => a.id),
        note: String(note || '').trim(),
      };
      doc.last_submit = submitInfo;
      doc.updated_at = submitInfo.submitted_at;
      this.#commit(doc);
      return { submitInfo, document: structuredClone(doc) };
    });
  }

  async updateStatusBatch(updates) {
    if (!Array.isArray(updates) || updates.length === 0) {
      throw new Error('updates must be a non-empty array');
    }
    return await withFileLock(this.lockPath, async () => {
      const doc = this.loadDocumentSync({ bypassCache: true });
      const byId = new Map(doc.annotations.map((a) => [a.id, a]));
      const now = utcNowMicro();
      const results = [];
      for (const u of updates) {
        const cleanStatus = String(u?.status || '').toLowerCase();
        if (!VALID_STATUSES.has(cleanStatus)) {
          throw new Error(`Invalid status '${u?.status}'. Expected 'open', 'needs_review', or 'resolved'.`);
        }
        const target = byId.get(String(u?.annotation_id || ''));
        if (!target) {
          const err = new Error(`Annotation not found: ${u?.annotation_id}`);
          err.code = 'ENOENT';
          throw err;
        }
        target.status = cleanStatus;
        if (u.resolution_note !== null && u.resolution_note !== undefined) {
          target.resolution_note = String(u.resolution_note).trim();
        }
        target.updated_at = now;
        results.push(structuredClone(target));
      }
      doc.updated_at = now;
      this.#commit(doc);
      return results;
    });
  }

  async updateStatus(annotationId, status, resolutionNote = '') {
    const [res] = await this.updateStatusBatch([{ annotation_id: annotationId, status, resolution_note: resolutionNote }]);
    return res;
  }
}
