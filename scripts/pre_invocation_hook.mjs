#!/usr/bin/env node
/**
 * Fast single-process annotation hook (<15ms when there is nothing to inject).
 * Antigravity PreInvocation: { injectSteps: [{ systemMessage }] }, deduped by conversationId.
 * Claude Code UserPromptSubmit: { hookSpecificOutput.additionalContext }, deduped by claude:<session_id>.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { safeRegularFileStat } from '../lib/fs_atomic.mjs';
import { formatTimecode } from '../lib/timecode.mjs';
import {
  clearHookDelivered,
  computeOpenFingerprint,
  readHookDelivered,
  recordHookDelivered,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { AnnotationStore, annotationsPathFor } from '../lib/store.mjs';

const MAX_HOOK_PREVIEW = 10;
const KNOWN_MCP_TOOLS = new Set([
  'open_video_annotator',
  'list_annotations',
  'extract_annotation_frames',
  'inspect_video_frames',
  'compare_videos',
  'update_annotation_status',
  'export_annotations',
  'inspect_video_qc',
  'detect_temporal_defects',
  'verify_video_render',
]);

function isExtractToolExposed(spec = process.env.VIDEO_ANNOTATOR_MCP_TOOLS) {
  const clean = String(spec || '').trim().toLowerCase();
  if (!clean || clean === 'all') return true;
  if (clean === 'lean') return false;
  const matched = clean
    .split(',')
    .map((s) => s.trim())
    .filter((t) => KNOWN_MCP_TOOLS.has(t));
  if (!matched.length) return true;
  return matched.includes('extract_annotation_frames');
}

function formatItemLine(idx, item) {
  const t0 = formatTimecode(Number(item.time) || 0);
  const f0 = Math.trunc(Number(item.frame) || 0);
  const tc =
    item.end_time != null && item.end_frame != null
      ? `${t0} -> ${formatTimecode(Number(item.end_time))} (F${f0}-F${Math.trunc(Number(item.end_frame))})`
      : `${t0} (Frame ${f0})`;
  let extras = '';
  if (item.box && typeof item.box === 'object') {
    extras += ` · Box(x=${Number(item.box.x || 0).toFixed(2)}, y=${Number(item.box.y || 0).toFixed(2)}, w=${Number(item.box.w || 0).toFixed(2)}, h=${Number(item.box.h || 0).toFixed(2)})`;
  }
  if (item.target_box && typeof item.target_box === 'object') {
    extras += ` · MoveTo(x=${Number(item.target_box.x || 0).toFixed(2)}, y=${Number(item.target_box.y || 0).toFixed(2)}, w=${Number(item.target_box.w || 0).toFixed(2)}, h=${Number(item.target_box.h || 0).toFixed(2)})`;
  }
  if (item.arrow && typeof item.arrow === 'object') {
    extras += ` · Arrow(${Number(item.arrow.x1 || 0).toFixed(2)},${Number(item.arrow.y1 || 0).toFixed(2)} -> ${Number(item.arrow.x2 || 0).toFixed(2)},${Number(item.arrow.y2 || 0).toFixed(2)})`;
  }
  if (Array.isArray(item.strokes) && item.strokes.length) {
    extras += ` · Sketch(${item.strokes.length})`;
  }
  if (item.color_sample?.hex) {
    extras += ` · Color(${item.color_sample.hex})`;
  }
  if (item.ref_image) {
    extras += ` · Ref(${basename(item.ref_image)})`;
  }
  return `${idx}. [${tc}${extras}] ${String(item.text || '').trim()}`;
}

function buildSystemMessage(entry, openItems) {
  const lines = openItems.slice(0, MAX_HOOK_PREVIEW).map((item, i) => formatItemLine(i + 1, item));
  if (openItems.length > MAX_HOOK_PREVIEW) {
    lines.push(`... (+${openItems.length - MAX_HOOK_PREVIEW} more open items — call \`list_annotations\` for full list)`);
  }
  const count = openItems.length;
  const plural = count === 1 ? 'Comment' : 'Comments';
  const videoName = String(entry.meta?.name || basename(entry.video_path));
  const inspectInstruction = isExtractToolExposed()
    ? 'Call `list_annotations` and `extract_annotation_frames` to inspect the exact frames, red boxes, and arrows, '
    : 'Call `list_annotations` and `inspect_video_frames` (passing the annotated `timestamps` and `crop_box` when present) to inspect the exact frames at 1:1 native resolution, ';
  return (
    `[💬 ${count} ${plural} · ${videoName}]\n` +
    `The user has ${count} open video annotation(s) in Video Annotator for \`${entry.video_path}\`:\n` +
    lines.join('\n') +
    `\n\n${inspectInstruction}` +
    'apply the requested changes if asked, and mark completed items `needs_review` via `update_annotation_status` (or pass `parent_video_path` to `open_video_annotator` if you rendered a new revision file).'
  );
}

function promptAlreadyAddresses(text) {
  const input = String(text || '');
  return (
    input.includes('请处理我在视频中提交的') ||
    input.includes('请处理视频批注') ||
    input.includes('Please address the video annotations')
  );
}

function writeEmpty() {
  process.stdout.write('{}\n');
}

function isClaudeUserPromptSubmit(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.hook_event_name === 'UserPromptSubmit') return true;
  return Boolean(payload.session_id) && typeof payload.prompt === 'string' && !payload.conversationId;
}

function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function pathInside(root, target) {
  const a = canonicalPath(root);
  const b = canonicalPath(target);
  const rel = process.platform === 'win32' ? relative(a.toLowerCase(), b.toLowerCase()) : relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function loadOpen(session) {
  const fps = Number(session.fps) || 30;
  try {
    const doc = new AnnotationStore(session.video_path, fps).loadDocumentSync();
    const openItems = (doc.annotations || []).filter((item) => item && item.status === 'open');
    if (!openItems.length) return null;
    return {
      entry: {
        session_id: session.session_id,
        video_path: session.video_path,
        meta: { fps, name: session.name || basename(session.video_path) },
      },
      openItems,
    };
  } catch {
    return null;
  }
}

function promptMentionsVideo(promptText, videoPath) {
  const prompt = String(promptText || '');
  if (!prompt.trim() || !videoPath) return false;
  const pLower = prompt.toLowerCase();
  const fullLower = String(videoPath).toLowerCase();
  if (pLower.includes(fullLower)) return true;
  const base = basename(videoPath);
  if (!base) return false;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`, 'i').test(prompt);
}

/**
 * Scope Claude Code injections to the current workspace (`cwd`) so opening an
 * unrelated session (e.g. in `/tmp` or another repo) never pulls in annotations
 * from a different project. Cross-directory videos are only matched when the
 * user's prompt explicitly names that video file or path.
 */
function pickClaudeSession(reg, cwd, prompt) {
  const sessions = reg.listSessionsSync().sessions || [];
  if (!sessions.length) return null;
  const cwdResolved = cwd ? resolve(cwd) : '';
  const inCwd = [];
  const mentioned = [];
  for (const session of sessions) {
    const st = safeRegularFileStat(annotationsPathFor(session.video_path));
    if (!st) continue;
    const inside = cwdResolved ? pathInside(cwdResolved, session.video_path) : false;
    const explicit = promptMentionsVideo(prompt, session.video_path);
    if (!inside && !explicit) continue;
    const row = { session, mtime: st.mtimeMs };
    if (explicit) mentioned.push(row);
    if (inside) inCwd.push(row);
  }
  const pools = [mentioned, inCwd];
  for (const pool of pools) {
    pool.sort(
      (a, b) => b.mtime - a.mtime || String(b.session.opened_at).localeCompare(String(a.session.opened_at))
    );
    for (const row of pool) {
      const found = loadOpen(row.session);
      if (found) return found;
    }
  }
  return null;
}

async function emitClaude(dedupKey, fingerprint, dataDir, sysMsg) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: sysMsg,
      },
    })}\n`
  );
  try {
    await recordHookDelivered(dedupKey, fingerprint, dataDir);
  } catch {
    // The injection line is already on stdout. A second "{}" would corrupt it.
  }
}

async function handleClaude(payload) {
  const sessionId = String(payload.session_id || '').trim();
  if (!sessionId) {
    writeEmpty();
    return;
  }
  const dedupKey = `claude:${sessionId}`;
  const dataDir = resolveDataDir();
  if (!existsSync(join(dataDir, 'sessions.json'))) {
    writeEmpty();
    return;
  }

  const found = pickClaudeSession(
    new SharedSessionRegistry(),
    String(payload.cwd || '').trim(),
    String(payload.prompt || '')
  );
  if (!found) {
    const delivered = readHookDelivered(dataDir);
    if (dedupKey in delivered) await clearHookDelivered(dedupKey, dataDir);
    writeEmpty();
    return;
  }

  const fingerprint = computeOpenFingerprint(found.entry.session_id, found.openItems);
  const delivered = readHookDelivered(dataDir);
  if (
    delivered[dedupKey] === fingerprint ||
    delivered[`mcp_claude:${found.entry.session_id}`] === fingerprint
  ) {
    writeEmpty();
    return;
  }
  if (promptAlreadyAddresses(payload.prompt)) {
    await recordHookDelivered(dedupKey, fingerprint, dataDir);
    writeEmpty();
    return;
  }
  await emitClaude(dedupKey, fingerprint, dataDir, buildSystemMessage(found.entry, found.openItems));
}

async function handleAntigravity(payload) {
  const convId = String(payload.conversationId || '').trim();
  if (!convId) {
    writeEmpty();
    return;
  }

  const dataDir = resolveDataDir();
  const sessionsFile = join(dataDir, 'sessions.json');
  if (!existsSync(sessionsFile)) {
    writeEmpty();
    return;
  }

  const reg = new SharedSessionRegistry(sessionsFile);
  const entry = reg.getConversationSessionSync(convId);
  if (!entry || !entry.session_id || !entry.video_path) {
    writeEmpty();
    return;
  }

  const fps = Number(entry.meta?.fps) || 30.0;
  const store = new AnnotationStore(entry.video_path, fps);
  const doc = store.loadDocumentSync();
  const openItems = (doc.annotations || []).filter((item) => item && item.status === 'open');

  if (openItems.length === 0) {
    await clearHookDelivered(convId, dataDir);
    writeEmpty();
    return;
  }

  const fingerprint = computeOpenFingerprint(entry.session_id, openItems);
  const delivered = readHookDelivered(dataDir);
  if (delivered[convId] === fingerprint) {
    writeEmpty();
    return;
  }

  if (promptAlreadyAddresses(payload.lastUserInput)) {
    await recordHookDelivered(convId, fingerprint, dataDir);
    writeEmpty();
    return;
  }

  process.stdout.write(
    `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: buildSystemMessage(entry, openItems) } }] })}\n`
  );
  try {
    await recordHookDelivered(convId, fingerprint, dataDir);
  } catch {
    // Same as the Claude path: never append a second JSON line after a successful injection.
  }
}

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const rawIn = Buffer.concat(chunks).toString('utf-8').trim();
    const payload = rawIn ? JSON.parse(rawIn) : {};
    if (isClaudeUserPromptSubmit(payload)) {
      await handleClaude(payload);
      return;
    }
    await handleAntigravity(payload);
  } catch {
    writeEmpty();
  }
}

main();
