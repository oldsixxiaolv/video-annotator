#!/usr/bin/env node
/**
 * Fast single-process Node PreInvocation hook (<12ms cold start, zero Python spawn).
 * Auto-injects open video annotations for the active conversation once per unique state fingerprint.
 */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { formatTimecode } from '../lib/timecode.mjs';
import {
  clearHookDelivered,
  computeOpenFingerprint,
  readHookDelivered,
  recordHookDelivered,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { AnnotationStore } from '../lib/store.mjs';
import { getCachedUpdateStatusSync, markHookNotifiedSync } from '../lib/updater.mjs';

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
  if (item.arrow && typeof item.arrow === 'object') {
    extras += ` · Arrow(${Number(item.arrow.x1 || 0).toFixed(2)},${Number(item.arrow.y1 || 0).toFixed(2)} -> ${Number(item.arrow.x2 || 0).toFixed(2)},${Number(item.arrow.y2 || 0).toFixed(2)})`;
  }
  return `${idx}. [${tc}${extras}] ${String(item.text || '').trim()}`;
}

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const rawIn = Buffer.concat(chunks).toString('utf-8').trim();
    const payload = rawIn ? JSON.parse(rawIn) : {};
    const convId = String(payload.conversationId || '').trim();
    if (!convId) {
      process.stdout.write('{}\n');
      return;
    }

    const dataDir = resolveDataDir();
    const sessionsFile = join(dataDir, 'sessions.json');
    if (!existsSync(sessionsFile)) {
      process.stdout.write('{}\n');
      return;
    }

    const reg = new SharedSessionRegistry(sessionsFile);
    const entry = reg.getConversationSessionSync(convId);
    if (!entry || !entry.session_id || !entry.video_path) {
      process.stdout.write('{}\n');
      return;
    }

    const fps = Number(entry.meta?.fps) || 30.0;
    const videoName = String(entry.meta?.name || basename(entry.video_path));
    const store = new AnnotationStore(entry.video_path, fps);
    const doc = store.loadDocumentSync();
    const openItems = (doc.annotations || []).filter((a) => a && a.status === 'open');

    // P3 fix: check cached update notice (0 network!) for any conversation bound to a video session
    let updateLine = '';
    const upd = getCachedUpdateStatusSync({ dataDir });
    if (upd.visible && upd.latest && upd.hook_notified_version !== upd.latest) {
      updateLine = `[Update] Video Annotator v${upd.latest} available (current v${upd.current}). If the user wants it, call apply_update.`;
      markHookNotifiedSync(upd.latest, dataDir);
    }

    if (openItems.length === 0) {
      await clearHookDelivered(convId, dataDir);
      if (updateLine) {
        process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: updateLine } }] })}\n`);
      } else {
        process.stdout.write('{}\n');
      }
      return;
    }

    const fingerprint = computeOpenFingerprint(entry.session_id, openItems);
    const delivered = readHookDelivered(dataDir);
    if (delivered[convId] === fingerprint) {
      if (updateLine) {
        process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: updateLine } }] })}\n`);
      } else {
        process.stdout.write('{}\n');
      }
      return;
    }

    const lastInput = String(payload.lastUserInput || '');
    if (
      lastInput.includes('请处理我在视频中提交的') ||
      lastInput.includes('Please address the video annotations')
    ) {
      await recordHookDelivered(convId, fingerprint, dataDir);
      if (updateLine) {
        process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: updateLine } }] })}\n`);
      } else {
        process.stdout.write('{}\n');
      }
      return;
    }

    const MAX_HOOK_PREVIEW = 10;
    const lines = openItems.slice(0, MAX_HOOK_PREVIEW).map((item, i) => formatItemLine(i + 1, item));
    if (openItems.length > MAX_HOOK_PREVIEW) {
      lines.push(`... (+${openItems.length - MAX_HOOK_PREVIEW} more open items — call \`list_annotations\` for full list)`);
    }
    const count = openItems.length;
    const plural = count === 1 ? 'Comment' : 'Comments';
    const sysMsg =
      `[💬 ${count} ${plural} · ${videoName}]\n` +
      `The user has ${count} open video annotation(s) in Video Annotator for \`${entry.video_path}\`:\n` +
      lines.join('\n') +
      '\n\nCall `list_annotations` and `extract_annotation_frames` to inspect the exact frames, red boxes, and arrows, ' +
      'apply the requested changes if asked, and mark completed items `needs_review` via `update_annotation_status` (or pass `parent_video_path` to `open_video_annotator` if you rendered a new revision file).' +
      (updateLine ? `\n\n${updateLine}` : '');

    process.stdout.write(
      `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: sysMsg } }] })}\n`
    );
    await recordHookDelivered(convId, fingerprint, dataDir);
  } catch {
    process.stdout.write('{}\n');
  }
}

main();
