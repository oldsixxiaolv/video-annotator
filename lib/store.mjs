/**
 * Atomic, mtime-cached JSON storage for frame-accurate video annotations (<stem>.annotations.json).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { atomicWriteJson, expandTilde, safeRegularFileStat, withFileLock } from './fs_atomic.mjs';

export const SCHEMA_VERSION = '1.0';
export const VALID_STATUSES = new Set(['open', 'resolved']);

export class CorruptAnnotationsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CorruptAnnotationsError';
    this.status = 422;
  }
}

/**
 * The sidecar on disk records a different video that still exists (e.g. clip.mp4 and
 * clip.mov in one folder both map to clip.annotations.json). Extends
 * CorruptAnnotationsError so every existing caller keeps handling it, but carries
 * status 409 and refuses to adopt or overwrite the foreign document.
 */
export class ForeignAnnotationsError extends CorruptAnnotationsError {
  constructor(message) {
    super(message);
    this.name = 'ForeignAnnotationsError';
    this.status = 409;
  }
}

/**
 * A field of a request payload (or of a record read from disk) failed schema validation.
 * Carries no `status`, so a bad POST body stays a 400; loadDocumentSync rewraps it as
 * CorruptAnnotationsError because a sidecar that cannot be read is a storage problem.
 */
export class AnnotationValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AnnotationValidationError';
  }
}

/**
 * Real path a sidecar records as its owner ('' when it records none) and whether that path
 * is still a regular file. A gone owner is reported rather than hidden: a sidecar left
 * behind by a move must stay readable, but one whose owner vanished must not be adopted
 * by a same-stem sibling (clip.mp4 deleted, clip.mov opened) that would then restamp
 * `video.path` and lock the original out for good.
 */
function recordedOwner(raw) {
  const owner =
    raw && typeof raw === 'object' && !Array.isArray(raw) && raw.video && typeof raw.video.path === 'string'
      ? raw.video.path.trim()
      : '';
  if (!owner) return { path: '', exists: false };
  const expanded = resolve(expandTilde(owner));
  if (!safeRegularFileStat(expanded)) return { path: expanded, exists: false };
  try {
    return { path: realpathSync(expanded), exists: true };
  } catch {
    return { path: expanded, exists: true };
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
    throw new AnnotationValidationError(`Field '${fieldName}' must be a finite number.`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new AnnotationValidationError(`Field '${fieldName}' must be finite.`);
  }
  return num;
}

function parseNonnegInt(value, fieldName) {
  let num;
  try {
    num = parseFiniteFloat(value, fieldName);
  } catch {
    throw new AnnotationValidationError(`Field '${fieldName}' must be a non-negative integer.`);
  }
  const truncated = Math.trunc(num);
  if (truncated < 0) {
    throw new AnnotationValidationError(`Field '${fieldName}' must be a non-negative integer.`);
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
    throw new AnnotationValidationError("Field 'box' must be an object or null.");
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
    throw new AnnotationValidationError("Field 'arrow' must be an object or null.");
  }
  const x1 = clamp01(arrow.x1, 'arrow.x1');
  const y1 = clamp01(arrow.y1, 'arrow.y1');
  const x2 = clamp01(arrow.x2, 'arrow.x2');
  const y2 = clamp01(arrow.y2, 'arrow.y2');
  if (Math.hypot(x2 - x1, y2 - y1) < 0.002) return null;
  return { x1, y1, x2, y2 };
}

export function normalizeAnnotation(item, fps = 30.0, startOffset = 0.0) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new AnnotationValidationError('Each annotation must be a JSON object.');
  }
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30.0;
  // Seconds between the timeline zero (the container's format.start_time, which every `time` is
  // relative to) and the video track's first frame: frame N sits at startOffset + N / fps. It is 0
  // on an ordinary file and positive when the audio leads the picture (an MPEG-TS remux, an audio
  // pre-roll), where numbering from `time` alone would name a frame the playhead was never on.
  const offset = Number.isFinite(startOffset) && startOffset > 0 ? startOffset : 0.0;
  const frameAt = (t) => Math.max(0, Math.floor((t - offset) * safeFps + 1e-6));
  const startRaw = item.time ?? 0.0;
  const startTime = Math.max(0.0, Math.round(parseFiniteFloat(startRaw, 'time') * 1000) / 1000);

  // The frame whose display interval contains `time` (not the nearest one): a playhead parked inside
  // a frame must resolve to the frame on screen, matching the UI's frame index and the exporter's seek.
  const frame =
    item.frame === null || item.frame === undefined
      ? frameAt(startTime)
      : parseNonnegInt(item.frame, 'frame');

  let endTime = null;
  let endFrame = null;
  if (item.end_time !== null && item.end_time !== undefined && item.end_time !== '') {
    const et = Math.round(parseFiniteFloat(item.end_time, 'end_time') * 1000) / 1000;
    if (et > startTime) {
      endTime = et;
      endFrame =
        item.end_frame !== null && item.end_frame !== undefined
          ? parseNonnegInt(item.end_frame, 'end_frame')
          : frameAt(et);
    }
  }

  const status = String(item.status || 'open').toLowerCase();
  if (!VALID_STATUSES.has(status)) {
    throw new AnnotationValidationError(`Invalid status '${status}'. Expected 'open' or 'resolved'.`);
  }

  const now = utcNowMicro();
  let annId = String(item.id || '').trim();
  if (!annId) {
    annId = `ann-${Date.now()}-${randomBytes(3).toString('hex')}`;
  }

  return {
    id: annId,
    time: startTime,
    frame,
    end_time: endTime,
    end_frame: endFrame,
    tag: String(item.tag || '').trim(),
    text: String(item.text || '').trim(),
    box: normalizeBox(item.box),
    arrow: normalizeArrow(item.arrow),
    status,
    resolution_note: String(item.resolution_note || '').trim(),
    created_at: String(item.created_at || now),
    updated_at: String(item.updated_at || now),
  };
}

/**
 * Ids that were really removed from a document, kept in the sidecar so a later full-document save
 * cannot bring them back. `replaceAll` deletes by absence, and a pane that was editing, hidden or
 * offline never ran its rev poll: its payload still lists an annotation another window (or a
 * conversation that adopted the video) has deleted, and without a record of that deletion the id
 * would be written back with status 'open' and announced to the agent again. An id that is on disk
 * is never dropped, so a deliberate re-add (a hand-restored sidecar) still wins.
 */
const MAX_TOMBSTONES = 512;

function normalizeTombstones(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (out.length >= MAX_TOMBSTONES) out.shift();
    out.push({ id, deleted_at: String(item.deleted_at || '') });
  }
  return out;
}

function sortAnnotations(items) {
  return [...items].sort((a, b) => {
    const dt = a.time - b.time;
    if (dt !== 0) return dt;
    return String(a.created_at).localeCompare(String(b.created_at));
  });
}

/**
 * Normalize the items of a sidecar that was just read from disk. An item that fails schema
 * validation makes the *file* unreadable, so it is reported as CorruptAnnotationsError
 * (422, file left untouched) like unparseable JSON — every caller already handles that
 * class, and /api/activate then degrades to an empty document instead of failing outright.
 * Only validation failures are rewrapped; an internal TypeError stays a programming error.
 */
function normalizeLoadedItems(items, fps, sidecarPath, startOffset = 0.0) {
  return sortAnnotations(
    items.map((item, index) => {
      try {
        return normalizeAnnotation(item, fps, startOffset);
      } catch (err) {
        if (err instanceof AnnotationValidationError) {
          throw new CorruptAnnotationsError(
            `Corrupt annotation sidecar at ${sidecarPath} (left untouched): annotations[${index}]: ${err.message}`
          );
        }
        throw err;
      }
    })
  );
}

/**
 * Reconcile a full-document save with what the concurrent agent-side writer already put on
 * disk. `status` and `resolution_note` are owned by updateStatus (a separate OS process),
 * while the caller of replaceAll owns the annotation content, so a payload that carries an
 * older snapshot must not revert the agent's write:
 *   - an id already on disk keeps its on-disk `status` unless the caller lists it in
 *     `overrideIds` (how the workbench records a deliberate 重开 / 已改 / 追评), and always
 *     keeps its on-disk `resolution_note` — no caller of this method authors notes;
 *   - every content field comes from the payload, and ids absent from it are deleted unless the
 *     caller declares its deletes (see `replaceAll`'s `deletedIds`).
 * No timestamp is compared, so client (ms) and server (µs) stamps can never misorder.
 */
function mergeResolutionFields(incoming, onDisk, overrideIds) {
  const diskById = new Map(onDisk.map((a) => [a.id, a]));
  return incoming.map((item) => {
    const prev = diskById.get(item.id);
    if (!prev) return item;
    if (overrideIds.has(item.id)) {
      return { ...item, resolution_note: prev.resolution_note };
    }
    return { ...item, status: prev.status, resolution_note: prev.resolution_note, updated_at: prev.updated_at };
  });
}

// In-memory mtime+size cache so hot Sidecar reads never re-parse unchanged JSON. Bounded like the
// probe (256) and waveform (128) caches: every distinct video keeps its whole parsed document here
// for the life of the process, and a long-lived sidecar that has touched hundreds of videos would
// otherwise hold all of them (about 80 KB per video at 200 annotations). A miss only costs a re-parse.
const DOC_MEM_CACHE = new Map();
const DOC_MEM_CACHE_MAX = 64;

function docCachePut(key, value) {
  if (DOC_MEM_CACHE.size >= DOC_MEM_CACHE_MAX) {
    DOC_MEM_CACHE.delete(DOC_MEM_CACHE.keys().next().value);
  }
  DOC_MEM_CACHE.set(key, value);
}

export class AnnotationStore {
  /**
   * @param {string} videoPath
   * @param {number} fps
   * @param {number} startOffset seconds between the timeline zero (the container's format.start_time)
   *   and the video track's first frame — probeVideo's `start_offset`. Only the frame number derived
   *   from a `time`-only annotation depends on it; 0 on an ordinary file.
   */
  constructor(videoPath, fps = 30.0, startOffset = 0.0) {
    const expanded = resolve(expandTilde(videoPath));
    try {
      this.videoPath = realpathSync(expanded);
    } catch {
      this.videoPath = expanded;
    }
    this.fps = Number.isFinite(fps) && fps > 0 ? fps : 30.0;
    this.startOffset = Number.isFinite(startOffset) && startOffset > 0 ? startOffset : 0.0;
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
      updated_at: utcNowMicro(),
      last_submit: null,
      annotations: [],
      tombstones: [],
    };
  }

  /**
   * Cache key includes the video identity (two same-stem videos share one sidecar path) and the
   * timeline origin, because the cached document holds frame numbers already derived from it.
   */
  #cacheKey() {
    return `${this.videoPath}\u0000${this.path}\u0000${this.startOffset}`;
  }

  #commit(doc) {
    atomicWriteJson(this.path, doc);
    const st = safeRegularFileStat(this.path);
    if (st) {
      docCachePut(this.#cacheKey(), { stamp: `${st.size}:${st.mtimeMs}`, doc });
    }
  }

  loadDocumentSync({ bypassCache = false } = {}) {
    const st = safeRegularFileStat(this.path);
    if (!st) {
      if (!existsSync(this.path)) {
        DOC_MEM_CACHE.delete(this.#cacheKey());
        return this.emptyDocument();
      }
      throw new CorruptAnnotationsError(`Refusing non-regular annotation file at ${this.path}`);
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!bypassCache) {
      const hit = DOC_MEM_CACHE.get(this.#cacheKey());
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

    // Never adopt (and later overwrite) a sidecar that belongs to another video: same-stem
    // siblings such as clip.mp4 / clip.mov would otherwise share one document and silently
    // destroy each other's annotations. While the recorded owner still exists it is
    // authoritative; once it is gone only a video with the *same file name* may adopt the
    // orphaned sidecar (the move case), so a sibling that merely shares the stem can never
    // take it over, restamp video.path and lock the original out for good.
    const owner = recordedOwner(raw);
    if (owner.exists && owner.path !== this.videoPath) {
      throw new ForeignAnnotationsError(
        `Annotation sidecar at ${this.path} belongs to another video (${owner.path}), not ${this.videoPath}. ` +
          'Refusing to adopt or overwrite it; annotate that video, or move the sidecar aside to annotate this one.'
      );
    }
    if (
      !owner.exists &&
      owner.path &&
      basename(owner.path).toLowerCase() !== basename(this.videoPath).toLowerCase()
    ) {
      throw new ForeignAnnotationsError(
        `Annotation sidecar at ${this.path} was written for ${owner.path}, which no longer exists, and ` +
          `${this.videoPath} is a different file. Refusing to adopt or overwrite it; restore or annotate the ` +
          'original video, or move the sidecar aside to annotate this one.'
      );
    }

    let doc;
    if (Array.isArray(raw)) {
      doc = { ...this.emptyDocument(), annotations: normalizeLoadedItems(raw, this.fps, this.path, this.startOffset) };
    } else if (raw && typeof raw === 'object') {
      if (!Array.isArray(raw.annotations)) {
        throw new CorruptAnnotationsError(`Corrupt annotation sidecar at ${this.path}: 'annotations' must be a list.`);
      }
      const items = normalizeLoadedItems(raw.annotations, this.fps, this.path, this.startOffset);
      doc = {
        ...this.emptyDocument(),
        updated_at: String(raw.updated_at || utcNowMicro()),
        last_submit: raw.last_submit ?? null,
        annotations: items,
        tombstones: normalizeTombstones(raw.tombstones),
      };
    } else {
      throw new CorruptAnnotationsError(`Corrupt annotation sidecar at ${this.path}: root must be object or array.`);
    }

    docCachePut(this.#cacheKey(), { stamp, doc });
    return structuredClone(doc);
  }

  listSync(status = null) {
    const items = this.loadDocumentSync().annotations;
    if (status && VALID_STATUSES.has(status)) {
      return items.filter((a) => a.status === status);
    }
    return items;
  }

  /**
   * Replace the whole annotation list.
   *
   * `status` / `resolution_note` belong to updateStatus, so ids already on disk keep the
   * values the agent wrote unless the caller passes them in `statusOverrides` (see
   * mergeResolutionFields). The returned document is the merged truth the caller should
   * adopt, so a stale client converges instead of re-posting the reverted state.
   *
   * `deletedIds` turns an absence from "delete it" into "I never had it". A caller that tracks
   * what its user removed (the workbench sends the ids it deleted) gets every on-disk id that is
   * in neither the payload nor that list kept verbatim: those ids were added by someone else — a
   * second window's pane on the same video, a conversation that adopted it — while this caller's
   * list was stale (a pane that was editing an annotation, or hidden in the background, does not
   * run its rev poll), and a payload that never knew them must not delete the only copy. Omitting
   * `deletedIds` keeps the older payload-authoritative behaviour for callers that do not declare
   * their deletes.
   *
   * The same staleness works the other way round, so every id this call really removes is recorded
   * in the document's `tombstones` (bounded, newest last). A later payload that still carries such
   * an id — a stale pane saving after another window deleted it — drops it instead of resurrecting
   * it, and the returned document lets that pane converge. Only a caller that declares its deletes
   * is filtered this way: a caller that declares nothing stays payload-authoritative, tombstones or
   * not. An id that is on disk again is never dropped and loses its tombstone.
   */
  async replaceAll(annotations, { statusOverrides = null, deletedIds = null } = {}) {
    if (!Array.isArray(annotations)) {
      throw new Error('Annotations payload must be a list.');
    }
    const normalized = sortAnnotations(annotations.map((x) => normalizeAnnotation(x, this.fps, this.startOffset)));
    const overrideIds = new Set(Array.isArray(statusOverrides) ? statusOverrides.map((x) => String(x)) : []);
    const declaresDeletes = Array.isArray(deletedIds);
    const deleted = new Set(declaresDeletes ? deletedIds.map((x) => String(x)) : []);
    return await withFileLock(this.lockPath, async () => {
      const existing = existsSync(this.path) ? this.loadDocumentSync({ bypassCache: true }) : null;
      const diskIds = new Set(existing ? existing.annotations.map((a) => a.id) : []);
      const tombstones = existing ? existing.tombstones : [];
      const tombstoned = new Set(tombstones.map((t) => t.id));
      // A declaring caller's payload is a snapshot that may predate someone else's delete: an id it
      // still lists, that was deleted and is no longer on disk, is a stale copy and not a new
      // annotation. A client-side id that was never on disk is never tombstoned, so concurrent
      // additions are untouched.
      const kept = declaresDeletes
        ? normalized.filter((a) => !(tombstoned.has(a.id) && !diskIds.has(a.id)))
        : normalized;
      const merged = existing ? mergeResolutionFields(kept, existing.annotations, overrideIds) : kept;
      const incomingIds = new Set(kept.map((a) => a.id));
      // Someone else's additions: on disk, absent from the payload, and not declared as deleted.
      const foreign =
        existing && declaresDeletes
          ? existing.annotations.filter((a) => !incomingIds.has(a.id) && !deleted.has(a.id))
          : [];
      const finalAnnotations = foreign.length ? sortAnnotations([...merged, ...foreign]) : merged;
      // What this call really removed: ids that were on disk and are not in the document any more,
      // plus every delete the caller declared (an id it deleted that had never reached the disk).
      const finalIds = new Set(finalAnnotations.map((a) => a.id));
      const removedNow = new Set();
      for (const a of existing ? existing.annotations : []) {
        if (!finalIds.has(a.id)) removedNow.add(a.id);
      }
      for (const id of deleted) {
        if (!finalIds.has(id)) removedNow.add(id);
      }
      const now = utcNowMicro();
      const nextTombstones = [
        ...tombstones.filter((t) => !finalIds.has(t.id) && !removedNow.has(t.id)),
        ...[...removedNow].map((id) => ({ id, deleted_at: now })),
      ].slice(-MAX_TOMBSTONES);
      const doc = {
        ...this.emptyDocument(),
        last_submit: existing ? existing.last_submit : null,
        annotations: finalAnnotations,
        tombstones: nextTombstones,
      };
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

  /**
   * Set one annotation's status. Omitting `resolutionNote` (null/undefined) leaves the
   * stored note untouched — a reopen or a re-assertion must not silently delete the audit
   * trail — while an explicit '' still clears it.
   */
  async updateStatus(annotationId, status, resolutionNote = null) {
    const cleanStatus = String(status || '').toLowerCase();
    if (!VALID_STATUSES.has(cleanStatus)) {
      throw new Error(`Invalid status '${status}'. Expected 'open' or 'resolved'.`);
    }
    return await withFileLock(this.lockPath, async () => {
      const doc = this.loadDocumentSync({ bypassCache: true });
      const target = doc.annotations.find((a) => a.id === annotationId);
      if (!target) {
        const err = new Error(`Annotation not found: ${annotationId}`);
        err.code = 'ENOENT';
        throw err;
      }
      target.status = cleanStatus;
      if (resolutionNote !== null && resolutionNote !== undefined) {
        target.resolution_note = String(resolutionNote).trim();
      }
      const now = utcNowMicro();
      target.updated_at = now;
      doc.updated_at = now;
      this.#commit(doc);
      return structuredClone(target);
    });
  }
}
