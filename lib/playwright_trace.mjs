/**
 * Pure Node.js 20+ zero-dependency Playwright trace.zip reader and temporal correlator.
 * Supports stored (method 0) and deflate (method 8) ZIP entries with decompression size caps.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expandTilde } from './fs_atomic.mjs';
import { roundN } from './media_exec.mjs';

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MiB zip-bomb cap

// Precomputed IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const round3 = (n) => roundN(n, 3);

function findEocdOffset(buf) {
  if (buf.length < 22) return -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

/**
 * Read entries from a ZIP file (or Buffer) using Central Directory parsing.
 * Handles stored (method 0) and deflate (method 8) entries.
 *
 * @param {string|Buffer} zipPath
 * @param {{ filter?: (name: string) => boolean, maxEntryBytes?: number }} [opts]
 * @returns {Array<{ name: string, method: number, compressedSize: number, uncompressedSize: number, data: Buffer }>}
 */
export function readZipEntries(zipPath, { filter = null, maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES } = {}) {
  const buf = Buffer.isBuffer(zipPath)
    ? zipPath
    : readFileSync(resolve(expandTilde(String(zipPath || ''))));

  const eocdOff = findEocdOffset(buf);
  if (eocdOff < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);

  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    throw new Error('ZIP64 archives are not supported.');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Invalid ZIP archive: Central Directory extends past end of file.');
  }

  const cap = Math.max(1, Math.min(256 * 1024 * 1024, Number(maxEntryBytes) || DEFAULT_MAX_ENTRY_BYTES));
  const entries = [];
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > buf.length) {
      throw new Error('Invalid ZIP archive: truncated Central Directory header.');
    }
    if (buf.readUInt32LE(ptr) !== CDH_SIG) {
      throw new Error('Invalid ZIP archive: bad Central Directory header signature.');
    }

    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOff = buf.readUInt32LE(ptr + 42);

    const nextPtr = ptr + 46 + nameLen + extraLen + commentLen;
    if (nextPtr > buf.length) {
      throw new Error('Invalid ZIP archive: Central Directory entry extends past end of file.');
    }

    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr = nextPtr;

    if (typeof filter === 'function' && !filter(name)) continue;
    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entry is not supported: ${name}`);
    }
    if (uncompressedSize > cap) {
      throw new Error(`ZIP entry exceeds max allowed uncompressed size (${cap} bytes): ${name}`);
    }
    if (localHeaderOff + 30 > buf.length || buf.readUInt32LE(localHeaderOff) !== LFH_SIG) {
      throw new Error(`Invalid ZIP local file header for entry: ${name}`);
    }

    const lhNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Invalid ZIP entry data bounds for: ${name}`);
    }

    const slice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      if (slice.length > cap) {
        throw new Error(`ZIP entry exceeds max allowed size (${cap} bytes): ${name}`);
      }
      data = Buffer.from(slice);
    } else if (method === 8) {
      data = inflateRawSync(slice, { maxOutputLength: cap });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for entry: ${name}`);
    }

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize: data.length,
      data,
    });
  }

  return entries;
}

/**
 * Pure-Node stored (method 0) ZIP builder for deterministic unit tests and tooling.
 *
 * @param {Array<{ name: string, data: string|Buffer|Uint8Array }>|Record<string, string|Buffer|Uint8Array>} files
 * @returns {Buffer}
 */
export function createStoredZipBuffer(files) {
  const list = Array.isArray(files)
    ? files
    : Object.entries(files || {}).map(([name, data]) => ({ name, data }));

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of list) {
    const nameBuf = Buffer.from(String(item.name || ''), 'utf8');
    const dataBuf = Buffer.isBuffer(item.data)
      ? item.data
      : item.data instanceof Uint8Array
        ? Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength)
        : Buffer.from(String(item.data ?? ''), 'utf8');
    const sum = crc32(dataBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(0, 8); // method 0 (stored)
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, dataBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(CDH_SIG, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(0, 10); // method 0
    cdh.writeUInt16LE(0, 12); // mod time
    cdh.writeUInt16LE(0, 14); // mod date
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function normalizeErrorText(err) {
  if (!err) return null;
  if (typeof err === 'string') return err;
  if (typeof err === 'object') {
    const nested = err.error && typeof err.error === 'object' ? err.error : err;
    const msg = nested.message || nested.name || err.message || '';
    const stack = nested.stack || err.stack || '';
    return msg ? String(msg) : stack ? String(stack).split('\n')[0] : JSON.stringify(err);
  }
  return String(err);
}

function finiteMs(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a Playwright trace.zip archive and extract time-anchored actions, console messages, and errors.
 *
 * @param {string|Buffer} traceZipPath
 */
export function parsePlaywrightTrace(traceZipPath) {
  const entries = readZipEntries(traceZipPath, {
    filter: (name) => name.toLowerCase().endsWith('.trace'),
  });

  const rawEvents = [];
  for (const entry of entries) {
    const text = entry.data.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (ev && typeof ev === 'object') rawEvents.push(ev);
    }
  }

  let contextMono = null;
  let contextWall = null;
  let minMono = null;
  let minWall = null;

  for (const ev of rawEvents) {
    const mono = finiteMs(ev.monotonicTime ?? ev.startTime);
    const wall = finiteMs(ev.wallTime ?? ev.time);
    if (ev.type === 'context-options') {
      if (mono !== null && (contextMono === null || mono < contextMono)) contextMono = mono;
      if (wall !== null && (contextWall === null || wall < contextWall)) contextWall = wall;
    }
    if (mono !== null && (minMono === null || mono < minMono)) minMono = mono;
    if (wall !== null && (minWall === null || wall < minWall)) minWall = wall;
  }

  // Prefer monotonicTime when available (immune to clock skew); fall back to wallTime.
  let anchorKind = 'none';
  let anchorMs = 0;
  if (minMono !== null || contextMono !== null) {
    anchorKind = 'monotonicTime';
    anchorMs = contextMono !== null && minMono !== null
      ? Math.min(contextMono, minMono)
      : (contextMono ?? minMono ?? 0);
  } else if (minWall !== null || contextWall !== null) {
    anchorKind = 'wallTime';
    anchorMs = contextWall !== null && minWall !== null
      ? Math.min(contextWall, minWall)
      : (contextWall ?? minWall ?? 0);
  }

  const wallBridge =
    contextWall !== null && contextMono !== null
      ? contextWall
      : minWall;

  const toRelSec = (ev, preferredField = null) => {
    const mono = finiteMs(preferredField === 'endTime' ? ev.endTime : (ev.monotonicTime ?? ev.startTime));
    const wall = finiteMs(ev.wallTime ?? ev.time);
    if (anchorKind === 'monotonicTime') {
      if (mono !== null) return round3(Math.max(0, (mono - anchorMs) / 1000));
      if (wall !== null && wallBridge !== null) return round3(Math.max(0, (wall - wallBridge) / 1000));
    } else if (anchorKind === 'wallTime') {
      if (wall !== null) return round3(Math.max(0, (wall - anchorMs) / 1000));
    }
    return 0;
  };

  const pendingActions = new Map();
  const actions = [];
  const consoleMessages = [];
  const pageErrors = [];

  for (const ev of rawEvents) {
    const t = String(ev.type || '').trim();
    if (t === 'before') {
      const callId = String(ev.callId || `call_${actions.length + pendingActions.size + 1}`);
      const apiName = String(
        ev.apiName || [ev.class, ev.method].filter(Boolean).join('.') || ev.method || 'action'
      );
      const selector = ev.params?.selector ? String(ev.params.selector) : null;
      const startSec = toRelSec(ev);
      const rec = {
        call_id: callId,
        api_name: apiName,
        title: ev.title ? String(ev.title) : null,
        selector,
        params: ev.params && typeof ev.params === 'object' ? ev.params : null,
        start_time_sec: startSec,
        end_time_sec: startSec,
        duration_ms: 0,
        error: null,
      };
      pendingActions.set(callId, rec);
    } else if (t === 'after') {
      const callId = ev.callId ? String(ev.callId) : null;
      const endSec = ev.endTime !== undefined ? toRelSec(ev, 'endTime') : toRelSec(ev);
      const errText = normalizeErrorText(ev.error);
      if (callId && pendingActions.has(callId)) {
        const rec = pendingActions.get(callId);
        pendingActions.delete(callId);
        rec.end_time_sec = Math.max(rec.start_time_sec, endSec);
        rec.duration_ms = Math.round((rec.end_time_sec - rec.start_time_sec) * 1000);
        if (errText) rec.error = errText;
        actions.push(rec);
      } else {
        actions.push({
          call_id: callId || `call_${actions.length + 1}`,
          api_name: String(ev.apiName || ev.method || 'action'),
          title: ev.title ? String(ev.title) : null,
          selector: ev.params?.selector ? String(ev.params.selector) : null,
          params: ev.params && typeof ev.params === 'object' ? ev.params : null,
          start_time_sec: endSec,
          end_time_sec: endSec,
          duration_ms: 0,
          error: errText,
        });
      }
    } else if (t === 'console') {
      const level = String(ev.messageType || ev.level || ev.consoleType || 'log').toLowerCase();
      consoleMessages.push({
        kind: 'console',
        level,
        text: String(ev.text ?? ev.message ?? ''),
        time_sec: toRelSec(ev),
      });
    } else if (
      t === 'pageerror' ||
      t === 'error' ||
      (t === 'event' && String(ev.method || '').toLowerCase() === 'pageerror')
    ) {
      const errObj = ev.error || ev.params?.error || ev;
      const message = normalizeErrorText(errObj) || String(ev.message || ev.text || 'Unknown page error');
      const stack = typeof errObj === 'object' && errObj?.error?.stack
        ? String(errObj.error.stack)
        : typeof errObj === 'object' && errObj?.stack
          ? String(errObj.stack)
          : null;
      pageErrors.push({
        kind: 'pageerror',
        message,
        ...(stack ? { stack } : {}),
        time_sec: toRelSec(ev),
      });
    }
  }

  for (const leftover of pendingActions.values()) {
    actions.push(leftover);
  }

  actions.sort((a, b) => a.start_time_sec - b.start_time_sec);
  consoleMessages.sort((a, b) => a.time_sec - b.time_sec);
  pageErrors.sort((a, b) => a.time_sec - b.time_sec);

  return {
    trace_path: Buffer.isBuffer(traceZipPath) ? null : resolve(expandTilde(String(traceZipPath || ''))),
    entry_names: entries.map((e) => e.name),
    anchor_kind: anchorKind,
    anchor_time_ms: anchorMs,
    event_count: rawEvents.length,
    actions,
    console_messages: consoleMessages,
    page_errors: pageErrors,
  };
}

/**
 * Parse a generic JSON event timeline (file path or already-parsed array/object).
 * Supports top-level array `[...]` and wrapper `{ events: [...], errors?: [...] }`.
 *
 * @param {string|Array<object>|object} input
 */
export function parseGenericEvents(input) {
  let raw;
  let eventsPath = null;
  if (typeof input === 'string') {
    eventsPath = resolve(expandTilde(input));
    try {
      raw = JSON.parse(readFileSync(eventsPath, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to read/parse events JSON (${eventsPath}): ${err?.message || err}`);
    }
  } else {
    raw = input;
  }

  let eventList;
  let errorList = [];
  if (Array.isArray(raw)) {
    eventList = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.events)) {
    eventList = raw.events;
    if (Array.isArray(raw.errors)) errorList = raw.errors;
  } else {
    throw new Error('Invalid events JSON: expected a top-level array or an object with an "events" array.');
  }

  const actions = [];
  const consoleMessages = [];
  const pageErrors = [];

  for (let i = 0; i < eventList.length; i++) {
    const ev = eventList[i];
    if (!ev || typeof ev !== 'object') continue;
    const rawTime = ev.time ?? ev.time_sec ?? ev.start_time_sec;
    const t = typeof rawTime === 'number' ? rawTime : (typeof rawTime === 'string' && rawTime.trim() !== '' ? Number(rawTime) : NaN);
    if (!Number.isFinite(t)) continue;

    const startSec = round3(Math.max(0, t));
    const durMs = Number.isFinite(Number(ev.duration_ms)) ? Math.max(0, Math.round(Number(ev.duration_ms))) : 0;
    const endSec = round3(startSec + durMs / 1000);
    const source = ev.source ? String(ev.source) : null;
    const component = ev.component ? String(ev.component) : null;
    const level = ev.level ? String(ev.level).toLowerCase() : null;
    const actionName = ev.action ?? ev.api_name ?? ev.kind ?? ev.type ?? null;
    const message = ev.message != null ? String(ev.message) : null;

    if (level === 'error' || level === 'assert' || ev.kind === 'error' || ev.kind === 'pageerror') {
      const msg = message || (actionName ? String(actionName) : 'Error event');
      pageErrors.push({
        kind: ev.kind ? String(ev.kind) : 'error',
        level: level || 'error',
        message: msg,
        time_sec: startSec,
        ...(source ? { source } : {}),
        ...(component ? { component } : {}),
      });
      if (level === 'error' || level === 'assert') {
        consoleMessages.push({
          kind: 'console',
          level,
          text: msg,
          time_sec: startSec,
        });
      }
      if (!actionName || actionName === 'error' || actionName === 'pageerror') continue;
    }

    actions.push({
      call_id: ev.call_id ? String(ev.call_id) : `ev_${actions.length + 1}`,
      api_name: String(actionName || 'event'),
      title: ev.title ? String(ev.title) : (message || null),
      selector: ev.selector ? String(ev.selector) : null,
      params: null,
      start_time_sec: startSec,
      end_time_sec: endSec,
      duration_ms: durMs,
      error: ev.error ? normalizeErrorText(ev.error) : null,
      ...(source ? { source } : {}),
      ...(component ? { component } : {}),
    });
  }

  for (const err of errorList) {
    if (!err || typeof err !== 'object') continue;
    const rawTime = err.time ?? err.time_sec;
    const t = typeof rawTime === 'number' ? rawTime : (typeof rawTime === 'string' && rawTime.trim() !== '' ? Number(rawTime) : NaN);
    if (!Number.isFinite(t)) continue;
    const source = err.source ? String(err.source) : null;
    const component = err.component ? String(err.component) : null;
    pageErrors.push({
      kind: err.kind ? String(err.kind) : 'error',
      level: err.level ? String(err.level).toLowerCase() : 'error',
      message: normalizeErrorText(err) || 'Error event',
      time_sec: round3(Math.max(0, t)),
      ...(source ? { source } : {}),
      ...(component ? { component } : {}),
    });
  }

  actions.sort((a, b) => a.start_time_sec - b.start_time_sec);
  consoleMessages.sort((a, b) => a.time_sec - b.time_sec);
  pageErrors.sort((a, b) => a.time_sec - b.time_sec);

  return {
    events_path: eventsPath,
    trace_path: null,
    anchor_kind: 'generic_json',
    event_count: eventList.length + errorList.length,
    actions,
    console_messages: consoleMessages,
    page_errors: pageErrors,
  };
}

/**
 * Correlate parsed Playwright trace events around a video timestamp `targetSec`.
 *
 * @param {ReturnType<typeof parsePlaywrightTrace>} traceData
 * @param {number} targetSec
 * @param {{ windowBeforeSec?: number, windowAfterSec?: number }} [opts]
 */
export function correlateEventsWithTime(
  traceData,
  targetSec,
  { windowBeforeSec = 2.0, windowAfterSec = 0.5 } = {}
) {
  const t = Number(targetSec) || 0;
  const start = t - Math.max(0, Number(windowBeforeSec) || 0);
  const end = t + Math.max(0, Number(windowAfterSec) || 0);

  const actions = Array.isArray(traceData?.actions) ? traceData.actions : [];
  const consoleMessages = Array.isArray(traceData?.console_messages) ? traceData.console_messages : [];
  const pageErrors = Array.isArray(traceData?.page_errors) ? traceData.page_errors : [];

  const nearbyActions = actions
    .filter((a) => a.end_time_sec >= start && a.start_time_sec <= end)
    .map((a) => ({
      call_id: a.call_id,
      api_name: a.api_name,
      title: a.title,
      selector: a.selector,
      start_time_sec: a.start_time_sec,
      end_time_sec: a.end_time_sec,
      duration_ms: a.duration_ms,
      delta_sec: round3(t - a.start_time_sec),
      ...(a.source ? { source: a.source } : {}),
      ...(a.component ? { component: a.component } : {}),
      ...(a.error ? { error: a.error } : {}),
    }));

  // Pick the most plausible triggering action: latest action starting at or just before targetSec,
  // favoring actions with a selector over generic waits/assertions when timestamps tie.
  let triggeringAction = null;
  const prior = nearbyActions.filter((a) => a.start_time_sec <= t + 0.05);
  if (prior.length > 0) {
    prior.sort((a, b) => {
      const aHasSel = a.selector ? 1 : 0;
      const bHasSel = b.selector ? 1 : 0;
      if (a.start_time_sec !== b.start_time_sec) return b.start_time_sec - a.start_time_sec;
      if (aHasSel !== bHasSel) return bHasSel - aHasSel;
      return b.end_time_sec - a.end_time_sec;
    });
    triggeringAction = prior[0];
  } else if (nearbyActions.length > 0) {
    triggeringAction = nearbyActions[0];
  }

  const consoleErrors = consoleMessages
    .filter((m) => {
      const lvl = String(m.level || '').toLowerCase();
      return (lvl === 'error' || lvl === 'assert') && m.time_sec >= start && m.time_sec <= end;
    })
    .map((m) => ({
      level: m.level,
      text: m.text,
      time_sec: m.time_sec,
      delta_sec: round3(t - m.time_sec),
    }));

  const errors = [];
  for (const pe of pageErrors) {
    if (pe.time_sec >= start && pe.time_sec <= end) {
      errors.push({
        kind: pe.kind || 'pageerror',
        ...(pe.level ? { level: pe.level } : {}),
        message: pe.message,
        ...(pe.source ? { source: pe.source } : {}),
        ...(pe.component ? { component: pe.component } : {}),
        ...(pe.stack ? { stack: pe.stack } : {}),
        time_sec: pe.time_sec,
        delta_sec: round3(t - pe.time_sec),
      });
    }
  }
  for (const a of nearbyActions) {
    if (a.error) {
      errors.push({
        kind: 'action_error',
        api_name: a.api_name,
        selector: a.selector,
        message: a.error,
        time_sec: a.end_time_sec,
        delta_sec: round3(t - a.end_time_sec),
      });
    }
  }
  errors.sort((a, b) => a.time_sec - b.time_sec);

  return {
    triggering_action: triggeringAction,
    nearby_actions: nearbyActions,
    errors,
    console_errors: consoleErrors,
  };
}
