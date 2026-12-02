#!/usr/bin/env node
/**
 * Zero-dependency pure Node.js stdio MCP server for Antigravity Video Annotator.
 * Supports both NDJSON and RFC 822 Content-Length framing over binary pipes.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportAnnotations, extractAnnotationFrames } from '../lib/exporter.mjs';
import { probeVideo } from '../lib/probe.mjs';
import {
  clearHookDeliveredForSession,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { AnnotationStore } from '../lib/store.mjs';

export const SERVER_NAME = 'video-annotator';
export const SERVER_VERSION = '0.5.1';
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB cap

export const TOOLS = [
  {
    name: 'open_video_annotator',
    description:
      'Optional helper to pre-load a specific local video into the right-pane Video Annotator Sidecar when the user explicitly names a video in chat. Normally the user opens Plugins > Video Annotator directly in the right pane and selects any video themselves.',
    inputSchema: {
      type: 'object',
      properties: {
        video_path: {
          type: 'string',
          description: 'Absolute path to a local video file (.mp4, .mov, .webm, etc.).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_annotations',
    description:
      "Read structured frame-accurate annotations saved for a local video. Optionally filter by status ('open' or 'resolved').",
    inputSchema: {
      type: 'object',
      properties: {
        video_path: {
          type: 'string',
          description: 'Absolute path to the annotated local video file.',
        },
        status: {
          type: 'string',
          enum: ['open', 'resolved'],
          description: 'Optional status filter.',
        },
      },
      required: ['video_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'extract_annotation_frames',
    description:
      'Extract exact keyframe PNGs (with red bounding boxes and directional arrows drawn when present, where arrow=(x1,y1)->(x2,y2) points from tail to target tip) for the video annotations so the agent can visually inspect each marked region via read_file.',
    inputSchema: {
      type: 'object',
      properties: {
        video_path: {
          type: 'string',
          description: 'Absolute path to the local video file.',
        },
        annotation_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of annotation IDs to extract; omit to extract open annotations.',
        },
        status: {
          type: 'string',
          enum: ['open', 'resolved', 'all'],
          description: "Which annotations to extract when annotation_ids is omitted (default: 'open').",
        },
        output_dir: {
          type: 'string',
          description: "Optional directory path inside the video's parent directory to save PNG frames.",
        },
      },
      required: ['video_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_annotation_status',
    description: "Mark a specific video annotation as 'resolved' or 'open' and optionally attach a resolution note.",
    inputSchema: {
      type: 'object',
      properties: {
        video_path: {
          type: 'string',
          description: 'Absolute path to the local video file.',
        },
        annotation_id: {
          type: 'string',
          description: 'ID of the annotation to update.',
        },
        status: {
          type: 'string',
          enum: ['open', 'resolved'],
          description: 'New annotation status.',
        },
        resolution_note: {
          type: 'string',
          description: 'Optional note summarizing what was fixed or decided.',
        },
      },
      required: ['video_path', 'annotation_id', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'export_annotations',
    description:
      "Export a video's annotations to 'markdown', 'srt', or 'burned_mp4' (review MP4 with red boxes, directional arrows, and matching SRT).",
    inputSchema: {
      type: 'object',
      properties: {
        video_path: {
          type: 'string',
          description: 'Absolute path to the local video file.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'srt', 'burned_mp4'],
          description: 'Target export format.',
        },
        output_path: {
          type: 'string',
          description: "Optional explicit output file path inside the video's parent directory.",
        },
      },
      required: ['video_path', 'format'],
      additionalProperties: false,
    },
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
      const existing = store.listSync();
      return {
        sidecar_url: 'sidecar://video-annotator/workbench/',
        session_id: entry.session_id,
        shared_session_id: entry.session_id,
        video_path: entry.video_path,
        video: entry.meta,
        annotations_path: store.path,
        existing_annotation_count: existing.length,
      };
    }

    if (name === 'list_annotations') {
      if (!args.video_path) throw new Error('video_path is required');
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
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
      const ids = Array.isArray(args.annotation_ids) ? args.annotation_ids : null;
      const status = args.status || 'open';
      const items = ids || status === 'all' ? store.listSync() : store.listSync(status);
      const frames = await extractAnnotationFrames(meta, items, {
        outputDir: args.output_dir || null,
        annotationIds: ids,
        allowExternalOutput: false,
      });
      return {
        video: meta.name,
        extracted_count: frames.length,
        frames,
      };
    }

    if (name === 'update_annotation_status') {
      if (!args.video_path || !args.annotation_id || !args.status) {
        throw new Error('video_path, annotation_id, and status are required');
      }
      const meta = await probeVideo(args.video_path);
      const store = new AnnotationStore(meta.path, meta.fps);
      const updated = await store.updateStatus(
        String(args.annotation_id),
        String(args.status),
        args.resolution_note ?? ''
      );
      if (String(args.status) === 'resolved' && store.listSync('open').length === 0) {
        const reg = new SharedSessionRegistry();
        for (const s of reg.listSessionsSync().sessions) {
          if (s.video_path === meta.path && s.session_id) {
            await clearHookDeliveredForSession(s.session_id, resolveDataDir());
          }
        }
      }
      return {
        ok: true,
        annotations_path: store.path,
        annotation: updated,
      };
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
  let processing = false;

  const pump = async () => {
    if (processing) return;
    processing = true;
    try {
      while (buf.length > 0) {
        // Skip leading CR/LF whitespace between frames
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
            // Malformed unframed line — consume up to newline and report parse error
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
            break; // Wait for full payload bytes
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
          const resp = await mcp.handleRequest(parsed);
          if (resp !== null) writeMessage(outStream, resp, false);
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
        const resp = await mcp.handleRequest(parsed);
        if (resp !== null) writeMessage(outStream, resp, true);
      }
    } finally {
      processing = false;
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
