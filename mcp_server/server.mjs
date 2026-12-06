#!/usr/bin/env node
/**
 * Zero-dependency pure Node.js stdio MCP server for Antigravity Video Annotator.
 * Supports both NDJSON and RFC 822 Content-Length framing over binary pipes.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportAnnotations, extractAnnotationFrames } from '../lib/exporter.mjs';
import { probeVideo } from '../lib/probe.mjs';
import {
  clearHookDeliveredForSession,
  resolveDataDir,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import { AnnotationStore } from '../lib/store.mjs';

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
      'Optional helper to pre-load a specific local video into the right-pane Video Annotator Sidecar when the user explicitly names a video in chat. Normally the user opens Plugins > Video Annotator directly in the right pane and selects any video themselves.',
    inputSchema: objSchema({
      video_path: strProp('Absolute path to a local video file (.mp4, .mov, .webm, etc.).'),
    }),
  },
  {
    name: 'list_annotations',
    description:
      "Read structured frame-accurate annotations saved for a local video. Optionally filter by status ('open' or 'resolved').",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the annotated local video file.'),
        status: strProp('Optional status filter.', { enum: ['open', 'resolved'] }),
      },
      ['video_path']
    ),
  },
  {
    name: 'extract_annotation_frames',
    description:
      'Extract one PNG per video annotation (with red bounding boxes and directional arrows drawn when present, where arrow=(x1,y1)->(x2,y2) points from tail to target tip) so the agent can visually inspect each marked region via read_file. ' +
      "Each returned frame carries frame_source: 'exact' (located from the file's real frame timestamps), 'fps_grid' (looked up on the average frame-rate grid, which on a variable-frame-rate file can be a neighbouring picture — treat the box position as approximate), 'last' (the picture at the annotation's time could not be extracted — a failed decode, a timeout or a crash, which on a file whose packet scan produced no list can happen anywhere in the file — and a frame from the last 0.1 s of the file was substituted instead) or 'past_end' (the annotation's time lies past the end of the file; the picture is the end of the video, not the annotated one).",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        annotation_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of annotation IDs to extract; omit to extract open annotations.',
        },
        status: strProp("Which annotations to extract when annotation_ids is omitted (default: 'open').", {
          enum: ['open', 'resolved', 'all'],
        }),
        output_dir: strProp("Optional directory path inside the video's parent directory to save PNG frames."),
      },
      ['video_path']
    ),
  },
  {
    name: 'update_annotation_status',
    description: "Mark a specific video annotation as 'resolved' or 'open' and optionally attach a resolution note.",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        annotation_id: strProp('ID of the annotation to update.'),
        status: strProp('New annotation status.', { enum: ['open', 'resolved'] }),
        resolution_note: strProp(
          'Optional note summarizing what was fixed or decided. Omit to keep the note already stored for this annotation; pass an empty string to clear it.'
        ),
      },
      ['video_path', 'annotation_id', 'status']
    ),
  },
  {
    name: 'export_annotations',
    description:
      "Export a video's annotations to 'markdown', 'srt', or 'burned_mp4' (review MP4 with red boxes, directional arrows, and matching SRT; its result also carries skipped_past_end — ids of every annotation past the end of the video, for which nothing was burned in (empty when the end of the video could not be determined) — and frame_lookup, 'exact' or 'fps_grid').",
    inputSchema: objSchema(
      {
        video_path: strProp('Absolute path to the local video file.'),
        format: strProp('Target export format.', { enum: ['markdown', 'srt', 'burned_mp4'] }),
        output_path: strProp(
          "Optional explicit output file path inside the video's parent directory. A file that already " +
            'exists there is never replaced unless it is an earlier export to that same path.'
        ),
      },
      ['video_path', 'format']
    ),
  },
];

const JSON_TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
};

/**
 * Check the arguments a tools/call carries against that tool's own inputSchema and return the
 * first violation, or null when they fit.
 *
 * Only the properties that are actually present are type/enum-checked: a missing required
 * argument keeps being reported by the tool itself (as a tool error), and unknown properties are
 * tolerated even though the schemas say additionalProperties:false, because rejecting a call for
 * a stray field would break clients that add their own.
 *
 * An explicit null on an optional argument means "not provided", exactly as the tool bodies read
 * it (`|| null`, `?? null`, `Array.isArray(...)`): MCP clients that serialize an omitted optional
 * field as null are common, and answering -32602 made `open_video_annotator(video_path: null)`,
 * `list_annotations(status: null)` and `export_annotations(output_path: null)` fail outright. A
 * null for a required argument is still a wrong type.
 *
 * Without this, an out-of-schema value is answered as success: `list_annotations(status:'all')`
 * — a natural guess, and legal for extract_annotation_frames — reaches listSync(), which reads
 * any status it does not know as "no filter", so the agent gets every annotation, resolved ones
 * included, with isError:false.
 */
function validateToolArguments(schema, args) {
  const properties = schema && typeof schema === 'object' && schema.properties ? schema.properties : {};
  const required = new Set(Array.isArray(schema && schema.required) ? schema.required.map((k) => String(k)) : []);
  for (const [key, spec] of Object.entries(properties)) {
    if (!(key in args) || !spec || typeof spec !== 'object') continue;
    const value = args[key];
    if (value === null && !required.has(key)) continue;
    const check = JSON_TYPE_CHECKS[spec.type];
    if (check && !check(value)) return `'${key}' must be of type ${spec.type}`;
    if (spec.type === 'array' && spec.items && JSON_TYPE_CHECKS[spec.items.type]) {
      const itemCheck = JSON_TYPE_CHECKS[spec.items.type];
      if (value.some((item) => !itemCheck(item))) return `'${key}' must be an array of ${spec.items.type}`;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      return `'${key}' must be one of ${spec.enum.map((v) => `'${v}'`).join(', ')}`;
    }
  }
  return null;
}

export class VideoAnnotatorMCP {
  ok(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  error(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  async handleRequest(msg, signal = undefined) {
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
      // Version negotiation (MCP lifecycle): answer with the requested version when it is
      // supported, otherwise with a version this server does support (the latest one). Answering
      // with a JSON-RPC error is not an allowed outcome and makes every client whose latest
      // version is not in the set below tear the transport down, so a stale list here can only
      // cost the newer features of that version, never the connection.
      const clientProto = params.protocolVersion;
      if (clientProto !== undefined && typeof clientProto !== 'string') {
        return this.error(reqId, -32602, `Invalid params: protocolVersion must be a string, got ${typeof clientProto}`);
      }
      const negotiated =
        typeof clientProto === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(clientProto)
          ? clientProto
          : DEFAULT_PROTOCOL_VERSION;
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
      const tool = TOOLS.find((t) => t.name === name);
      if (tool) {
        const problem = validateToolArguments(tool.inputSchema, args);
        if (problem) return this.error(reqId, -32602, `Invalid arguments for ${name}: ${problem}`);
      }
      try {
        const result = await this.callTool(name, args, convId, signal);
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

  async callTool(name, args, convId = null, signal = undefined) {
    if (name === 'open_video_annotator') {
      const reg = new SharedSessionRegistry();
      let videoPath = args.video_path;
      let sessionId = null;
      let bindConv = convId;
      if (!videoPath) {
        // The documented no-argument form reopens *this conversation's* session (SKILL.md).
        // Resolving the global latest instead would hand another conversation's video to this
        // one, and the registerVideo below would then rebind this conversation to it — losing
        // its own binding and making the PreInvocation hook inject that other video's
        // annotations here. So: prefer this conversation's own session, and when falling back
        // to the global latest only show it, never claim it.
        //
        // The binding is read from the registry document itself rather than through
        // getConversationSessionSync(): that resolves through getSessionSync(), which answers null
        // when the session's video file is gone (moved, renamed, deleted, external drive
        // unplugged), so a conversation that IS bound would look unbound and silently fall through
        // to another conversation's video — reported as success, with that video's annotations.
        const doc = reg.readSync();
        const boundSid = convId ? String(doc.conversations?.[convId] || '').trim() : '';
        const own = boundSid ? reg.getSessionSync(boundSid) : null;
        if (boundSid && !own) {
          const gone = doc.sessions?.[boundSid]?.video_path;
          throw new Error(
            `This conversation's video session ${boundSid} no longer exists ` +
              (gone ? `on disk (${gone})` : 'in the session registry') +
              ', so it cannot be reopened. Pass video_path to open the video at its current location.'
          );
        }
        const target = own || reg.getSessionSync(null);
        if (!target) {
          return {
            sidecar_url: 'sidecar://video-annotator/workbench/',
            session_id: null,
            video: null,
            existing_annotation_count: 0,
          };
        }
        videoPath = target.video_path;
        sessionId = target.session_id;
        if (!own) bindConv = null;
      }
      const entry = await reg.registerVideo(videoPath, { sessionId, conversationId: bindConv });
      const store = new AnnotationStore(entry.video_path, entry.meta?.fps || 30, entry.meta?.start_offset);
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
      const meta = await probeVideo(args.video_path, { signal });
      const store = new AnnotationStore(meta.path, meta.fps, meta.start_offset);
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
      const meta = await probeVideo(args.video_path, { signal });
      const store = new AnnotationStore(meta.path, meta.fps, meta.start_offset);
      const ids = Array.isArray(args.annotation_ids) ? args.annotation_ids : null;
      const status = args.status || 'open';
      // An array is an explicit selection, so `annotation_ids: []` asks for nothing — only an omitted
      // annotation_ids falls back to the status filter. (An empty array is truthy, so the old
      // `ids || status === 'all'` test extracted every annotation and ignored `status`.)
      let items;
      if (ids) {
        const idSet = new Set(ids.map((id) => String(id)));
        items = store.listSync().filter((a) => idSet.has(String(a.id)));
      } else {
        items = status === 'all' ? store.listSync() : store.listSync(status);
      }
      const frames = await extractAnnotationFrames(meta, items, {
        outputDir: args.output_dir || null,
        annotationIds: ids,
        allowExternalOutput: false,
        signal,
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
      const meta = await probeVideo(args.video_path, { signal });
      const store = new AnnotationStore(meta.path, meta.fps, meta.start_offset);
      const updated = await store.updateStatus(
        String(args.annotation_id),
        String(args.status),
        args.resolution_note ?? null
      );
      if (String(args.status) === 'resolved' && store.listSync('open').length === 0) {
        // Tidying the hook's "delivered" record is best effort: the status change is already
        // committed on disk, so a failure here (an unwritable or full data directory, a lock that
        // cannot be taken) must not reject the call — the agent would be told the update failed
        // and retry it on an annotation that is already resolved.
        try {
          const reg = new SharedSessionRegistry();
          for (const s of reg.listSessionsSync().sessions) {
            if (s.video_path === meta.path && s.session_id) {
              await clearHookDeliveredForSession(s.session_id, resolveDataDir());
            }
          }
        } catch {}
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
      const meta = await probeVideo(args.video_path, { signal });
      const store = new AnnotationStore(meta.path, meta.fps, meta.start_offset);
      return await exportAnnotations(meta, store.listSync(), String(args.format), {
        outputPath: args.output_path || null,
        allowExternalOutput: false,
        signal,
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
  // request id -> AbortController for the tools/call (if any) that id is still running. A client
  // that cancels a long burned_mp4 export, or that goes away, must not leave ffmpeg encoding for
  // up to two hours and then be answered for a request it abandoned.
  const inflight = new Map();
  // Every handleRequest promise that has not settled yet, so a shutdown can wait for the aborted
  // calls to remove their temporary files instead of leaving them behind.
  const running = new Set();
  let transportClosed = false;

  // Once nothing can be answered any more, stop writing and abort whatever is still running: the
  // kill that follows makes every ffmpeg child exit and run its cleanup, instead of an orphaned
  // encode outliving the client.
  const closeTransport = () => {
    if (transportClosed) return;
    transportClosed = true;
    for (const controller of inflight.values()) controller.abort();
  };
  // A write to a pipe whose reader has gone emits an 'error' (EPIPE) that takes the process down
  // when nothing listens for it. The reader closing the pipe is simply how a stdio client goes
  // away, so that case is silent; any other output failure stays visible.
  outStream.on('error', (err) => {
    closeTransport();
    const code = err && err.code;
    if (code !== 'EPIPE' && code !== 'EOF' && code !== 'ERR_STREAM_DESTROYED') throw err;
  });
  // A broken stdin means no further request can arrive either. (A plain 'end' is not a disconnect:
  // a client that half-closes stdin after sending still waits for its answers.)
  inStream.on('error', closeTransport);

  const write = (msg, useNdjson) => {
    if (transportClosed || outStream.destroyed) return;
    try {
      writeMessage(outStream, msg, useNdjson);
    } catch {
      closeTransport();
    }
  };

  const findInflight = (id) => {
    if (id === null || (typeof id !== 'string' && typeof id !== 'number')) return undefined;
    return inflight.get(id) ?? inflight.get(String(id));
  };

  // Dispatch parsed JSON-RPC requests concurrently so slow exports never block ping/tools/list
  const dispatch = (parsed, useNdjson) => {
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.method === 'notifications/cancelled'
    ) {
      const params = parsed.params && typeof parsed.params === 'object' ? parsed.params : {};
      const controller = findInflight(params.requestId);
      // Unknown or already-answered id: the spec says the notification may be ignored.
      if (controller) controller.abort();
      return;
    }

    const hasId = Boolean(parsed) && typeof parsed === 'object' && 'id' in parsed;
    const reqId = hasId ? parsed.id : null;
    const controller = new AbortController();
    if (hasId) inflight.set(reqId, controller);
    const settle = (resp) => {
      if (hasId && inflight.get(reqId) === controller) inflight.delete(reqId);
      // A cancelled request gets no response, and neither does anything after the client left.
      if (controller.signal.aborted || transportClosed) return;
      if (resp !== null) write(resp, useNdjson);
    };
    const call = mcp.handleRequest(parsed, controller.signal).then(settle, (err) => {
      settle(mcp.error(reqId, -32603, String(err?.message || err)));
    });
    running.add(call);
    call.then(() => running.delete(call), () => running.delete(call));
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
        // A UTF-8 BOM in front of a line is legal (some clients and Windows tools add one) and
        // means nothing: drop it and look at the first real byte.
        if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
          buf = buf.subarray(3);
          continue;
        }
        // So is NUL padding in front of a line (some transports pad their first frame).
        if (buf[0] === 0x00) {
          let n = 0;
          while (n < buf.length && buf[n] === 0x00) n++;
          buf = buf.subarray(n);
          continue;
        }
        // Everything else has to be an RFC 822 frame, whose first line is the Content-Length
        // header. A line that is not one (stray text, NUL padding, a client that is not speaking
        // this protocol) used to be waited on forever for the blank line that ends a header block:
        // the stream went silent with no answer and no error, and every later request stayed stuck
        // behind it. Treat it as a malformed line instead — skip it, report a parse error, read on.
        const nl = buf.indexOf(0x0a);
        const firstLine = buf.subarray(0, nl === -1 ? Math.min(buf.length, 1024) : nl).toString('utf-8');
        if (!/^content-length[ \t]*:/i.test(firstLine)) {
          if (nl === -1) {
            // Only part of the line is here; it may still turn into a Content-Length header.
            if (buf.length > MAX_MESSAGE_BYTES) {
              buf = Buffer.alloc(0);
              write(mcp.error(null, -32600, `Message exceeds ${MAX_MESSAGE_BYTES} byte limit`), true);
            }
            break;
          }
          buf = buf.subarray(nl + 1);
          write(mcp.error(null, -32700, 'Parse error'), true);
          continue;
        }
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
            write(mcp.error(null, -32700, 'Header block too large'), false);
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
          write(mcp.error(null, -32700, 'Parse error'), true);
          continue;
        }
        const len = parseInt(headers['content-length'], 10);
        if (!Number.isFinite(len) || len < 0 || len > MAX_MESSAGE_BYTES) {
          const totalSkip = sepIdx + sepLen + (Number.isFinite(len) && len > 0 ? len : 0);
          buf = totalSkip <= buf.length ? buf.subarray(totalSkip) : Buffer.alloc(0);
          write(mcp.error(null, -32600, `Content-Length out of bounds (max ${MAX_MESSAGE_BYTES})`), false);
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
          write(mcp.error(null, -32700, `Parse error: ${err.message}`), false);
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
          write(mcp.error(null, -32600, `Message exceeds ${MAX_MESSAGE_BYTES} byte limit`), true);
        }
        break;
      }
      const lineBuf = buf.subarray(0, nlIdx);
      buf = buf.subarray(nlIdx + 1);
      if (lineBuf.length > MAX_MESSAGE_BYTES) {
        write(mcp.error(null, -32600, `Message exceeds ${MAX_MESSAGE_BYTES} byte limit`), true);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(lineBuf.toString('utf-8').trim());
      } catch (err) {
        write(mcp.error(null, -32700, `Parse error: ${err.message}`), true);
        continue;
      }
      dispatch(parsed, true);
    }
  };

  inStream.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    pump();
  });

  return {
    /** Stop answering and abort every tool call still in flight (each ffmpeg child gets SIGTERM). */
    close: closeTransport,
    /** Resolves once every call in flight has finished reacting to close(). */
    settled: () => Promise.allSettled([...running]),
  };
}

/**
 * Whether this file is the process entry point. `import.meta.url` is the realpath'd module URL
 * while `process.argv[1]` keeps the spelling the launcher used, so a host that reaches the plugin
 * through a symlinked directory (or a Windows junction) must be compared by identity: a spelling
 * comparison fails there, nothing keeps the event loop alive, and the server exits silently with
 * code 0 and no output — every tool simply missing from the client.
 */
function isEntryModule() {
  if (!process.argv[1]) return false;
  try {
    const launched = realpathSync(resolve(process.argv[1]));
    const self = realpathSync(fileURLToPath(import.meta.url));
    // realpathSync canonicalizes case on Windows; import.meta.url keeps the launcher's spelling.
    return process.platform === 'win32' ? launched.toLowerCase() === self.toLowerCase() : launched === self;
  } catch {
    return false;
  }
}

if (isEntryModule()) {
  const server = startStdioServer();
  // A client that kills the server (IDE shutdown or update, a supervisor's SIGTERM) would otherwise
  // leave a burned export's ffmpeg running for up to two hours — reparented, writing into the user's
  // video folder — and its private file there for ever, because nothing would ever abort the call
  // or run its cleanup. Stop the work, give the aborted calls a moment to remove their temporary
  // files, then leave.
  const stop = () => {
    server.close();
    Promise.race([server.settled(), new Promise((r) => setTimeout(r, 3000))]).then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
