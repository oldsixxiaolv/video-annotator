/**
 * Antigravity Sidecar server for Video Annotator (`sidecar://video-annotator/workbench/`).
 *
 * Thin adapter over `lib/workbench_server.mjs` (zero-long-socket media architecture):
 * - Control plane: single-roundtrip `/api/activate` (<0.5ms) + 40-byte `/api/rev`.
 * - Native-video media plane (`<=128 MiB`): stateless `2 MiB` `/api/video-chunk` fetches -> client `Blob` URL (`0` sockets during playback!).
 * - Large/non-native media plane (`>128 MiB` or HEVC/ProRes/MKV): stateless `/api/video-segment` (`ffmpeg -c copy` 8s timestamp-aligned fMP4 in ~50ms) -> client `MediaSource` (MSE) rolling buffer (`0` persistent sockets!).
 */
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  applyCorsHeaders,
  ensureLoopbackHost,
  handleCorsPreflight,
  sendJson,
  stripWorkbenchPrefix,
} from '../../lib/workbench_http_utils.mjs';
import {
  createWorkbenchCore,
  MAX_BODY_BYTES,
  validateLocalRequest,
} from '../../lib/workbench_server.mjs';

const app = new SidecarApp();

const core = createWorkbenchCore({
  getDefaultConversationId: () => String(app.config?.conversationId || ''),
  injectPreload: true,
  standaloneMode: false,
});

function toSidecarResponse(result) {
  if (result && result.__httpError) {
    return new Response(JSON.stringify(result.payload), {
      contentType: 'application/json',
      status: result.status || 400,
    });
  }
  return result;
}

app.page('/', () => new Response(core.renderHtml(), { contentType: 'text/html; charset=utf-8' }));

app.api('/api/health', async () => toSidecarResponse(await core.handlers.health()), 'GET');
app.api('/api/activate', async (data) => toSidecarResponse(await core.handlers.activate(data)), 'POST');
app.api('/api/rev', async (data) => toSidecarResponse(await core.handlers.rev(data)), 'GET');
app.api('/api/sessions', async (data) => toSidecarResponse(await core.handlers.sessions(data)), 'GET');
app.api('/api/discover', async (data) => toSidecarResponse(await core.handlers.discover(data)), 'POST');
app.api('/api/browse-dir', async (data) => toSidecarResponse(await core.handlers.browseDir(data)), 'POST');
app.api('/api/pick-file', async (data) => toSidecarResponse(await core.handlers.pickFile(data)), 'POST');
app.api('/api/session-waveform', async (data) => toSidecarResponse(await core.handlers.sessionWaveform(data)), 'GET');
app.api(
  '/api/session-waveform-detail',
  async (data) => toSidecarResponse(await core.handlers.sessionWaveformDetail(data)),
  'GET'
);
app.api(
  '/api/session-annotations',
  async (data) => toSidecarResponse(await core.handlers.getSessionAnnotations(data)),
  'GET'
);
app.api(
  '/api/session-annotations',
  async (data) => toSidecarResponse(await core.handlers.saveSessionAnnotations(data)),
  'POST'
);
app.api('/api/session-submit', async (data) => toSidecarResponse(await core.handlers.sessionSubmit(data)), 'POST');
app.api('/api/ensure-ffmpeg', async (data) => toSidecarResponse(await core.handlers.ensureFfmpeg(data)), 'POST');
app.api('/api/export', async (data) => toSidecarResponse(await core.handlers.exportAnnotations(data)), 'POST');
app.api(
  '/api/parent-review-action',
  async (data) => toSidecarResponse(await core.handlers.parentReviewAction(data)),
  'POST'
);
app.api('/api/link-parent', async (data) => toSidecarResponse(await core.handlers.linkParent(data)), 'POST');
app.api('/api/qc', async (data) => toSidecarResponse(await core.handlers.runQc(data)), 'POST');
app.api('/api/load-demo', async (data) => toSidecarResponse(await core.handlers.loadDemo(data)), 'POST');
app.api('/api/video-diff', async (data) => toSidecarResponse(await core.handlers.videoDiff(data)), 'POST');
app.api('/api/upload-ref-image', async (data) => toSidecarResponse(await core.handlers.uploadRefImage(data)), 'POST');
app.api('/api/check-release', async () => toSidecarResponse(await core.handlers.checkRelease()), 'GET');
app.api('/api/pick-color', async () => toSidecarResponse(await core.handlers.pickColor()), 'POST');

const server = await app.run();
server.timeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const sdkListeners = server.listeners('request');
server.removeAllListeners('request');

server.on('request', async (req, res) => {
  try {
    req.socket?.setNoDelay(true);
    const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (!ensureLoopbackHost(req, res)) {
      return;
    }

    // Block untrusted external web origins before setting CORS headers, while allowing
    // Antigravity Sidecar webviews (`Origin: null` in `plugin://` / `SafeContentFrame` `blob:`,
    // `sidecar://`, `plugin://`, `vscode-webview://`, and loopback).
    if (!applyCorsHeaders(res, req.headers.origin, { allowNullOrigin: true })) {
      sendJson(res, 403, { error: 'Origin not allowed' });
      return;
    }

    if (handleCorsPreflight(req, res)) {
      return;
    }

    // Normalize optional `/workbench` gateway prefix so `/`, `/workbench/`,
    // `/workbench/styles.css`, `/workbench/js/*.js`, `/workbench/preload.js`,
    // and `/workbench/api/*` all resolve identically.
    const strippedPath = stripWorkbenchPrefix(rawUrl.pathname);
    const canonicalPath = strippedPath === '/index.html' ? '/' : strippedPath;
    if (canonicalPath !== rawUrl.pathname) {
      req.url = `${canonicalPath}${rawUrl.search}`;
    }
    const url = canonicalPath === rawUrl.pathname ? rawUrl : new URL(req.url, 'http://127.0.0.1');

    // Public non-sensitive UI shell assets (HTML shell, preload bridge, CSS, and ES modules)
    // must load across CORS (`<script type="module">` sends `Origin: null` without `X-Sidecar-Token`).
    if (req.method === 'GET' && core.isWebAssetPath(url.pathname)) {
      core.serveWebAsset(req, res, url);
      return;
    }

    const isPublicShellGet =
      req.method === 'GET' && (url.pathname === '/' || url.pathname === '/preload.js');

    if (
      !isPublicShellGet &&
      !validateLocalRequest(req, res, url, {
        allowCapabilityMedia: false,
        allowNullOrigin: true,
        allowSidecarFraming: true,
      })
    ) {
      return;
    }

    // Stateless binary media routes (zero long-lived sockets!)
    if (url.pathname === '/api/video-chunk' && req.method === 'GET') {
      await core.serveVideoChunk(req, res, url);
      return;
    }
    if (url.pathname === '/api/video-segment' && req.method === 'GET') {
      await core.serveVideoSegment(req, res, url);
      return;
    }
    if (url.pathname === '/api/ref-image' && req.method === 'GET') {
      await core.serveRefImage(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const contentLen = parseInt(String(req.headers['content-length'] || '0'), 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'Payload too large' });
        req.destroy();
        return;
      }
      // Decode UTF-8 cleanly across chunk boundaries before SDK's `body += chunk`
      req.setEncoding('utf8');
      let received = 0;
      req.on('data', (chunk) => {
        received += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
        if (received > MAX_BODY_BYTES) {
          sendJson(res, 413, { error: 'Payload too large' });
          req.destroy();
        }
      });
    }
  } catch (err) {
    sendJson(res, 500, { error: String(err?.message || err) });
    return;
  }

  for (const listener of sdkListeners) {
    listener.call(server, req, res);
  }
});
