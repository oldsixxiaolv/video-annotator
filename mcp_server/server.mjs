#!/usr/bin/env node
/**
 * Zero-dependency pure Node.js stdio MCP server for Antigravity Video Annotator.
 * Supports both NDJSON and RFC 822 Content-Length framing over binary pipes.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exportAnnotations, extractAnnotationFrames } from '../lib/exporter.mjs';
import { safeRegularFileStat } from '../lib/fs_atomic.mjs';
import { probeVideo } from '../lib/probe.mjs';
import {
  capturePreRenderSnapshot,
  clearHookDeliveredForSession,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { AnnotationStore } from '../lib/store.mjs';
import { applyUpdate, checkForUpdate } from '../lib/updater.mjs';

const PKG_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf-8')
).version;

export const SERVER_NAME = 'video-annotator';
export const SERVER_VERSION = PKG_VERSION;
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB cap

const strProp = (description, extra = {}) => ({ type: 'string', ...extra, description });
const objSchema = (properties, required) => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export const TOOLS = [
  {
    name: 'open_video_annotator',
    description:
      'Optional helper to pre-load a specific local video into the right-pane Video Annotator Sidecar when the user explicitly names a video in chat or when opening a newly rendered revision (v2) derived from an annotated source video (v1).',
    inputSchema: objSchema({
      video_path: strProp('Absolute path to a local video file (.mp4, .mov, .webm, .mkv, etc.).'),
      parent_video_path: strProp(
        'Optional path to the previous annotated video version (e.g. v1.mp4) when video_path is a newly rendered revision (v2.mp4), enabling automatic side-by-side A/B acceptance review.'
      ),
    }),
  },
  {
    name: 'list_annotations',
    description:
      "Read structured frame-accurate annotations saved for a local video. Optionally filter by status ('open', 'needs_review', or 'resolved').",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the annotated local video file.'),
        status: strProp('Optional status filter.', { enum: ['open', 'needs_review', 'resolved'] }),
      },
      ['video_path']
    ),
  },
  {
    name: 'extract_annotation_frames',
    description:
      'Extract exact keyframe PNGs (with red boxes/arrows, plus automatic 1:1 un-tinted crop_path for boxes, 4-frame filmstrip_path for time spans, and optional BEFORE|AFTER|DIFF diff_path when compare_with_previous=true) so the agent can visually inspect or self-verify edits via read_file.',
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        annotation_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of annotation IDs to extract; omit to extract open annotations.',
        },
        status: strProp("Which annotations to extract when annotation_ids is omitted (default: 'open').", {
          enum: ['open', 'needs_review', 'resolved', 'all'],
        }),
        output_dir: strProp("Optional directory path inside the video's parent directory to save PNG frames."),
        compare_with_previous: {
          type: 'boolean',
          description: 'Set true after re-rendering to also generate a BEFORE|AFTER|DIFF strip (diff_path) against parent_video or the pre-render snapshot.',
        },
        reference_video_path: strProp('Optional explicit previous video path for diff_path generation.'),
        time_offset_sec: {
          type: 'number',
          description: 'Optional time shift (new_time - old_time in seconds) when trims shifted timestamps between revisions.',
        },
      },
      ['video_path']
    ),
  },
  {
    name: 'update_annotation_status',
    description:
      "Update one or multiple video annotations' status ('needs_review' when AI finishes an edit and awaits user verification, 'resolved' when verified/approved, or 'open' to reopen). Pass either annotation_id+status or updates[] for atomic batch update.",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        annotation_id: strProp('ID of a single annotation to update (omit when using updates[]).'),
        status: strProp("New status for single update: prefer 'needs_review' after applying an edit.", {
          enum: ['open', 'needs_review', 'resolved'],
        }),
        resolution_note: strProp('Optional note summarizing what was fixed or decided.'),
        updates: {
          type: 'array',
          description: 'Optional batch list of { annotation_id, status, resolution_note } updates applied atomically in 1 call.',
          items: objSchema(
            {
              annotation_id: strProp('Annotation ID.'),
              status: strProp('New status.', { enum: ['open', 'needs_review', 'resolved'] }),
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
      "Export a video's annotations to 'markdown', 'srt', or 'burned_mp4' (review MP4 with red boxes, directional arrows, and matching SRT).",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        format: strProp('Target export format.', { enum: ['markdown', 'srt', 'burned_mp4'] }),
        output_path: strProp("Optional explicit output file path inside the video's parent directory."),
      },
      ['video_path', 'format']
    ),
  },
  {
    name: 'check_for_updates',
    description:
      'Check if a newer Video Annotator release is available on GitHub Releases (uses 6h cache unless force=true).',
    inputSchema: objSchema({
      force: { type: 'boolean', description: 'Bypass the 6-hour cache and check immediately.' },
    }),
  },
  {
    name: 'apply_update',
    description:
      'Download, SHA-256 verify, and atomically install the latest Video Annotator release (or rollback=true to restore the previous backup). Only call when the user explicitly requests an update or rollback.',
    inputSchema: objSchema({
      rollback: { type: 'boolean', description: 'Set true to roll back to the previous backed-up version.' },
    }),
  },
];

export class VideoAnnotatorMCP {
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
    if (isNotification) return null;

    if (method === 'initialize') {
      const clientProto = params.protocolVersion;
      let negotiated = DEFAULT_PROTOCOL_VERSION;
      if (clientProto !== undefined) {
        if (typeof clientProto !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.has(clientProto)) {
          return this.error(
            reqId,
            -32602,
            `Unsupported protocolVersion '${clientProto}'. Supported: ${Array.from(SUPPORTED_PROTOCOL_VERSIONS).join(', ')}`
          );
        }
        negotiated = clientProto;
      }
      return this.ok(reqId, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }

    if (method === 'ping') return this.ok(reqId, {});
    if (method === 'tools/list') return this.ok(reqId, { tools: TOOLS });
    if (method === 'resources/list') return this.ok(reqId, { resources: [] });

    if (method === 'tools/call') {
      const name = String(params.name || '');
      const args = params.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return this.error(reqId, -32602, 'Invalid params: tool arguments must be an object');
      }
      const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
      const convId = String(meta['antigravity.google/conversation_id'] || '').trim() || null;
      try {
        const result = await this.callTool(name, args, convId);
        return this.ok(reqId, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        return this.ok(reqId, {
          content: [{ type: 'text', text: `Error: ${err?.message || err}` }],
          isError: true,
        });
      }
    }

    return this.error(reqId, -32601, `Method not found: ${method}`);
  }

  async callTool(name, args, convId = null) {
    if (name === 'open_video_annotator') {
      const reg = new SharedSessionRegistry();
      let videoPath = args.video_path;
      if (!videoPath) {
        const latest = reg.getSessionSync(null);
        if (!latest) {
          return {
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
      return {
        sidecar_url: 'sidecar://video-annotator/workbench/',
        session_id: entry.session_id,
        shared_session_id: entry.session_id,
        video_path: entry.video_path,
        video: entry.meta,
        parent_video_path: parentVideoResolved || doc.parent_video || null,
        parent_session_id: parentSessionId,
        annotations_path: store.path,
        existing_annotation_count: doc.annotations.length,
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
      const items = ids || status === 'all' ? doc.annotations : doc.annotations.filter((a) => a.status === status);
      let refVideo = null;
      if (args.reference_video_path) {
        const refMeta = await probeVideo(args.reference_video_path);
        refVideo = refMeta.path;
      } else if (args.compare_with_previous) {
        const cand = doc.parent_video || doc.last_snapshot?.path || null;
        if (cand && safeRegularFileStat(cand)) refVideo = cand;
      }
      const frames = await extractAnnotationFrames(meta, items, {
        outputDir: args.output_dir || null,
        annotationIds: ids,
        allowExternalOutput: false,
        referenceVideoPath: refVideo,
        timeOffsetSec: Number(args.time_offset_sec) || 0,
      });
      return {
        video: meta.name,
        extracted_count: frames.length,
        ...(refVideo ? { compared_against: refVideo } : {}),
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
      return Array.isArray(args.updates)
        ? { ok: true, annotations_path: store.path, updated_count: updatedList.length, annotations: updatedList }
        : { ok: true, annotations_path: store.path, annotation: updatedList[0] };
    }

    if (name === 'export_annotations') {
      if (!args.video_path || !args.format) {
        throw new Error('video_path and format are required');
      }
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      return await exportAnnotations(meta, store.listSync(), String(args.format), {
        outputPath: args.output_path || null,
        allowExternalOutput: false,
      });
    }

    if (name === 'check_for_updates') {
      return await checkForUpdate({ force: Boolean(args.force) });
    }

    if (name === 'apply_update') {
      const res = await applyUpdate({ rollback: Boolean(args.rollback) });
      return {
        ...res,
        next_step: res.ok && res.needs_restart
          ? 'Reopen the Video Annotator right pane (or reload Antigravity window for MCP) to activate the new version.'
          : undefined,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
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
  const mcp = new VideoAnnotatorMCP();
  let buf = Buffer.alloc(0);

  // Dispatch parsed JSON-RPC requests concurrently so slow exports never block ping/tools/list
  const dispatch = (parsed, useNdjson) => {
    mcp.handleRequest(parsed).then(
      (resp) => {
        if (resp !== null) writeMessage(outStream, resp, useNdjson);
      },
      (err) => {
        const reqId = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
        writeMessage(outStream, mcp.error(reqId, -32603, String(err?.message || err)), useNdjson);
      }
    );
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startStdioServer();
}
