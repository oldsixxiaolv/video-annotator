/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * - Renders directly inside the right-hand Auxiliary Pane (`Plugins > Video Annotator`).
 * - Injects `/preload.js` (`window.sidecar`) so every added annotation attaches a native
 *   comment chip in the chat input box (`window.sidecar.ui.addArtifactComment`) and clicking
 *   "发送给 AI" immediately messages the active conversation (`window.sidecar.agent.sendMessage`).
 * - Streams local videos with zero-copy HTTP 206 Partial Content Range support.
 */
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const WEB_INDEX = join(REPO_ROOT, 'web', 'index.html');
const BRIDGE_SCRIPT = join(REPO_ROOT, 'scripts', 'sidecar_bridge.py');

const AUGMENTED_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:/opt/miniconda3/bin:${process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'}`,
};

function resolvePythonBin() {
  for (const cand of ['/opt/miniconda3/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
    if (existsSync(cand)) return cand;
  }
  return 'python3';
}

const PYTHON_BIN = resolvePythonBin();

function resolveSessionsPath() {
  const envDir = (process.env.VIDEO_ANNOTATOR_DATA_DIR || '').trim();
  if (envDir) return join(envDir, 'sessions.json');
  const appData = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || join(homedir(), '.gemini', 'antigravity');
  return join(appData, 'plugin_data', 'video-annotator', 'sessions.json');
}

function lookupSessionVideoPath(sid) {
  const regPath = resolveSessionsPath();
  if (!existsSync(regPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(regPath, 'utf-8'));
    const entry = doc?.sessions?.[sid];
    if (entry && typeof entry.video_path === 'string' && existsSync(entry.video_path)) {
      return entry.video_path;
    }
  } catch {
    // Ignore transient read errors
  }
  return null;
}

function mimeForVideo(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.mkv') return 'video/x-matroska';
  return 'application/octet-stream';
}

function buildContentDisposition(filename) {
  const clean = String(filename || 'annotations').replace(/[\r\n"\\]+/g, '_').trim() || 'annotations';
  let ascii = clean.replace(/[^\x20-\x7e]+/g, '_').replace(/^_+|_+$/g, '');
  if (!ascii || ascii.startsWith('.')) {
    ascii = `annotations${extname(clean)}`;
  }
  const encoded = encodeURIComponent(clean);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function runBridge(args, stdinObj = null) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      PYTHON_BIN,
      [BRIDGE_SCRIPT, ...args],
      { env: AUGMENTED_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 30000 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          rejectPromise(new Error(stderr || err.message));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout || '{}'));
        } catch (parseErr) {
          rejectPromise(new Error(`Bridge parse error: ${parseErr.message} (${stdout.slice(0, 200)})`));
        }
      }
    );
    if (stdinObj !== null && child.stdin) {
      child.stdin.write(JSON.stringify(stdinObj));
      child.stdin.end();
    }
  });
}

function renderSidecarHtml() {
  const raw = readFileSync(WEB_INDEX, 'utf-8');
  const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  const bootTokenScript = `<script>window.__VA_SIDECAR_TOKEN__ = ${JSON.stringify(uiToken)};</script>\n<script src="/preload.js"></script>\n<script>`;
  return raw.replace('<script>', bootTokenScript);
}

const app = new SidecarApp();

app.page('/', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));
app.page('/ui.html', () => new Response(renderSidecarHtml(), { contentType: 'text/html; charset=utf-8' }));

app.api('/api/sessions', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  return await runBridge(['sessions', convId]);
}, 'GET');

app.api('/api/discover', async (data) => {
  const workspaceUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  return await runBridge(['discover'], { workspaceUris });
}, 'POST');

app.api('/api/browse-dir', async (data) => {
  const res = await runBridge(['browse-dir'], { dir: data.dir || '' });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/pick-file', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  // Finder dialog can stay open while user browses folders — allow 5 min timeout
  return await new Promise((resolvePromise, rejectPromise) => {
    execFile(
      PYTHON_BIN,
      [BRIDGE_SCRIPT, 'pick-file', convId],
      { env: AUGMENTED_ENV, maxBuffer: 8 * 1024 * 1024, timeout: 300000 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          rejectPromise(new Error(stderr || err.message));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout || '{}'));
        } catch (parseErr) {
          rejectPromise(new Error(`Bridge parse error: ${parseErr.message}`));
        }
      }
    );
  });
}, 'POST');

app.api('/api/open', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['open'], {
    video_path: data.video_path || '',
    conversation_id: convId,
  });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/session-meta', async (data) => {
  const res = await runBridge(['meta', String(data.sid || '')]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 404 });
  }
  return res;
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['get-annotations', String(data.sid || ''), convId]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'GET');

app.api('/api/session-annotations', async (data) => {
  const convId = String(data.conversationId || app.config?.conversationId || '');
  const res = await runBridge(['put-annotations'], {
    sid: String(data.sid || ''),
    conversation_id: convId,
    annotations: data.annotations || [],
  });
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/client-log', async (data) => {
  console.log(`[client-diag] ${JSON.stringify(data)}`);
  return { ok: true };
}, 'POST');

app.api('/api/session-submit', async (data) => {
  const res = await runBridge(['submit', String(data.sid || '')]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

app.api('/api/session-export', async (data) => {
  const res = await runBridge(['render-export', String(data.sid || ''), String(data.format || 'markdown')]);
  if (res.error) {
    return new Response(JSON.stringify(res), { contentType: 'application/json', status: res.status || 400 });
  }
  return res;
}, 'POST');

const server = await app.run();

// Intercept streaming routes (/api/session/:sid/video & /api/session/:sid/export/:fmt)
// for true zero-copy HTTP 206 Range playback before delegating to SidecarApp.
const sdkListeners = server.listeners('request');
server.removeAllListeners('request');

server.on('request', async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const videoMatch = /^\/api\/session\/([a-f0-9]{16,64})\/video$/.exec(url.pathname);
    if (videoMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const videoPath = lookupSessionVideoPath(videoMatch[1]);
      if (!videoPath) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Video session not found' }));
        return;
      }
      const st = statSync(videoPath);
      const total = st.size;
      const contentType = mimeForVideo(videoPath);
      const rangeHdr = req.headers.range;

      if (rangeHdr) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
        if (!m || (m[1] === '' && m[2] === '')) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        let start;
        let end;
        if (m[1] === '') {
          const suffix = parseInt(m[2], 10);
          if (suffix <= 0) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` });
            res.end();
            return;
          }
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = parseInt(m[1], 10);
          end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
        }
        if (start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(chunkLen),
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = createReadStream(videoPath, { start, end });
        req.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(total),
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(videoPath);
      req.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    const exportMatch = /^\/api\/session\/([a-f0-9]{16,64})\/export\/(markdown|srt)$/.exec(url.pathname);
    if (exportMatch && req.method === 'GET') {
      const out = await runBridge(['render-export', exportMatch[1], exportMatch[2]]);
      if (out.error) {
        res.writeHead(out.status || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
        return;
      }
      const buf = Buffer.from(out.content || '', 'utf-8');
      res.writeHead(200, {
        'Content-Type': out.mime || 'text/plain; charset=utf-8',
        'Content-Length': String(buf.length),
        'Content-Disposition': buildContentDisposition(out.filename || 'annotations.txt'),
      });
      res.end(buf);
      return;
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
    return;
  }

  for (const listener of sdkListeners) {
    listener.call(server, req, res);
  }
});
