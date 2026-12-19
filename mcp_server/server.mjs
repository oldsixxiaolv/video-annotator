#!/usr/bin/env node
/**
 * Zero-dependency pure Node.js stdio MCP server for Antigravity Video Annotator.
 * Supports both NDJSON and RFC 822 Content-Length framing over binary pipes.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXPORT_FORMATS, exportAnnotations, extractAnnotationFrames } from '../lib/exporter.mjs';
import { safeRegularFileStat } from '../lib/fs_atomic.mjs';
import { probeVideo } from '../lib/probe.mjs';
import { analyzeVideoQC, QC_DEFAULTS } from '../lib/qc.mjs';
import { correlateEventsWithTime, parsePlaywrightTrace } from '../lib/playwright_trace.mjs';
import { detectTemporalDefects } from '../lib/temporal_defects.mjs';
import { runVisualCheck } from '../lib/visual_check.mjs';
import {
  compareVideos,
  inspectVideoFrames,
  SAMPLE_STRATEGIES,
  VISION_DEFAULTS,
} from '../lib/vision_core.mjs';
import {
  capturePreRenderSnapshot,
  clearHookDeliveredForSession,
  computeOpenFingerprint,
  recordHookDelivered,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { ANNOTATION_STATUSES, AnnotationStore } from '../lib/store.mjs';
import {
  detectClaudeEnv,
  detectCodexEnv,
  detectCursorEnv,
  detectHostLabel,
  detectIdeEnv,
  findLatestCodexSessionThreadId,
  waitForSubmit,
} from '../lib/submit_bridge.mjs';
import { ensureStandaloneWorkbench } from '../lib/workbench_server.mjs';

const PKG_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf-8')
).version;

export const SERVER_NAME = 'video-annotator';
export const SERVER_VERSION = PKG_VERSION;
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB cap

const strProp = (description, extra = {}) => ({ type: 'string', ...extra, description });
const boxProp = (description) => ({
  type: 'object',
  description,
  properties: {
    x: { type: 'number', description: 'Left [0..1].' },
    y: { type: 'number', description: 'Top [0..1].' },
    w: { type: 'number', description: 'Width (0..1].' },
    h: { type: 'number', description: 'Height (0..1].' },
  },
  required: ['x', 'y', 'w', 'h'],
  additionalProperties: false,
});
const objSchema = (properties, required) => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export const LEAN_TOOL_NAMES = Object.freeze([
  'open_video_annotator',
  'list_annotations',
  'inspect_video_frames',
  'compare_videos',
  'update_annotation_status',
]);

export const TOOLS = [
  {
    name: 'open_video_annotator',
    description:
      'Open or refresh a local video in the Video Annotator workbench (Sidecar or loopback browser UI). Pass parent_video_path (v1) when opening a new revision (v2) to enable side-by-side A/B compare.',
    inputSchema: objSchema({
      video_path: strProp('Absolute path to local video (.mp4, .mov, .webm, .mkv, .avi).'),
      parent_video_path: strProp('Optional previous video version path (v1) for A/B review.'),
      open_browser: {
        type: 'boolean',
        description: 'Standalone mode: auto-open browser tab (default: true).',
      },
      wait_for_submit: {
        type: 'boolean',
        description:
          'Standalone mode: block until user clicks Send to AI and return submitted notes (default: true when open_browser is true; pass false to return immediately).',
      },
      wait_timeout_sec: {
        type: 'number',
        description: 'Max wait seconds when wait_for_submit is true (default: 600, max: 3500).',
      },
    }),
  },
  {
    name: 'list_annotations',
    description: "Read saved frame-accurate annotations for a local video, optionally filtered by status.",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        status: strProp('Optional status filter.', { enum: [...ANNOTATION_STATUSES] }),
      },
      ['video_path']
    ),
  },
  {
    name: 'extract_annotation_frames',
    description:
      'Extract annotated keyframe PNGs (boxes, Move-To deltas, arrows, 1:1 native crop_path, 4-frame filmstrip_path, and optional BEFORE|AFTER|DIFF diff_path).',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        annotation_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of annotation IDs (default: all matching status).',
        },
        status: strProp("Status filter (default: 'open').", {
          enum: [...ANNOTATION_STATUSES, 'all'],
        }),
        output_dir: strProp('Optional output folder inside video parent directory.'),
        compare_with_previous: {
          type: 'boolean',
          description: 'Also render BEFORE|AFTER|DIFF strip against parent_video or pre-render snapshot.',
        },
        reference_video_path: strProp('Optional explicit baseline video path for diff_path.'),
        time_offset_sec: {
          type: 'number',
          description: 'Optional time shift (new_time - old_time in seconds).',
        },
        max_width: {
          type: 'number',
          default: VISION_DEFAULTS.maxWidth,
          description: `Max overview width in px (default: ${VISION_DEFAULTS.maxWidth}; 0 for native; crop_path stays 1:1).`,
        },
        inline_image: {
          type: 'boolean',
          default: true,
          description: 'Attach extracted frame image(s) directly as MCP image blocks (default: true; up to 4 frames within 1.5 MiB).',
        },
      },
      ['video_path']
    ),
  },
  {
    name: 'inspect_video_frames',
    description:
      'Inspect any local video with ZERO prior annotations in minimal tokens. Default outputs 1 deduplicated contact-sheet image + change_peaks + embedded subtitles; pass timestamps[]/frames[] (+ crop_box) to zoom at 1:1 native pixels.',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        count: {
          type: 'number',
          default: VISION_DEFAULTS.sampleCount,
          description: `Max contact-sheet tiles (1..${VISION_DEFAULTS.maxSampleCount}, default: ${VISION_DEFAULTS.sampleCount}).`,
        },
        strategy: strProp("Sampling mode ('auto' uses mpdecimate + motion peaks).", {
          enum: [...SAMPLE_STRATEGIES],
          default: VISION_DEFAULTS.strategy,
        }),
        start_sec: { type: 'number', description: 'Window start in seconds.' },
        end_sec: { type: 'number', description: 'Window end in seconds.' },
        timestamps: {
          type: 'array',
          items: { type: 'number' },
          description: 'Explicit timestamps (sec) to extract as frames.',
        },
        frames: {
          type: 'array',
          items: { type: 'number' },
          description: 'Explicit 0-based frame indices to extract.',
        },
        mode: strProp("Force 'contact_sheet' or 'frames'.", {
          enum: ['contact_sheet', 'frames'],
        }),
        crop_box: boxProp('Optional 1:1 native-pixel crop region in frames mode.'),
        max_width: {
          type: 'number',
          default: VISION_DEFAULTS.maxWidth,
          description: `Max output width in px (default: ${VISION_DEFAULTS.maxWidth}; 0 for native).`,
        },
        include_subtitles: {
          type: 'boolean',
          default: true,
          description: 'Extract embedded text subtitle track if present (default: true).',
        },
        include_transcript: {
          type: 'boolean',
          default: false,
          description: 'Opt-in local whisper-cli transcript when VIDEO_ANNOTATOR_WHISPER_MODEL is configured.',
        },
        inline_image: {
          type: 'boolean',
          default: true,
          description: 'Embed contact sheet directly as MCP image content (default: true).',
        },
        output_dir: strProp('Optional output folder inside video parent directory.'),
      },
      ['video_path']
    ),
  },
  {
    name: 'compare_videos',
    description:
      'Autonomously diff two local videos (before vs after / v1 vs v2) with ZERO prior annotations. Catches typo-scale edits, auto-detects trim retimes, flags outside-ROI side effects, and returns 1 stacked BEFORE|AFTER|4x-DIFF sheet.',
    inputSchema: objSchema(
      {
        before_video_path: strProp('Absolute path to baseline video (v1).'),
        after_video_path: strProp('Absolute path to candidate video (v2).'),
        top_k: {
          type: 'number',
          default: VISION_DEFAULTS.diffTopK,
          description: `Max diff rows in sheet (1..${VISION_DEFAULTS.maxDiffTopK}, default: ${VISION_DEFAULTS.diffTopK}).`,
        },
        time_offset_sec: {
          type: 'number',
          description: 'Optional fixed time shift (after_time - before_time in sec); omit for auto-retime.',
        },
        auto_retime: {
          type: 'boolean',
          default: true,
          description: 'Auto-detect ±2.5s trim shifts so unchanged tails are not false-flagged (default: true).',
        },
        start_sec: { type: 'number', description: 'After-video window start (sec).' },
        end_sec: { type: 'number', description: 'After-video window end (sec).' },
        timestamps: {
          type: 'array',
          items: { type: 'number' },
          description: 'Explicit after-video timestamps (sec) for diff rows.',
        },
        roi_box: boxProp('Optional expected edit ROI to detect unintended outside-ROI changes.'),
        pixel_threshold: {
          type: 'number',
          default: VISION_DEFAULTS.pixelThreshold,
          description: `Per-pixel RGB delta threshold (default: ${VISION_DEFAULTS.pixelThreshold}).`,
        },
        max_width: {
          type: 'number',
          default: VISION_DEFAULTS.maxWidth,
          description: `Max diff sheet width in px (default: ${VISION_DEFAULTS.maxWidth}).`,
        },
        inline_image: {
          type: 'boolean',
          default: true,
          description: 'Embed diff sheet directly as MCP image content (default: true).',
        },
        output_dir: strProp('Optional output folder inside after_video parent directory.'),
      },
      ['before_video_path', 'after_video_path']
    ),
  },
  {
    name: 'update_annotation_status',
    description:
      "Update one or batch annotations ('needs_review' after AI edit, 'resolved' when approved, or 'open' to reopen).",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        annotation_id: strProp('Single annotation ID (omit when using updates[]).'),
        status: strProp('New status.', {
          enum: [...ANNOTATION_STATUSES],
        }),
        resolution_note: strProp('Optional summary of fix.'),
        updates: {
          type: 'array',
          description: 'Atomic batch list of { annotation_id, status, resolution_note }.',
          items: objSchema(
            {
              annotation_id: strProp('Annotation ID.'),
              status: strProp('New status.', { enum: [...ANNOTATION_STATUSES] }),
              resolution_note: strProp('Optional note.'),
            },
            ['annotation_id', 'status']
          ),
        },
      },
      ['video_path']
    ),
  },
  {
    name: 'export_annotations',
    description:
      "Export annotations to 'markdown', 'srt', 'edl' (DaVinci Resolve), 'fcpxml' (Final Cut / Premiere), 'html' (zero-dependency single-file shareable review report with embedded keyframes, status filters and 1-click Copy Agent Prompt; works offline), or 'burned_mp4'.",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        format: strProp('Target export format.', { enum: [...EXPORT_FORMATS] }),
        output_path: strProp('Optional output file path inside video parent directory (html default: <stem>.review.html).'),
        status: strProp('Optional status filter (default: all).', { enum: [...ANNOTATION_STATUSES, 'all'] }),
        compare: {
          type: 'boolean',
          description: 'html: embed BEFORE|AFTER|DIFF strips against linked parent_video / last_snapshot (default: auto when parent_video exists).',
        },
        qc: {
          type: 'boolean',
          description: 'html: run Auto-QC and include QC pills in the report header (default: false).',
        },
        no_frames: {
          type: 'boolean',
          description: 'html: skip FFmpeg keyframe embedding (text/metadata-only cards, default: false).',
        },
      },
      ['video_path', 'format']
    ),
  },
  {
    name: 'inspect_video_qc',
    description:
      'Run FFmpeg technical QC: black flashes, frozen frames, silence gaps, scene cuts, and EBU R128 loudness (LUFS / dBTP).',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        force_refresh: {
          type: 'boolean',
          description: 'Bypass QC cache (default: false).',
        },
        scene_threshold: {
          type: 'number',
          default: QC_DEFAULTS.sceneThreshold,
          description: `Scene-cut threshold [0.1..0.9] (default: ${QC_DEFAULTS.sceneThreshold}).`,
        },
        black_min_sec: {
          type: 'number',
          default: QC_DEFAULTS.blackMinSec,
          description: `Min black duration in sec (default: ${QC_DEFAULTS.blackMinSec}).`,
        },
        freeze_min_sec: {
          type: 'number',
          default: QC_DEFAULTS.freezeMinSec,
          description: `Min freeze duration in sec (default: ${QC_DEFAULTS.freezeMinSec}).`,
        },
        silence_min_sec: {
          type: 'number',
          default: QC_DEFAULTS.silenceMinSec,
          description: `Min silence gap in sec (default: ${QC_DEFAULTS.silenceMinSec}).`,
        },
      },
      ['video_path']
    ),
  },
  {
    name: 'detect_temporal_defects',
    description:
      'Deterministically detect temporal UI defects (aba_flicker, motion_stall, instant_jump), render t-1|t|t+1 proof strip PNGs, and optionally correlate with a Playwright trace.zip.',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video.'),
        trace_path: strProp('Optional absolute path to a Playwright trace.zip for causal event pinning.'),
        max_frames: {
          type: 'integer',
          minimum: 3,
          maximum: 3600,
          default: 600,
          description: 'Max frames to scan [3..3600] (default: 600).',
        },
        render_strips: {
          type: 'boolean',
          default: true,
          description: 'Render t-1|t|t+1 proof strip PNGs next to the video (default: true).',
        },
        inline_image: {
          type: 'boolean',
          default: true,
          description: 'Return rendered defect strip PNG(s) inline in the MCP response (default: true).',
        },
      },
      ['video_path']
    ),
  },
  {
    name: 'verify_video_render',
    description:
      'Run a single-call visual verification check on a rendered video: probe + temporal defect detection + optional A/B diff against previous render + optional Auto-QC + optional trace/events correlation + fail_on gate.',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to local video to verify.'),
        against_path: strProp('Optional baseline/previous video path for A/B diff.'),
        trace_path: strProp('Optional Playwright trace.zip path for causal event pinning.'),
        events_path: strProp('Optional generic events JSON path (Remotion/HyperFrames/custom timeline events).'),
        include_qc: {
          type: 'boolean',
          default: false,
          description: 'Also run Auto-QC checks (black flashes, freeze, silence, loudness).',
        },
        render_strips: {
          type: 'boolean',
          default: false,
          description: 'Render defect/diff proof strip PNGs on disk (default: false for fast token-lean MCP).',
        },
        max_frames: {
          type: 'integer',
          minimum: 3,
          maximum: 3600,
          default: 600,
          description: 'Max frames to scan [3..3600] (default: 600).',
        },
        fail_on: {
          type: 'array',
          items: { type: 'string' },
          description: 'Defect kinds, diff verdicts, or QC flags that trigger status: "fail" (e.g. ["aba_flicker", "instant_jump"]).',
        },
        inline_image: {
          type: 'boolean',
          default: false,
          description: 'Attach rendered diff/defect strip PNG(s) inline in the MCP response (default: false).',
        },
      },
      ['video_path']
    ),
  },
];

export function resolveExposedTools(spec = process.env.VIDEO_ANNOTATOR_MCP_TOOLS) {
  const clean = String(spec || '').trim().toLowerCase();
  if (!clean || clean === 'all') return TOOLS;
  if (clean === 'lean') {
    const leanSet = new Set(LEAN_TOOL_NAMES);
    return TOOLS.filter((t) => leanSet.has(t.name));
  }
  const allow = new Set(
    clean
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const filtered = TOOLS.filter((t) => allow.has(t.name));
  if (filtered.length === 0) {
    process.stderr.write(
      `[video-annotator] Warning: VIDEO_ANNOTATOR_MCP_TOOLS="${String(spec || '')}" matched 0 tools; falling back to all tools.\n`
    );
    return TOOLS;
  }
  return filtered;
}

const MAX_INLINE_IMAGE_BYTES = 1536 * 1024;
const MAX_INLINE_FRAMES = 4;

function optNum(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function formatToolErrorHint(name, message) {
  const msg = String(message || '');
  if (name === 'update_annotation_status' && /not found|unknown/i.test(msg)) {
    return 'Hint: Call list_annotations first to inspect valid annotation IDs.';
  }
  if (name === 'update_annotation_status' && /status/i.test(msg)) {
    return "Hint: Valid statuses are 'open', 'needs_review', or 'resolved'.";
  }
  if (/symbolic link/i.test(msg)) {
    return 'Hint: Pass the resolved absolute path of the regular video file rather than a symlink.';
  }
  if (/Video file not found|ENOENT/i.test(msg)) {
    return 'Hint: Verify that the absolute local video_path exists and is readable.';
  }
  if (/ffmpeg|ffprobe/i.test(msg)) {
    return 'Hint: Install FFmpeg (e.g. brew install ffmpeg / winget install Gyan.FFmpeg) or open the workbench UI to install it.';
  }
  if (/outside|confine|output_dir|output_path|escapes/i.test(msg)) {
    return "Hint: Omit output_dir/output_path to use the default sibling folder, or choose a path inside the video's parent directory.";
  }
  return '';
}

function buildToolContentBlocks(name, args, result) {
  const imageBlocks = [];
  if (
    name === 'verify_video_render' &&
    args?.inline_image === true &&
    result &&
    typeof result === 'object'
  ) {
    let usedBytes = 0;
    const tryPush = (imgPath, mimeHint) => {
      if (!imgPath || imageBlocks.length >= MAX_INLINE_FRAMES) return;
      const st = safeRegularFileStat(imgPath);
      if (!st || st.size <= 0 || usedBytes + st.size > MAX_INLINE_IMAGE_BYTES) return;
      try {
        imageBlocks.push({
          type: 'image',
          data: readFileSync(imgPath).toString('base64'),
          mimeType: mimeHint || (imgPath.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png'),
        });
        usedBytes += st.size;
      } catch {}
    };
    if (result.diff?.diff_sheet_path) {
      tryPush(result.diff.diff_sheet_path, result.diff.diff_sheet_mime_type);
    }
    const stripDefects = Array.isArray(result.defects?.defects)
      ? result.defects.defects.filter((d) => d?.strip_path)
      : [];
    for (const d of stripDefects) {
      tryPush(d.strip_path, 'image/png');
    }
  } else if (
    (name === 'inspect_video_frames' ||
      name === 'compare_videos' ||
      name === 'extract_annotation_frames' ||
      name === 'detect_temporal_defects') &&
    args?.inline_image !== false &&
    result &&
    typeof result === 'object'
  ) {
    if (name === 'detect_temporal_defects' && Array.isArray(result.defects) && result.defects.length > 0) {
      let usedBytes = 0;
      let omittedCount = 0;
      let hitBudget = false;
      const stripDefects = result.defects.filter((d) => d?.strip_path);
      const maxToInline = Math.min(stripDefects.length, MAX_INLINE_FRAMES);
      for (let i = 0; i < maxToInline; i++) {
        const imgPath = stripDefects[i].strip_path;
        const st = safeRegularFileStat(imgPath);
        if (!st || st.size <= 0) continue;
        if (usedBytes + st.size > MAX_INLINE_IMAGE_BYTES) {
          hitBudget = true;
          omittedCount += maxToInline - i;
          break;
        }
        try {
          imageBlocks.push({
            type: 'image',
            data: readFileSync(imgPath).toString('base64'),
            mimeType: 'image/png',
          });
          usedBytes += st.size;
        } catch {}
      }
      if (stripDefects.length > MAX_INLINE_FRAMES) omittedCount += stripDefects.length - MAX_INLINE_FRAMES;
      if (omittedCount > 0) {
        const reasonParts = [];
        if (stripDefects.length > MAX_INLINE_FRAMES) reasonParts.push(`capped at ${MAX_INLINE_FRAMES} inline strips`);
        if (hitBudget) reasonParts.push(`inline byte budget (${MAX_INLINE_IMAGE_BYTES} B) reached`);
        result.inline_image_omitted_reason = `inlined ${imageBlocks.length}/${stripDefects.length} strip(s) (${reasonParts.join('; ')}); read remaining strip_path files directly`;
      }
    } else if (result.contact_sheet_path || result.diff_sheet_path) {
      const imgPath = result.contact_sheet_path || result.diff_sheet_path;
      const mimeType = result.contact_sheet_path ? result.contact_sheet_mime_type : result.diff_sheet_mime_type;
      const st = safeRegularFileStat(imgPath);
      if (st && st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
        try {
          const resolvedMime = mimeType || (imgPath.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png');
          imageBlocks.push({
            type: 'image',
            data: readFileSync(imgPath).toString('base64'),
            mimeType: resolvedMime,
          });
        } catch {}
      } else if (st && st.size > MAX_INLINE_IMAGE_BYTES) {
        result.inline_image_omitted_reason = `image size (${st.size} B) exceeds inline limit (${MAX_INLINE_IMAGE_BYTES} B); read file directly at ${imgPath}`;
      }
    } else if ((result.mode === 'frames' || name === 'extract_annotation_frames') && Array.isArray(result.frames) && result.frames.length > 0) {
      let usedBytes = 0;
      let omittedCount = 0;
      let hitBudget = false;
      const maxToInline = Math.min(result.frames.length, MAX_INLINE_FRAMES);
      const tryPushImg = (imgPath) => {
        if (!imgPath) return false;
        const st = safeRegularFileStat(imgPath);
        if (!st || st.size <= 0) return false;
        if (usedBytes + st.size > MAX_INLINE_IMAGE_BYTES) return 'budget';
        try {
          const resolvedMime = imgPath.toLowerCase().endsWith('.jpg') ? 'image/jpeg' : 'image/png';
          imageBlocks.push({
            type: 'image',
            data: readFileSync(imgPath).toString('base64'),
            mimeType: resolvedMime,
          });
          usedBytes += st.size;
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < maxToInline; i++) {
        const frame = result.frames[i];
        const primaryPath =
          name === 'extract_annotation_frames'
            ? frame?.diff_path || frame?.image_path || frame?.crop_path || null
            : frame?.crop_path || frame?.image_path || null;
        const res = tryPushImg(primaryPath);
        if (res === 'budget') {
          hitBudget = true;
          omittedCount += maxToInline - i;
          break;
        }
        if (name === 'extract_annotation_frames' && result.frames.length <= 2 && frame?.crop_path && frame.crop_path !== primaryPath) {
          tryPushImg(frame.crop_path);
        }
      }
      if (result.frames.length > MAX_INLINE_FRAMES) {
        omittedCount += result.frames.length - MAX_INLINE_FRAMES;
      }
      if (omittedCount > 0) {
        const reasonParts = [];
        if (result.frames.length > MAX_INLINE_FRAMES) reasonParts.push(`capped at ${MAX_INLINE_FRAMES} inline frames`);
        if (hitBudget) reasonParts.push(`inline byte budget (${MAX_INLINE_IMAGE_BYTES} B) reached`);
        result.inline_image_omitted_reason = `inlined ${imageBlocks.length}/${result.frames.length} frame(s) (${reasonParts.join('; ')}); read remaining image_path/crop_path files directly`;
      }
    }
  }
  return [{ type: 'text', text: JSON.stringify(result) }, ...imageBlocks];
}

export class VideoAnnotatorMCP {
  constructor({ sendNotification = null } = {}) {
    this.clientInfo = {};
    this._sendNotification = typeof sendNotification === 'function' ? sendNotification : null;
    this._closeGen = 0;
    this._ownedWorkbench = null;
    this._standaloneClosers = new Set();
    this._standaloneChain = Promise.resolve();
    this._activeCalls = new Map();
  }

  _resolveClientHost() {
    const claudeEnv = detectClaudeEnv();
    const cursorEnv = detectCursorEnv();
    const ideEnv = detectIdeEnv();
    const rawHostLabel = detectHostLabel(this.clientInfo);
    const hostLabel =
      rawHostLabel === 'AI'
        ? claudeEnv.isClaude
          ? 'Claude'
          : cursorEnv.isCursor
            ? 'Cursor'
            : ideEnv.isIde
              ? ideEnv.host
              : 'AI'
        : rawHostLabel;
    return { hostLabel, claudeEnv };
  }

  async _ensureStandalone(opts) {
    const run = async () => {
      const gen = this._closeGen;
      const { hostLabel, claudeEnv } = this._resolveClientHost();
      const isCodexClient = hostLabel === 'Codex';
      const isClaudeClient = hostLabel === 'Claude';
      const clientName = String(this.clientInfo?.name || '').toLowerCase();
      const isClaudeCode = isClaudeClient && (/claude-code/i.test(clientName) || claudeEnv.isClaudeCode);
      const hostIsDesktop = isClaudeClient
        ? !isClaudeCode || claudeEnv.isClaudeDesktop
        : hostLabel === 'Cursor' || hostLabel === 'VS Code' || hostLabel === 'Windsurf'
          ? true
          : null;
      const hostTerminalApp = isClaudeCode ? claudeEnv.terminalApp : '';
      const codexEnv = isCodexClient ? detectCodexEnv() : null;
      const codexThreadId = isCodexClient
        ? codexEnv?.threadId ||
          (process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN !== '1' ? findLatestCodexSessionThreadId() : '')
        : '';
      const wb = await ensureStandaloneWorkbench({
        ...opts,
        ownerKind: 'mcp',
        persistState: false,
        ownedWorkbench: this._ownedWorkbench,
        codexThreadId,
        preferCodexBrowser: isCodexClient ? true : hostLabel === 'AI' ? null : false,
        hostHint: hostLabel,
        hostIsDesktop,
        hostTerminalApp,
      });
      if (!wb.reused && typeof wb.close === 'function') {
        if (this._closeGen !== gen) {
          try { await wb.close(); } catch {}
        } else {
          this._ownedWorkbench = wb;
          this._standaloneClosers.add(wb.close);
        }
      }
      return wb;
    };
    const next = this._standaloneChain.then(run, run);
    this._standaloneChain = next.catch(() => {});
    return next;
  }

  resolveHostMode(convId = null) {
    const envMode = String(process.env.VIDEO_ANNOTATOR_MODE || '').trim().toLowerCase();
    if (envMode === 'standalone' || envMode === 'browser') return 'standalone';
    if (envMode === 'antigravity' || envMode === 'sidecar') return 'antigravity';
    if (convId) return 'antigravity';
    const clientName = String(this.clientInfo?.name || '').toLowerCase();
    if (clientName.includes('antigravity')) return 'antigravity';
    if (/claude|codex|cursor|windsurf|opencode|cline|zed|vscode|visual studio code|copilot|goose/.test(clientName)) {
      return 'standalone';
    }
    if ((process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim()) return 'antigravity';
    return 'standalone';
  }

  async close() {
    this._closeGen++;
    for (const ctrl of this._activeCalls.values()) {
      try { ctrl.abort(); } catch {}
    }
    this._activeCalls.clear();
    try { await this._standaloneChain; } catch {}
    this._ownedWorkbench = null;
    const closers = Array.from(this._standaloneClosers);
    this._standaloneClosers.clear();
    await Promise.all(closers.map((fn) => Promise.resolve().then(() => fn()).catch(() => {})));
  }

  ok(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  error(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  async handleRequest(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return this.error(null, -32600, 'Invalid Request: expected JSON object');
    }
    const isNotification = !('id' in msg);
    const reqId = msg.id ?? null;
    if (msg.jsonrpc !== '2.0') {
      return isNotification ? null : this.error(reqId, -32600, "Invalid Request: jsonrpc must equal '2.0'");
    }
    const method = msg.method;
    if (typeof method !== 'string' || !method) {
      return isNotification ? null : this.error(reqId, -32600, 'Invalid Request: missing method string');
    }
    const params = msg.params === undefined ? {} : msg.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return isNotification ? null : this.error(reqId, -32602, 'Invalid params: expected JSON object');
    }
    if (isNotification) {
      if (method === 'notifications/cancelled' && 'requestId' in params) {
        const key = String(params.requestId);
        const ctrl = this._activeCalls.get(key);
        if (ctrl) {
          this._activeCalls.delete(key);
          try { ctrl.abort(); } catch {}
        }
      }
      return null;
    }

    if (method === 'initialize') {
      if (params.clientInfo && typeof params.clientInfo === 'object') {
        this.clientInfo = params.clientInfo;
      }
      const clientProto = params.protocolVersion;
      let negotiated = DEFAULT_PROTOCOL_VERSION;
      if (clientProto !== undefined) {
        if (typeof clientProto !== 'string' || !clientProto.trim()) {
          return this.error(reqId, -32602, 'Invalid protocolVersion: expected non-empty string');
        }
        // Per MCP spec, negotiate down to latest supported version if client requests an unrecognized/newer version
        negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(clientProto) ? clientProto : DEFAULT_PROTOCOL_VERSION;
      }
      return this.ok(reqId, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }

    if (method === 'ping') return this.ok(reqId, {});
    if (method === 'tools/list') return this.ok(reqId, { tools: resolveExposedTools() });
    if (method === 'resources/list') return this.ok(reqId, { resources: [] });

    if (method === 'tools/call') {
      const name = String(params.name || '');
      const args = params.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return this.error(reqId, -32602, 'Invalid params: tool arguments must be an object');
      }
      const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
      const convId = String(meta['antigravity.google/conversation_id'] || '').trim() || null;
      const progressToken = meta.progressToken !== undefined ? meta.progressToken : null;
      const abortCtrl = new AbortController();
      const callKey = reqId !== null ? String(reqId) : null;
      if (callKey !== null) this._activeCalls.set(callKey, abortCtrl);
      const notifyProgress =
        progressToken !== null && this._sendNotification
          ? (progress, message) => {
              this._sendNotification({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken, progress, message },
              });
            }
          : null;
      try {
        const result = await this.callTool(name, args, convId, {
          abortSignal: abortCtrl.signal,
          notifyProgress,
        });
        return this.ok(reqId, {
          content: buildToolContentBlocks(name, args, result),
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        const msg = String(err?.message || err);
        const hint = formatToolErrorHint(name, msg);
        return this.ok(reqId, {
          content: [{ type: 'text', text: hint ? `Error: ${msg}\n${hint}` : `Error: ${msg}` }],
          isError: true,
        });
      } finally {
        if (callKey !== null) this._activeCalls.delete(callKey);
      }
    }

    return this.error(reqId, -32601, `Method not found: ${method}`);
  }

  async _awaitStandaloneSubmit(
    baseResult,
    { sid = '*', relatedSids = [], timeoutSec = 600, abortSignal = null, notifyProgress = null } = {}
  ) {
    const { hostLabel: host } = this._resolveClientHost();
    const waited = await waitForSubmit({
      sid,
      relatedSids,
      host,
      timeoutMs: Math.max(1, Math.min(3500, Number(timeoutSec) || 600)) * 1000,
      signal: abortSignal,
      onProgress: notifyProgress
        ? (tick) => notifyProgress(tick, `Waiting for user to click "Send to ${host}" in Video Annotator...`)
        : null,
    });
    if (!waited.submitted) {
      return {
        ...baseResult,
        submitted: false,
        timed_out: Boolean(waited.timed_out),
        cancelled: Boolean(waited.cancelled),
      };
    }
    const submittedVideo = waited.video_path || baseResult.video_path || null;
    const submittedSid = waited.sid || baseResult.session_id || null;
    let openAnnotations = [];
    let annotationsPath = baseResult.annotations_path || null;
    if (submittedVideo) {
      try {
        const meta = await probeVideo(submittedVideo);
        const store = new AnnotationStore(meta.path, meta.fps || 30);
        annotationsPath = store.path;
        openAnnotations = store.listSync('open');
      } catch {}
    }
    // Suppress immediate duplicate UserPromptSubmit hook injection in Claude Code when MCP already delivered these open notes.
    if (host === 'Claude' && submittedSid && openAnnotations.length > 0) {
      try {
        const dataDir = resolveDataDir();
        const fp = computeOpenFingerprint(submittedSid, openAnnotations);
        await recordHookDelivered(`mcp_claude:${submittedSid}`, fp, dataDir);
        const claudeSessionId = String(process.env.CLAUDE_SESSION_ID || '').trim();
        if (claudeSessionId) {
          await recordHookDelivered(`claude:${claudeSessionId}`, fp, dataDir);
        }
      } catch {}
    }
    const hasExtractTool = resolveExposedTools().some((t) => t.name === 'extract_annotation_frames');
    const inspectStep = hasExtractTool
      ? 'Immediately call `extract_annotation_frames` to inspect the exact frames/crops/filmstrips, apply the requested edits, self-verify with `compare_with_previous=true`,'
      : 'Immediately call `inspect_video_frames` with the annotated `timestamps` (and `crop_box` when present) to inspect the exact frames at 1:1 native pixels, apply the requested edits, self-verify with `compare_videos`,';
    return {
      ...baseResult,
      session_id: submittedSid,
      shared_session_id: submittedSid || baseResult.shared_session_id || null,
      video_path: submittedVideo,
      annotations_path: annotationsPath,
      submitted: true,
      submitted_at: waited.submitted_at,
      approved: openAnnotations.length === 0,
      open_count: openAnnotations.length,
      open_annotations: openAnnotations,
      next_action:
        openAnnotations.length > 0
          ? `User clicked Send to ${host} with ${openAnnotations.length} open annotation(s) on \`${submittedVideo}\`. ${inspectStep} mark fixed items \`needs_review\` via \`update_annotation_status\`, and call \`open_video_annotator\` with the updated video (and \`parent_video_path\` if a new revision file was rendered) for user A/B acceptance.`
          : `User clicked Finish Review / Approve on \`${submittedVideo}\` with 0 open annotations. Summarize that the review is approved and do not call \`open_video_annotator\` again unless the user asks for another review.`,
    };
  }

  async callTool(name, args, convId = null, ctx = {}) {
    if (name === 'open_video_annotator') {
      const hostMode = this.resolveHostMode(convId);
      const openBrowser = args.open_browser !== false;
      const shouldWait =
        hostMode === 'standalone' &&
        (args.wait_for_submit !== undefined
          ? Boolean(args.wait_for_submit)
          : openBrowser && process.env.VIDEO_ANNOTATOR_NO_OPEN !== '1');
      const reg = new SharedSessionRegistry();
      let videoPath = args.video_path;
      if (!videoPath) {
        const latest = reg.getSessionSync(null);
        if (!latest) {
          if (hostMode === 'standalone') {
            const wb = await this._ensureStandalone({
              workspaceRoots: [process.cwd()],
              openBrowser,
            });
            const emptyResult = {
              mode: 'standalone',
              workbench_url: wb.url,
              browser_opened: wb.browserOpened,
              tab_already_open: Boolean(wb.tabAlreadyOpen),
              session_id: null,
              video: null,
              existing_annotation_count: 0,
            };
            if (shouldWait) {
              return await this._awaitStandaloneSubmit(emptyResult, {
                sid: '*',
                timeoutSec: args.wait_timeout_sec,
                abortSignal: ctx.abortSignal,
                notifyProgress: ctx.notifyProgress,
              });
            }
            return emptyResult;
          }
          return {
            mode: 'antigravity',
            sidecar_url: 'sidecar://video-annotator/workbench/',
            session_id: null,
            video: null,
            existing_annotation_count: 0,
          };
        }
        videoPath = latest.video_path;
      }
      const entry = await reg.registerVideo(videoPath, { conversationId: convId });
      const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30);
      let parentSessionId = null;
      let parentVideoResolved = null;
      if (args.parent_video_path && String(args.parent_video_path).trim()) {
        const parentEntry = await reg.registerVideo(String(args.parent_video_path).trim(), { forCompare: true });
        if (parentEntry.video_path !== entry.video_path) {
          parentSessionId = parentEntry.session_id;
          parentVideoResolved = parentEntry.video_path;
          await store.setParentVideo(parentEntry.video_path);
        }
      }
      const doc = store.loadDocumentSync();
      const baseResult = {
        mode: hostMode,
        session_id: entry.session_id,
        shared_session_id: entry.session_id,
        video_path: entry.video_path,
        video: entry.meta,
        parent_video_path: parentVideoResolved || doc.parent_video || null,
        parent_session_id: parentSessionId,
        annotations_path: store.path,
        existing_annotation_count: doc.annotations.length,
      };
      if (hostMode === 'standalone') {
        const wb = await this._ensureStandalone({
          sessionId: entry.session_id,
          workspaceRoots: [dirname(entry.video_path), process.cwd()],
          openBrowser,
        });
        const standaloneResult = {
          ...baseResult,
          workbench_url: wb.url,
          browser_opened: wb.browserOpened,
          tab_already_open: Boolean(wb.tabAlreadyOpen),
        };
        if (shouldWait) {
          return await this._awaitStandaloneSubmit(standaloneResult, {
            sid: entry.session_id,
            relatedSids: parentSessionId ? [parentSessionId] : [],
            timeoutSec: args.wait_timeout_sec,
            abortSignal: ctx.abortSignal,
            notifyProgress: ctx.notifyProgress,
          });
        }
        return standaloneResult;
      }
      return {
        ...baseResult,
        sidecar_url: 'sidecar://video-annotator/workbench/',
      };
    }

    if (name === 'list_annotations') {
      if (!args.video_path) throw new Error('video_path is required');
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      await capturePreRenderSnapshot(meta.path, store, { forceRefresh: false });
      const items = store.listSync(args.status || null);
      return {
        video: meta,
        annotations_path: store.path,
        count: items.length,
        annotations: items,
      };
    }

    if (name === 'extract_annotation_frames') {
      if (!args.video_path) throw new Error('video_path is required');
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      await capturePreRenderSnapshot(meta.path, store, { forceRefresh: false });
      const doc = store.loadDocumentSync();
      const ids = Array.isArray(args.annotation_ids) ? args.annotation_ids : null;
      const status = args.status || 'open';
      let items = ids || status === 'all' ? doc.annotations : doc.annotations.filter((a) => a.status === status);
      let refVideo = null;
      if (args.reference_video_path) {
        const refMeta = await probeVideo(args.reference_video_path);
        refVideo = refMeta.path;
      } else if (args.compare_with_previous) {
        const cand = doc.parent_video || doc.last_snapshot?.path || null;
        if (cand && safeRegularFileStat(cand)) refVideo = cand;
      }
      let annotationsSource = null;
      if (items.length === 0 && refVideo && refVideo !== meta.path) {
        const refDoc = new AnnotationStore(refVideo, meta.fps).loadDocumentSync();
        let refItems = ids || status === 'all' ? refDoc.annotations : refDoc.annotations.filter((a) => a.status === status);
        if (refItems.length === 0 && !ids && !args.status) {
          refItems = refDoc.annotations.filter((a) => a.status === 'needs_review');
        }
        if (refItems.length > 0) {
          items = refItems;
          annotationsSource = refVideo;
        }
      }
      const frames = await extractAnnotationFrames(meta, items, {
        outputDir: args.output_dir || null,
        annotationIds: ids,
        allowExternalOutput: false,
        referenceVideoPath: refVideo,
        timeOffsetSec: optNum(args.time_offset_sec, 0),
        maxWidth: optNum(args.max_width, VISION_DEFAULTS.maxWidth),
      });
      return {
        video: meta.name,
        extracted_count: frames.length,
        ...(refVideo ? { compared_against: refVideo } : {}),
        ...(annotationsSource ? { annotations_source: annotationsSource } : {}),
        frames,
      };
    }

    if (name === 'update_annotation_status') {
      if (!args.video_path) throw new Error('video_path is required');
      const batchList = Array.isArray(args.updates) && args.updates.length > 0
        ? args.updates
        : args.annotation_id && args.status
          ? [{ annotation_id: args.annotation_id, status: args.status, resolution_note: args.resolution_note ?? '' }]
          : null;
      if (!batchList) {
        throw new Error('Provide either annotation_id + status or a non-empty updates[] array');
      }
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      const updatedList = await store.updateStatusBatch(batchList);
      if (store.listSync('open').length === 0) {
        const reg = new SharedSessionRegistry();
        for (const s of reg.listSessionsSync().sessions) {
          if (s.video_path === meta.path && s.session_id) {
            await clearHookDeliveredForSession(s.session_id, resolveDataDir());
          }
        }
      }
      return Array.isArray(args.updates) && args.updates.length > 0
        ? { ok: true, annotations_path: store.path, updated_count: updatedList.length, annotations: updatedList }
        : { ok: true, annotations_path: store.path, annotation: updatedList[0] };
    }

    if (name === 'export_annotations') {
      if (!args.video_path || !args.format) {
        throw new Error('video_path and format are required');
      }
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      const fmtArg = String(args.format);
      const isHtml = ['html', 'htm'].includes(fmtArg.trim().toLowerCase());
      const doc = store.loadDocumentSync();
      const statusFilter = args.status && args.status !== 'all' ? String(args.status) : null;
      if (statusFilter && !ANNOTATION_STATUSES.includes(statusFilter)) {
        throw new Error(`Invalid status ${args.status}. Expected: ${ANNOTATION_STATUSES.join(', ')}, all.`);
      }
      const items = statusFilter ? doc.annotations.filter((a) => a.status === statusFilter) : doc.annotations;
      const extra = {};
      if (isHtml) {
        if (args.no_frames) extra.embedFrames = false;
        if (args.compare !== false) {
          const cand = args.compare ? doc.parent_video || doc.last_snapshot?.path || null : doc.parent_video || null;
          if (cand && safeRegularFileStat(cand)) extra.referenceVideoPath = cand;
        }
        if (args.qc) {
          try {
            extra.qcReport = await analyzeVideoQC(meta.path, { forceRefresh: false });
          } catch {}
        }
      }
      return await exportAnnotations(meta, items, fmtArg, {
        outputPath: args.output_path || null,
        allowExternalOutput: false,
        ...extra,
      });
    }

    if (name === 'detect_temporal_defects') {
      if (!args.video_path) {
        throw new Error('video_path is required');
      }
      const result = await detectTemporalDefects(args.video_path, {
        ...(args.max_frames !== undefined ? { maxFrames: optNum(args.max_frames, 600) } : {}),
        renderStrips: args.render_strips !== false,
        allowExternalOutput: false,
      });
      if (args.trace_path) {
        const traceData = parsePlaywrightTrace(resolve(String(args.trace_path)));
        result.trace_path = traceData.trace_path;
        result.trace_anchor_kind = traceData.anchor_kind;
        result.defects = result.defects.map((d) => ({
          ...d,
          causal_context: correlateEventsWithTime(traceData, d.time),
        }));
      }
      return result;
    }

    if (name === 'verify_video_render') {
      if (!args.video_path) {
        throw new Error('video_path is required');
      }
      return await runVisualCheck(args.video_path, {
        ...(args.against_path ? { againstPath: String(args.against_path) } : {}),
        ...(args.trace_path ? { tracePath: String(args.trace_path) } : {}),
        ...(args.events_path ? { eventsPath: String(args.events_path) } : {}),
        includeQc: Boolean(args.include_qc),
        renderStrips: Boolean(args.render_strips),
        ...(args.max_frames !== undefined ? { maxFrames: optNum(args.max_frames, 600) } : {}),
        ...(Array.isArray(args.fail_on) ? { failOn: args.fail_on.map(String) } : {}),
      });
    }

    if (name === 'inspect_video_frames') {
      if (!args.video_path) {
        throw new Error('video_path is required');
      }
      return await inspectVideoFrames(args.video_path, {
        count: optNum(args.count, VISION_DEFAULTS.sampleCount),
        strategy: args.strategy || VISION_DEFAULTS.strategy,
        startSec: optNum(args.start_sec, null),
        endSec: optNum(args.end_sec, null),
        timestamps: Array.isArray(args.timestamps) ? args.timestamps : null,
        frames: Array.isArray(args.frames) ? args.frames : null,
        mode: args.mode || null,
        cropBox: args.crop_box || null,
        maxWidth: optNum(args.max_width, VISION_DEFAULTS.maxWidth),
        includeSubtitles: args.include_subtitles !== false,
        includeTranscript: Boolean(args.include_transcript),
        outputDir: args.output_dir || null,
        allowExternalOutput: false,
      });
    }

    if (name === 'compare_videos') {
      if (!args.before_video_path || !args.after_video_path) {
        throw new Error('before_video_path and after_video_path are required');
      }
      return await compareVideos(args.before_video_path, args.after_video_path, {
        topK: optNum(args.top_k, VISION_DEFAULTS.diffTopK),
        timeOffsetSec: optNum(args.time_offset_sec, null),
        autoRetime: args.auto_retime != null ? Boolean(args.auto_retime) : null,
        startSec: optNum(args.start_sec, null),
        endSec: optNum(args.end_sec, null),
        timestamps: Array.isArray(args.timestamps) ? args.timestamps : null,
        roiBox: args.roi_box || null,
        pixelThreshold: optNum(args.pixel_threshold, VISION_DEFAULTS.pixelThreshold),
        maxWidth: optNum(args.max_width, VISION_DEFAULTS.maxWidth),
        outputDir: args.output_dir || null,
        allowExternalOutput: false,
      });
    }

    if (name === 'inspect_video_qc') {
      if (!args.video_path) {
        throw new Error('video_path is required');
      }
      return await analyzeVideoQC(args.video_path, {
        forceRefresh: Boolean(args.force_refresh),
        sceneThreshold: args.scene_threshold,
        blackMinSec: args.black_min_sec,
        freezeMinSec: args.freeze_min_sec,
        silenceMinSec: args.silence_min_sec,
      });
    }

    throw new Error(`Unknown tool: ${name}. Valid tools: ${TOOLS.map((t) => t.name).join(', ')}`);
  }
}

function writeMessage(outStream, msg, useNdjson) {
  const payload = Buffer.from(JSON.stringify(msg), 'utf-8');
  if (useNdjson) {
    outStream.write(Buffer.concat([payload, Buffer.from('\n')]));
  } else {
    const hdr = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'utf-8');
    outStream.write(Buffer.concat([hdr, payload]));
  }
}

export function startStdioServer(inStream = process.stdin, outStream = process.stdout) {
  let lastUseNdjson = true;
  const mcp = new VideoAnnotatorMCP({
    sendNotification: (notif) => {
      try {
        writeMessage(outStream, notif, lastUseNdjson);
      } catch {}
    },
  });
  let buf = Buffer.alloc(0);

  // Dispatch parsed JSON-RPC requests concurrently so slow exports never block ping/tools/list
  const inFlight = new Set();
  const dispatch = (parsed, useNdjson) => {
    lastUseNdjson = useNdjson;
    const p = mcp.handleRequest(parsed).then(
      (resp) => {
        if (resp !== null) writeMessage(outStream, resp, useNdjson);
      },
      (err) => {
        const reqId = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
        writeMessage(outStream, mcp.error(reqId, -32603, String(err?.message || err)), useNdjson);
      }
    );
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  };

  const pump = () => {
    while (buf.length > 0) {
      let wsIdx = 0;
      while (wsIdx < buf.length && (buf[wsIdx] === 0x0a || buf[wsIdx] === 0x0d || buf[wsIdx] === 0x20 || buf[wsIdx] === 0x09)) {
        wsIdx++;
      }
      if (wsIdx > 0) buf = buf.subarray(wsIdx);
      if (buf.length === 0) break;

      // Detect RFC 822 Content-Length header block vs NDJSON line
      const firstByte = buf[0];
      if (firstByte !== 0x7b /* { */ && firstByte !== 0x5b /* [ */) {
        const crlfSep = buf.indexOf('\r\n\r\n');
        const lfSep = buf.indexOf('\n\n');
        let sepIdx = -1;
        let sepLen = 0;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          sepIdx = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          sepIdx = lfSep;
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buf.length > 65536) {
            buf = Buffer.alloc(0);
            writeMessage(outStream, mcp.error(null, -32700, 'Header block too large'), false);
          }
          break;
        }
        const headerText = buf.subarray(0, sepIdx).toString('utf-8');
        const headers = {};
        for (const line of headerText.split(/\r?\n/)) {
          const colon = line.indexOf(':');
          if (colon !== -1) {
            headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        if (!('content-length' in headers)) {
          const nl = buf.indexOf(0x0a);
          buf = nl === -1 ? Buffer.alloc(0) : buf.subarray(nl + 1);
          writeMessage(outStream, mcp.error(null, -32700, 'Parse error'), true);
          continue;
        }
        const len = parseInt(headers['content-length'], 10);
        if (!Number.isFinite(len) || len < 0 || len > MAX_MESSAGE_BYTES) {
          const totalSkip = sepIdx + sepLen + (Number.isFinite(len) && len > 0 ? len : 0);
          buf = totalSkip <= buf.length ? buf.subarray(totalSkip) : Buffer.alloc(0);
          writeMessage(outStream, mcp.error(null, -32600, `Content-Length out of bounds (max ${MAX_MESSAGE_BYTES})`), false);
          continue;
        }
        if (buf.length < sepIdx + sepLen + len) {
          break;
        }
        const bodyBuf = buf.subarray(sepIdx + sepLen, sepIdx + sepLen + len);
        buf = buf.subarray(sepIdx + sepLen + len);
        let parsed;
        try {
          parsed = JSON.parse(bodyBuf.toString('utf-8'));
        } catch (err) {
          writeMessage(outStream, mcp.error(null, -32700, `Parse error: ${err.message}`), false);
          continue;
        }
        dispatch(parsed, false);
        continue;
      }

      // NDJSON line framing
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buf.length > MAX_MESSAGE_BYTES) {
          buf = Buffer.alloc(0);
          writeMessage(outStream, mcp.error(null, -32600, `Message exceeds ${MAX_MESSAGE_BYTES} byte limit`), true);
        }
        break;
      }
      const lineBuf = buf.subarray(0, nlIdx);
      buf = buf.subarray(nlIdx + 1);
      if (lineBuf.length > MAX_MESSAGE_BYTES) {
        writeMessage(outStream, mcp.error(null, -32600, `Message exceeds ${MAX_MESSAGE_BYTES} byte limit`), true);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(lineBuf.toString('utf-8').trim());
      } catch (err) {
        writeMessage(outStream, mcp.error(null, -32700, `Parse error: ${err.message}`), true);
        continue;
      }
      dispatch(parsed, true);
    }
  };

  inStream.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    pump();
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    Promise.allSettled(Array.from(inFlight))
      .then(() => mcp.close())
      .catch(() => {});
  };
  inStream.once('end', shutdown);
  inStream.once('close', shutdown);
  if (inStream === process.stdin) {
    const onSignal = () => {
      mcp.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }
  return mcp;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startStdioServer();
}
