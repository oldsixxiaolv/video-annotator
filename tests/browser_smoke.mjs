/**
 * Zero-dependency Headless Chromium CDP End-to-End Smoke Test for Video Annotator.
 * - Developer / CI test only (never bundled in release .zip/.tgz archives).
 * - Boots the real `sidecars/workbench/main.mjs` via a tiny in-memory `sidecar_sdk` ESM loader hook.
 * - Drives real Chromium (macOS/Linux/Windows pre-installed Chrome/Edge) over pure-Node RFC 6455 CDP.
 * - Verifies:
 *   1. Real MSE `MediaSource` + `SourceBuffer.appendBuffer` fMP4 decode (`videoWidth > 0`, `error === null`)
 *      using an odd-dim H.264 clip (`321x181` -> transcode Level 4.1 `avc1.42E029`).
 *   2. Real mouse drag on `<canvas id="overlay">` + comment submit -> persisted `.annotations.json` on disk.
 *   3. 340px narrow Sidecar viewport & long-filename A/B compare toolbar (`Δ / − / + / ×`, `Send to AI`) unclipped.
 *   4. Export menu blocks single-key Space playback shortcut while open & zero uncaught JS exceptions.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AUGMENTED_ENV, whichBin } from '../lib/fs_atomic.mjs';
import { SharedSessionRegistry } from '../lib/registry.mjs';
import { AnnotationStore } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const FFMPEG = whichBin('ffmpeg');

function findChromiumBinary() {
  const candidates = [
    process.env.VA_CHROME_BIN,
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.includes('/') || c.includes('\\')) {
      if (existsSync(c)) return c;
    } else {
      const found = whichBin(c);
      if (found) return found;
    }
  }
  return null;
}

/** Minimal pure-Node RFC 6455 WebSocket client for CDP (Node 20+ compatible, zero deps). */
class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => {
      for (const [, { reject }] of this.pending) reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }

  static connect(wsUrl) {
    return new Promise((resolveClient, rejectClient) => {
      const u = new URL(wsUrl);
      const sock = netConnect(Number(u.port), u.hostname);
      const key = randomBytes(16).toString('base64');
      let handshake = Buffer.alloc(0);
      const timer = setTimeout(() => {
        sock.destroy();
        rejectClient(new Error('CDP WebSocket handshake timeout'));
      }, 15000);
      const onError = (err) => { clearTimeout(timer); rejectClient(err); };
      sock.once('error', onError);
      sock.on('connect', () => {
        sock.write(
          `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
            `Host: ${u.host}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      const onHandshake = (chunk) => {
        handshake = Buffer.concat([handshake, chunk]);
        const idx = handshake.indexOf('\r\n\r\n');
        if (idx === -1) return;
        clearTimeout(timer);
        sock.off('data', onHandshake);
        sock.off('error', onError);
        const hdr = handshake.subarray(0, idx).toString('utf8');
        const expected = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        if (!hdr.includes('101') || !hdr.includes(expected)) {
          sock.destroy();
          rejectClient(new Error(`CDP WebSocket handshake failed: ${hdr.slice(0, 120)}`));
          return;
        }
        const client = new CdpClient(sock);
        const rest = handshake.subarray(idx + 4);
        if (rest.length) client.#onData(rest);
        resolveClient(client);
      };
      sock.on('data', onHandshake);
    });
  }

  #sendFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const mask = randomBytes(4);
    let hdr;
    if (len < 126) {
      hdr = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      hdr = Buffer.alloc(4);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(len, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 0x80 | 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([hdr, mask, masked]));
  }

  #onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (masked) offset += 4;
      if (this.buf.length < offset + len) return;
      const payload = this.buf.subarray(offset, offset + len);
      this.buf = this.buf.subarray(offset + len);
      if (opcode === 0x8) {
        this.socket.end();
        return;
      }
      if (opcode === 0x9) {
        this.#sendFrame(0xa, payload);
        continue;
      }
      if (opcode !== 0x1 && opcode !== 0x0) continue;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else res(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    }
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP timeout on ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); res(v); },
        reject: (e) => { clearTimeout(timer); rej(e); },
      });
      const frame = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.#sendFrame(0x1, Buffer.from(JSON.stringify(frame), 'utf8'));
    });
  }

  async eval(expression, sessionId) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r?.exceptionDetails) {
      throw new Error(`Page JS error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r?.result?.value;
  }

  close() {
    try { this.socket.destroy(); } catch {}
  }
}

/** Boot real `sidecars/workbench/main.mjs` in a child Node process using a tiny in-memory `sidecar_sdk` shim. */
async function startRealSidecar(dataDir, workspaceDir, uiToken = '', extraEnv = {}) {
  const sdkShimSource = `
    import http from 'node:http';
    export class Response {
      constructor(body = '', opts = {}) {
        this.body = body;
        this.status = opts.status || 200;
        this.contentType = opts.contentType || 'application/octet-stream';
        this.headers = opts.headers || {};
      }
    }
    export class SidecarApp {
      constructor() {
        this.token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
        this.config = { conversationId: 'e2e-conv', workspaceUris: [process.env.VA_E2E_WS_URI || ''] };
        this.routes = [];
      }
      page(path, fn) { this.routes.push({ method: 'GET', path, fn }); }
      api(path, fn, method = 'POST') { this.routes.push({ method: method.toUpperCase(), path, fn }); }
      async run() {
        const srv = http.createServer(async (req, res) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (req.method !== 'GET' && this.token && u.pathname !== '/preload.js') {
            const provided = req.headers['x-sidecar-token'] || u.searchParams.get('token') || '';
            if (provided !== this.token) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'unauthorized' }));
              return;
            }
          }
          if (u.pathname === '/preload.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(\`(function(){
              const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__ || {};
              const params = new URLSearchParams(window.location.search || '');
              const tok = cfg.token || params.get('token') || '';
              const cid = cfg.conversationId || params.get('conversationId') || 'e2e-conv';
              window.sidecar = {
                conversationId: cid,
                fetch(url, options = {}) {
                  const headers = new Headers(options.headers || {});
                  headers.set('Content-Type', 'application/json');
                  if (tok) headers.set('X-Sidecar-Token', tok);
                  return fetch(url, { ...options, headers });
                },
                getWorkspaceUris: async () => [],
              };
            })();\`);
            return;
          }
          const route = this.routes.find((r) => r.method === req.method && r.path === u.pathname);
          if (!route) { res.writeHead(404); res.end('Not found'); return; }
          let data = {};
          for (const [k, v] of u.searchParams.entries()) {
            if (k.toLowerCase() !== 'token') data[k] = v;
          }
          if (req.method !== 'GET') {
            let raw = '';
            for await (const c of req) raw += c;
            try { Object.assign(data, raw ? JSON.parse(raw) : {}); } catch {}
          }
          try {
            const out = await route.fn(data);
            if (out instanceof Response) {
              res.writeHead(out.status, { 'Content-Type': out.contentType, ...out.headers });
              res.end(out.body);
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out ?? {}));
            }
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(err?.message || err) }));
          }
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        process.stdout.write('READY_PORT=' + srv.address().port + '\\n');
        return srv;
      }
    }
  `;
  const loaderSource = `
    export async function resolve(specifier, ctx, next) {
      if (specifier === 'sidecar_sdk') {
        return { shortCircuit: true, url: 'data:text/javascript;base64,${Buffer.from(sdkShimSource).toString('base64')}' };
      }
      return next(specifier, ctx);
    }
  `;
  const regSource = `import { register } from 'node:module'; register('data:text/javascript;base64,${Buffer.from(loaderSource).toString('base64')}');`;
  const child = spawn(
    process.execPath,
    ['--import', `data:text/javascript;base64,${Buffer.from(regSource).toString('base64')}`, join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs')],
    {
      env: {
        ...AUGMENTED_ENV,
        VIDEO_ANNOTATOR_DATA_DIR: dataDir,
        VA_E2E_WS_URI: pathToFileURL(workspaceDir).href,
        ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const port = await new Promise((res, rej) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => rej(new Error(`Sidecar boot timeout. stderr=${err}`)), 10000);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const m = /READY_PORT=(\d+)/.exec(out);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.once('exit', (code) => { clearTimeout(timer); rej(new Error(`Sidecar exited ${code}: ${err}`)); });
  });
  return { child, port };
}

function killChildTree(child) {
  if (!child) return;
  try {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
    child.kill('SIGKILL');
  } catch {}
  try { child.stdout?.destroy(); } catch {}
  try { child.stderr?.destroy(); } catch {}
  try { child.unref(); } catch {}
}

async function launchHeadlessChrome(bin, profileDir) {
  const child = spawn(
    bin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-crash-reporter',
      '--disable-breakpad',
      '--password-store=basic',
      '--use-mock-keychain',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  try {
    const wsUrl = await new Promise((res, rej) => {
      let err = '';
      const timer = setTimeout(() => {
        killChildTree(child);
        rej(new Error(`Chrome CDP timeout. stderr=${err.slice(-400)}`));
      }, 30000);
      child.stderr.on('data', (d) => {
        err += d.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(err);
        if (m) { clearTimeout(timer); res(m[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timer); rej(new Error(`Chrome exited ${code}: ${err.slice(-400)}`)); });
    });
    return { child, wsUrl };
  } catch (err) {
    killChildTree(child);
    throw err;
  }
}

async function waitUntil(fn, timeoutMs = 12000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

test('E2E Browser Smoke: real Chromium MSE decode, canvas box draw+save, 340px layout, and export menu guard', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary found (set VA_CHROME_BIN to run browser smoke test)');
    return;
  }
  assert.ok(FFMPEG, 'ffmpeg must be available for E2E smoke test');

  const dir = mkdtempSync(join(tmpdir(), 'va-e2e-'));
  const dataDir = join(dir, 'data');
  const profileDir = join(dir, 'chrome-profile');
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;

  let sidecar = null;
  let chrome = null;
  let cdp = null;
  let mockReleaseSrv = null;
  let mockReleaseHits = 0;
  try {
    mockReleaseSrv = http.createServer((_req, res) => {
      mockReleaseHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '9.9.9',
          published_at: '2026-12-17T00:00:00Z',
          release_url: 'https://github.com/oldsixxiaolv/video-annotator/releases/tag/v9.9.9',
          notes: { zh: '修复并升级测试版', en: 'Test release highlights' },
        })
      );
    });
    await new Promise((r) => mockReleaseSrv.listen(0, '127.0.0.1', r));
    const mockReleaseUrl = `http://127.0.0.1:${mockReleaseSrv.address().port}/latest.json`;
    // 1. Generate odd-dimension MP4 (321x181 -> browser_native=false -> forces REAL MSE transcode Level 4.1!)
    //    and a long-filename B clip for A/B split overflow verification.
    const mseClip = join(dir, 'odd_mse_source.mp4');
    const longCompareClip = join(dir, 'very_long_comparison_filename_for_overflow_regression_check_v2_final_render.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=321x181:rate=20:duration=2.0',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-c:a', 'aac',
        mseClip,
      ],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=navy:size=320x180:rate=20:duration=2.0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        longCompareClip,
      ],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );

    // Pre-register the odd-dim clip onto conversation `e2e-conv`
    const reg = new SharedSessionRegistry();
    await reg.registerVideo(mseClip, { conversationId: 'e2e-conv' });

    // 2. Boot REAL Sidecar + REAL Headless Chromium
    sidecar = await startRealSidecar(dataDir, dir, '', { VIDEO_ANNOTATOR_RELEASE_CHECK_URL: mockReleaseUrl });
    chrome = await launchHeadlessChrome(chromeBin, profileDir);
    cdp = await CdpClient.connect(chrome.wsUrl);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    const uncaught = [];
    const segmentStatuses = [];
    cdp.on('Runtime.exceptionThrown', (p) => {
      uncaught.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception');
    });
    cdp.on('Network.responseReceived', (p) => {
      if (String(p?.response?.url || '').includes('/api/video-segment')) {
        segmentStatuses.push(p.response.status);
      }
    });

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1120, height: 760, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${sidecar.port}/?conversationId=e2e-conv` }, sessionId);

    // 3. Assert REAL Chromium MSE SourceBuffer.appendBuffer decoded first frame (320x180 even-scaled Level 4.1)
    const videoState = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const v = document.getElementById('player');
            if (!v || v.readyState < 2 || v.videoWidth <= 0) return null;
            return { w: v.videoWidth, h: v.videoHeight, readyState: v.readyState, err: v.error ? v.error.code : null, src: v.currentSrc || v.src };
          })()`,
          sessionId
        ),
      15000,
      'MSE first frame decode'
    );
    assert.equal(videoState.err, null, 'player must have no MediaError');
    assert.ok(videoState.w > 0 && videoState.h > 0, `expected decoded frame dimensions, got ${JSON.stringify(videoState)}`);
    assert.ok(videoState.w % 2 === 0 && videoState.h % 2 === 0, `MSE transcode must output even dims, got ${videoState.w}x${videoState.h}`);
    assert.ok(segmentStatuses.includes(200), `expected /api/video-segment 200 for MSE playback, got ${JSON.stringify(segmentStatuses)}`);

    // 4. Real mouse drag on `<canvas id="overlay">` + submit comment -> verify persisted JSON on disk!
    const boxRect = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const r = document.getElementById('overlay')?.getBoundingClientRect();
            return r && r.width > 40 && r.height > 40 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
          })()`,
          sessionId
        ),
      5000,
      'overlay canvas layout'
    );
    const x1 = Math.round(boxRect.x + boxRect.w * 0.2);
    const y1 = Math.round(boxRect.y + boxRect.h * 0.2);
    const x2 = Math.round(boxRect.x + boxRect.w * 0.65);
    const y2 = Math.round(boxRect.y + boxRect.h * 0.65);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x2, y: y2, buttons: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 }, sessionId);
    await waitUntil(
      () => cdp.eval(`document.getElementById('btnClearSelection').style.display !== 'none'`, sessionId),
      4000,
      'step 4 drawn box visible before submit'
    );

    await cdp.eval(
      `(() => {
        const inp = document.getElementById('commentInput');
        inp.value = 'E2E browser smoke box';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btnSubmit').click();
      })()`,
      sessionId
    );
    const store = new AnnotationStore(mseClip, 20);
    const persisted = await waitUntil(() => {
      const items = store.listSync();
      return items.length === 1 ? items[0] : null;
    }, 6000, 'annotation persisted on disk');
    assert.equal(persisted.text, 'E2E browser smoke box');
    assert.ok(persisted.box && persisted.box.w > 0.2 && persisted.box.h > 0.2, `expected drawn box persisted, got ${JSON.stringify(persisted.box)}`);
    await waitUntil(
      () => cdp.eval(`document.getElementById('commentInput').value === '' && document.getElementById('btnClearSelection').style.display === 'none'`, sessionId),
      4000,
      'browser UI finished clearing step 4 submit draft'
    );

    // 4b. Real mouse drag in Arrow tool + Loop I/O toggle check -> verify arrow persisted on disk!
    await cdp.eval(`document.getElementById('btnToolArrow').click()`, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x2, y: y1, button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y2, buttons: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y2, button: 'left', clickCount: 1 }, sessionId);
    await waitUntil(
      () => cdp.eval(`document.getElementById('btnClearSelection').style.display !== 'none'`, sessionId),
      4000,
      'step 4b drawn arrow visible before submit'
    );
    await cdp.eval(
      `(() => {
        const inp = document.getElementById('commentInput');
        inp.value = 'E2E arrow note';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btnSubmit').click();
      })()`,
      sessionId
    );
    const arrowItem = await waitUntil(() => {
      const items = store.listSync();
      return items.find((a) => a.text === 'E2E arrow note') || null;
    }, 6000, 'arrow annotation persisted on disk');
    assert.ok(arrowItem.arrow && Math.hypot(arrowItem.arrow.x2 - arrowItem.arrow.x1, arrowItem.arrow.y2 - arrowItem.arrow.y1) > 0.2, `expected drawn arrow persisted, got ${JSON.stringify(arrowItem.arrow)}`);
    await waitUntil(
      () => cdp.eval(`document.getElementById('commentInput').value === '' && document.getElementById('btnClearSelection').style.display === 'none'`, sessionId),
      4000,
      'browser UI finished clearing step 4b submit draft'
    );

    const loopToggleOk = await cdp.eval(
      `(() => {
        const btn = document.getElementById('btnLoopRange');
        btn.click();
        const on = btn.classList.contains('btn-compare-active');
        btn.click();
        const off = !btn.classList.contains('btn-compare-active');
        return { on, off };
      })()`,
      sessionId
    );
    assert.deepEqual(loopToggleOk, { on: true, off: true });

    // 4c. Timeline zoom button click + '=' / '-' shortcuts (catches missing formatZoomLabel import!)
    //     + immediate Cmd/Ctrl+Z undo right after drawing a box
    const zoomAndUndoOk = await cdp.eval(
      `(() => {
        const zBtn = document.getElementById('btnZoomCycle');
        zBtn.click();
        const zoomedLabel = zBtn.textContent.trim();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', code: 'Equal', bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', code: 'Minus', bubbles: true, cancelable: true }));
        zBtn.click();
        return { zoomedLabel };
      })()`,
      sessionId
    );
    assert.ok(zoomAndUndoOk.zoomedLabel.endsWith('×'), `expected zoom cycle label, got ${JSON.stringify(zoomAndUndoOk)}`);

    await cdp.eval(`document.getElementById('btnToolBox').click()`, sessionId);
    const freshRect = await cdp.eval(
      `(() => {
        const r = document.getElementById('overlay').getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`,
      sessionId
    );
    const ux1 = Math.round(freshRect.x + freshRect.w * 0.2);
    const uy1 = Math.round(freshRect.y + freshRect.h * 0.2);
    const ux2 = Math.round(freshRect.x + freshRect.w * 0.65);
    const uy2 = Math.round(freshRect.y + freshRect.h * 0.65);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ux1, y: uy1, button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ux2, y: uy2, buttons: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ux2, y: uy2, button: 'left', clickCount: 1 }, sessionId);
    await waitUntil(
      () => cdp.eval(`document.getElementById('btnClearSelection').style.display !== 'none'`, sessionId),
      4000,
      'step 4c draft box visible before Ctrl+Z'
    );
    const undoRes = await cdp.eval(
      `(() => {
        const clearBtn = document.getElementById('btnClearSelection');
        const hadBox = clearBtn.style.display !== 'none';
        const inp = document.getElementById('commentInput');
        const focusedEmpty = document.activeElement === inp && inp.value === '';
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
        const undone = clearBtn.style.display === 'none';
        return { hadBox, focusedEmpty, undone };
      })()`,
      sessionId
    );
    assert.deepEqual(undoRes, { hadBox: true, focusedEmpty: true, undone: true });

    // 5. Export menu blocks single-key Space playback shortcut while open
    const exportGuardOk = await cdp.eval(
      `(() => {
        const v = document.getElementById('player');
        v.pause();
        document.getElementById('btnExport').click();
        const isOpen = document.getElementById('exportMenu').classList.contains('open');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
        const stillPaused = v.paused;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
        const closedByEsc = !document.getElementById('exportMenu').classList.contains('open');
        return { isOpen, stillPaused, closedByEsc };
      })()`,
      sessionId
    );
    assert.deepEqual(exportGuardOk, { isOpen: true, stillPaused: true, closedByEsc: true });

    // 5b. Read-only Release Check on Refresh: zero hits on boot, clicking #btnRefresh reveals #releaseBanner
    assert.equal(mockReleaseHits, 0, 'must NOT call release check automatically on boot');
    assert.equal(await cdp.eval(`document.getElementById('releaseBanner').classList.contains('visible')`, sessionId), false);
    await cdp.eval(`document.getElementById('btnRefresh').click()`, sessionId);
    const relBannerState = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const b = document.getElementById('releaseBanner');
            if (!b || !b.classList.contains('visible')) return null;
            return { text: b.textContent || '', btnCount: b.querySelectorAll('button, a').length };
          })()`,
          sessionId
        ),
      6000,
      '#releaseBanner visible after clicking Refresh'
    );
    assert.equal(mockReleaseHits, 1, 'clicking Refresh must trigger exactly 1 release check');
    assert.ok(relBannerState.text.includes('9.9.9'), `expected v9.9.9 in release banner: ${relBannerState.text}`);
    assert.ok(relBannerState.btnCount >= 4);
    // Toggle release notes inline and dismiss with Later
    const relInteract = await cdp.eval(
      `(() => {
        const b = document.getElementById('releaseBanner');
        const btns = Array.from(b.querySelectorAll('button'));
        btns[1].click(); // Notes
        const notesTxt = b.querySelector('.release-notes-box')?.textContent || '';
        const btnsAfter = Array.from(b.querySelectorAll('button'));
        btnsAfter[2].click(); // Later
        return { notesTxt, hiddenAfterLater: !b.classList.contains('visible') };
      })()`,
      sessionId
    );
    assert.ok(relInteract.notesTxt.length > 0, 'Notes button must expand release notes');
    assert.equal(relInteract.hiddenAfterLater, true, 'Later button must hide release banner');

    // 5c. System-wide Screen EyeDropper (outside-video color pick) -> inserts #HEX & persists { hex, x: null, y: null }
    await cdp.eval(
      `(() => {
        window.__OrigEyeDropper = window.EyeDropper;
        window.EyeDropper = class MockEyeDropper {
          async open() { return { sRGBHex: '#ff5500' }; }
        };
        document.getElementById('commentInput').value = 'Match brand accent';
        document.getElementById('btnToolEye').click();
      })()`,
      sessionId
    );
    const eyeVal = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const v = document.getElementById('commentInput').value || '';
            return v.includes('#FF5500') ? v : null;
          })()`,
          sessionId
        ),
      4000,
      'screen EyeDropper #FF5500 inserted'
    );
    assert.ok(eyeVal.includes('#FF5500'));
    await cdp.eval(
      `(() => {
        window.EyeDropper = window.__OrigEyeDropper;
        document.getElementById('btnSubmit').click();
      })()`,
      sessionId
    );
    const eyeItem = await waitUntil(() => {
      const items = store.listSync();
      return items.find((a) => a.text.includes('Match brand accent')) || null;
    }, 6000, 'screen-picked color_sample persisted on disk');
    assert.deepEqual(eyeItem.color_sample, { hex: '#FF5500' });

    // 6. Resize to 340px narrow Sidecar + open long-filename A/B compare -> verify ZERO clipped buttons!
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 760, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.eval(`window.__va.activateSession({ videoPath: ${JSON.stringify(longCompareClip)}, forCompare: true })`, sessionId);
    const narrowAudit = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const hud = document.getElementById('compareHud');
            if (!hud || !hud.classList.contains('active')) return null;
            const sendRect = document.getElementById('btnSendToAI').getBoundingClientRect();
            const tagBox = document.querySelector('.compare-tag.right').getBoundingClientRect();
            const tagABox = document.getElementById('compareTagA').getBoundingClientRect();
            const vfBox = document.getElementById('videoFrame').getBoundingClientRect();
            const btns = ['btnExitCompare'].map((id) => {
              const r = document.getElementById(id).getBoundingClientRect();
              return { id, w: r.width, h: r.height, right: r.right, insideTag: r.right <= tagBox.right + 1.5 };
            });
            return {
              sendRight: sendRect.right,
              sendW: sendRect.width,
              tagRight: tagBox.right,
              tagAText: document.getElementById('compareTagA').textContent.trim(),
              tagBText: document.getElementById('compareTagB').textContent.trim(),
              aboveVideo: tagABox.bottom <= vfBox.top + 1 && tagBox.bottom <= vfBox.top + 1,
              btns,
            };
          })()`,
          sessionId
        ),
      6000,
      '340px A/B compare layout'
    );
    assert.equal(narrowAudit.tagAText, 'A');
    assert.equal(narrowAudit.tagBText, 'B');
    assert.equal(narrowAudit.aboveVideo, true, `A/B badges must sit above #videoFrame without occluding video: ${JSON.stringify(narrowAudit)}`);
    assert.ok(narrowAudit.sendW > 20 && narrowAudit.sendRight <= 341, `Send to AI clipped at 340px: ${JSON.stringify(narrowAudit)}`);
    for (const b of narrowAudit.btns) {
      assert.ok(b.w > 6 && b.h > 6 && b.insideTag && b.right <= 341, `A/B toolbar button clipped: ${JSON.stringify(b)}`);
    }

    // 6b. Verify 340px transport buttons (Loop/Zoom/Speed) and Export menu stay inside viewport (x <= 341)
    const narrowControls = await cdp.eval(
      `(() => {
        const ids = ['btnLoopRange', 'btnZoomCycle', 'btnSpeedCycle'];
        const rects = ids.map((id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { id, w: r.width, h: r.height, left: r.left, right: r.right };
        });
        document.getElementById('btnExport').click();
        const em = document.getElementById('exportMenu').getBoundingClientRect();
        document.getElementById('btnExport').click();
        return { rects, exportLeft: em.left, exportRight: em.right, exportW: em.width };
      })()`,
      sessionId
    );
    for (const r of narrowControls.rects) {
      assert.ok(r.w > 10 && r.h > 10 && r.left >= -1 && r.right <= 341, `340px transport button clipped: ${JSON.stringify(r)}`);
    }
    assert.ok(
      narrowControls.exportW > 60 && narrowControls.exportLeft >= -1 && narrowControls.exportRight <= 341,
      `340px export menu clipped: ${JSON.stringify(narrowControls)}`
    );

    // 7. Real mouse drag on #compareDivider + real mouse click on #btnExitCompare
    //    (catches any z-index occlusion by #overlay canvas!)
    const divRect = await cdp.eval(
      `(() => {
        const r = document.getElementById('compareDivider').getBoundingClientRect();
        const vf = document.getElementById('videoFrame').getBoundingClientRect();
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, targetX: vf.left + vf.width * 0.25 };
      })()`,
      sessionId
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(divRect.cx), y: Math.round(divRect.cy), button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(divRect.targetX), y: Math.round(divRect.cy), buttons: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(divRect.targetX), y: Math.round(divRect.cy), button: 'left', clickCount: 1 }, sessionId);
    const draggedSplit = await cdp.eval(`window.__va.cmp.split`, sessionId);
    assert.ok(draggedSplit < 0.35, `compareDivider real mouse drag failed (occluded by overlay?): split=${draggedSplit}`);

    const exitCenter = await cdp.eval(
      `(() => {
        const x = document.getElementById('btnExitCompare').getBoundingClientRect();
        return { xx: Math.round(x.left + x.width / 2), xy: Math.round(x.top + x.height / 2) };
      })()`,
      sessionId
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: exitCenter.xx, y: exitCenter.xy, button: 'left', clickCount: 1 }, sessionId);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: exitCenter.xx, y: exitCenter.xy, button: 'left', clickCount: 1 }, sessionId);
    const exitedOk = await cdp.eval(
      `({
        hudActive: document.getElementById('compareHud').classList.contains('active'),
        cmpSid: window.__va.cmp.sid,
        cmpOffset: window.__va.cmp.offsetSec,
      })`,
      sessionId
    );
    assert.deepEqual(exitedOk, { hudActive: false, cmpSid: null, cmpOffset: 0 });

    // 8. Phase 3 E2E: 1-click Built-in Demo in Video Picker -> auto A/B compare + 2 AI diff red boxes + timeline diff segment
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp.eval(`document.getElementById('btnOpenPicker').click()`, sessionId);
    const demoBtnReady = await waitUntil(
      () => cdp.eval(`Boolean(document.getElementById('btnLoadBuiltInDemo'))`, sessionId),
      5000,
      '#btnLoadBuiltInDemo in picker'
    );
    assert.equal(demoBtnReady, true);
    await cdp.eval(`document.getElementById('btnLoadBuiltInDemo').click()`, sessionId);

    const demoDiffState = await waitUntil(
      () =>
        cdp.eval(
          `(() => {
            const hud = document.getElementById('compareHud');
            const diff = window.__va.cmp.autoDiff;
            const marks = document.querySelectorAll('#pinsLayer .diff-tl-mark');
            if (!hud || !hud.classList.contains('active') || !diff || !marks.length) return null;
            const firstKf = Array.isArray(diff.key_frames) && diff.key_frames[0] ? diff.key_frames[0] : null;
            return {
              cmpName: window.__va.cmp.name,
              verdict: diff.verdict,
              regionCount: firstKf && Array.isArray(firstKf.regions) ? firstKf.regions.length : 0,
              tlMarkCount: marks.length,
            };
          })()`,
          sessionId
        ),
      15000,
      'Built-in demo auto A/B compare + AI diff overlay'
    );
    assert.equal(demoDiffState.cmpName, 'demo-v1.mp4');
    assert.ok(demoDiffState.regionCount >= 2, `expected >= 2 distinct red diff boxes on demo pair, got ${JSON.stringify(demoDiffState)}`);
    assert.ok(demoDiffState.tlMarkCount >= 1, `expected >= 1 timeline .diff-tl-mark on demo pair, got ${JSON.stringify(demoDiffState)}`);
    await cdp.eval(`document.querySelector('#pinsLayer .diff-tl-mark').click()`, sessionId);

    // 9. Antigravity Platform Per-Sidecar Gateway + SafeContentFrame (`Origin: null`, `TRANSPORT_WEB_RTC_DATA_CHANNEL`) E2E:
    //    Per `sidecar_sdk/index.mjs:22-25, 219-223`, Antigravity's upstream per-sidecar gateway authenticates EVERY
    //    request except `/preload.js` by requiring `X-Sidecar-Token` or `?token=` BEFORE forwarding to the Node sidecar.
    //    Browser `<link>` / `<script type="module">` subresources carry no `X-Sidecar-Token` header, so Sidecar HTML
    //    must boot cleanly through this authenticating gateway inside an `Origin: null` `SafeContentFrame`!
    const SC_TOKEN = 'e2e-safecontentframe-token-777';
    const authedSidecar = await startRealSidecar(dataDir, dir, SC_TOKEN);
    let gatewaySrv = null;
    let hostSrv = null;
    try {
      const gatewayBlockedPaths = [];
      gatewaySrv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        // Platform gateway preflight + token auth check (matches Antigravity's real per-sidecar gateway)
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
          });
          res.end();
          return;
        }
        const provided = req.headers['x-sidecar-token'] || u.searchParams.get('token') || '';
        if (u.pathname !== '/preload.js' && provided !== SC_TOKEN) {
          gatewayBlockedPaths.push(`${req.method} ${u.pathname}`);
          res.writeHead(401, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify({ error: 'gateway_unauthorized' }));
          return;
        }
        const proxyReq = http.request(
          {
            hostname: '127.0.0.1',
            port: authedSidecar.port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: `127.0.0.1:${authedSidecar.port}` },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
          }
        );
        proxyReq.on('error', () => {
          if (!res.headersSent) {
            try { res.writeHead(502); } catch {}
          }
          try { res.end(); } catch {}
        });
        req.on('error', () => {
          try { proxyReq.destroy(); } catch {}
        });
        req.pipe(proxyReq);
      });
      await new Promise((r) => gatewaySrv.listen(0, '127.0.0.1', r));
      const gwPort = gatewaySrv.address().port;

      const rawSidecarHtml = await (
        await fetch(`http://127.0.0.1:${gwPort}/?token=${encodeURIComponent(SC_TOKEN)}&conversationId=e2e-null-origin-conv`)
      ).text();
      const bootstrapHead =
        `<base href="http://127.0.0.1:${gwPort}/">` +
        `<script>window.__ANTIGRAVITY_SIDECAR_CONFIG__=${JSON.stringify({
          token: SC_TOKEN,
          conversationId: 'e2e-null-origin-conv',
        })};` +
        `window.addEventListener('error',(e)=>window.parent.postMessage({type:'va-e2e-err',msg:String(e.message||'err')},'*'));` +
        `window.addEventListener('unhandledrejection',(e)=>window.parent.postMessage({type:'va-e2e-err',msg:String(e.reason||'rej')},'*'));` +
        `</script>`;
      const probeScript = `<script type="module">
        const poll = setInterval(() => {
          try {
            const btnDemo = document.getElementById('btnLoadBuiltInDemo');
            if (btnDemo && !window.__clickedDemo) {
              window.__clickedDemo = true;
              btnDemo.click();
            }
            const v = document.getElementById('player');
            const hud = document.getElementById('compareHud');
            const bg = getComputedStyle(document.body).backgroundColor;
            if (window.__va && v && v.readyState >= 2 && v.videoWidth > 0 && hud && hud.classList.contains('active')) {
              clearInterval(poll);
              window.parent.postMessage({
                type: 'va-e2e-probe',
                payload: {
                  origin: window.origin,
                  baseURI: document.baseURI,
                  bodyBg: bg,
                  videoWidth: v.videoWidth,
                  videoHeight: v.videoHeight,
                  cmpName: window.__va.cmp.name,
                },
              }, '*');
            }
          } catch (err) {
            window.parent.postMessage({ type: 'va-e2e-err', msg: String(err) }, '*');
          }
        }, 120);
      </script>`;
      const framedHtml = rawSidecarHtml
        .replace('<head>', `<head>${bootstrapHead}`)
        .replace('</body>', `${probeScript}</body>`);
      const escSrcdoc = framedHtml.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const hostPageHtml = `<!DOCTYPE html><html><body><script>
        window.__scErrors = [];
        window.__scProbe = null;
        window.addEventListener('message', (ev) => {
          if (ev.data && ev.data.type === 'va-e2e-err') window.__scErrors.push(ev.data.msg);
          if (ev.data && ev.data.type === 'va-e2e-probe') window.__scProbe = ev.data.payload;
        });
      </script><iframe sandbox="allow-scripts" style="width:960px;height:680px;border:0" srcdoc="${escSrcdoc}"></iframe></body></html>`;

      hostSrv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(hostPageHtml);
      });
      await new Promise((r) => hostSrv.listen(0, '127.0.0.1', r));
      const hostPort = hostSrv.address().port;

      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${hostPort}/` }, sessionId);

      const scResult = await waitUntil(
        () => {
          if (gatewayBlockedPaths.length) {
            throw new Error('Platform gateway 401-blocked subresources: ' + JSON.stringify(gatewayBlockedPaths));
          }
          return cdp.eval(
            `(() => {
              if (window.__scErrors && window.__scErrors.length) {
                throw new Error('SafeContentFrame errors: ' + JSON.stringify(window.__scErrors));
              }
              return window.__scProbe;
            })()`,
            sessionId
          );
        },
        10000,
        'Platform Gateway + SafeContentFrame Origin:null boot + demo video decode'
      );
      assert.deepEqual(gatewayBlockedPaths, [], 'zero unauthenticated subresource requests may hit the platform gateway');
      assert.equal(scResult.origin, 'null', 'sandboxed SafeContentFrame must run with opaque Origin: null');
      assert.ok(scResult.videoWidth > 0 && scResult.videoHeight > 0, `expected decoded video in Origin:null frame: ${JSON.stringify(scResult)}`);
      assert.equal(scResult.cmpName, 'demo-v1.mp4');
    } finally {
      if (hostSrv) {
        try { hostSrv.close(); } catch {}
      }
      if (gatewaySrv) {
        try { gatewaySrv.close(); } catch {}
      }
      killChildTree(authedSidecar.child);
    }

    // 10. Static GitHub Pages Zero-Install Playground (`docs/index.html` + `docs/playground/index.html`) E2E:
    //     Serves `docs/` under `/video-annotator/` (exact mirror of https://github.lvyihang.top/video-annotator/)
    //     with zero Node backend APIs, proving embedded real workbench boots, plays demo-v2.mp4, computes
    //     client-side A/B pixel diff boxes, draws a box + syncs live MCP JSON/prompt, runs Auto-QC, and has zero 404s.
    const docsDir = join(REPO_ROOT, 'docs');
    const docsNotFound = [];
    const docsMime = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.mp4': 'video/mp4',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
    };
    const docsSrv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      let p = u.pathname;
      if (p.startsWith('/video-annotator/')) p = p.slice('/video-annotator'.length);
      else if (p === '/video-annotator') p = '/';
      if (p.endsWith('/')) p += 'index.html';
      const abs = resolve(docsDir, `.${decodeURIComponent(p)}`);
      if (!abs.startsWith(docsDir) || !existsSync(abs)) {
        docsNotFound.push(`${req.method} ${u.pathname}`);
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const buf = readFileSync(abs);
      const ext = abs.slice(abs.lastIndexOf('.')).toLowerCase();
      const mime = docsMime[ext] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const s = Number(m[1]);
          const e = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
          const chunk = buf.subarray(s, e + 1);
          res.writeHead(206, {
            'Content-Type': mime,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${s}-${e}/${buf.length}`,
            'Content-Length': chunk.length,
          });
          res.end(chunk);
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': buf.length });
      res.end(buf);
    });
    try {
      await new Promise((r) => docsSrv.listen(0, '127.0.0.1', r));
      const docsPort = docsSrv.address().port;
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }, sessionId);
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${docsPort}/video-annotator/` }, sessionId);

      const pgReady = await waitUntil(
        () =>
          cdp.eval(
            `(() => {
              const f = document.getElementById('realWorkbenchFrame');
              const doc = f?.contentDocument;
              const win = f?.contentWindow;
              const v = doc?.getElementById('player');
              const hud = doc?.getElementById('compareHud');
              const diff = win?.__va?.cmp?.autoDiff;
              const marks = doc?.querySelectorAll('#pinsLayer .diff-tl-mark');
              const ffVisible = doc?.getElementById('ffmpegBanner')?.classList.contains('visible');
              if (!v || v.readyState < 2 || v.videoWidth <= 0 || !hud?.classList.contains('active') || !diff || !marks?.length) return null;
              return {
                videoWidth: v.videoWidth,
                cmpName: win.__va.cmp.name,
                regionCount: diff.key_frames?.[0]?.regions?.length || 0,
                ffVisible: Boolean(ffVisible),
                parentCards: doc.querySelectorAll('.parent-card').length,
              };
            })()`,
            sessionId
          ),
        20000,
        'static docs/ zero-install playground boot + client-side A/B diff'
      );
      assert.equal(pgReady.videoWidth, 1280);
      assert.equal(pgReady.cmpName, 'demo-v1.mp4');
      assert.ok(pgReady.regionCount >= 2, `expected >= 2 browser pixel diff regions, got ${JSON.stringify(pgReady)}`);
      assert.equal(pgReady.ffVisible, false, 'FFmpeg install banner must stay hidden in zero-install browser playground');
      assert.equal(pgReady.parentCards, 2);

      // Submit a note + approve 1 parent card + run Auto-QC inside static playground
      await cdp.eval(
        `(() => {
          const doc = document.getElementById('realWorkbenchFrame').contentDocument;
          const inp = doc.getElementById('commentInput');
          inp.value = 'Docs playground E2E note';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          doc.getElementById('btnSubmit').click();
          doc.querySelector('.parent-card .approve')?.click();
          document.getElementById('pgRunQcBtn').click();
        })()`,
        sessionId
      );
      const pgAfter = await waitUntil(
        () =>
          cdp.eval(
            `(() => {
              const out = document.getElementById('pgLiveOutput')?.textContent || '';
              const doc = document.getElementById('realWorkbenchFrame').contentDocument;
              const qcOpen = doc.getElementById('qcPanel')?.classList.contains('visible');
              const pCards = doc.querySelectorAll('.parent-card').length;
              if (!out.includes('Docs playground E2E note') || !qcOpen || pCards !== 1) return null;
              return { ok: true, pCards, qcOpen };
            })()`,
            sessionId
          ),
        10000,
        'static docs playground live MCP sync + parent approve + Auto-QC'
      );
      assert.deepEqual(pgAfter, { ok: true, pCards: 1, qcOpen: true });

      // Playground regression guard: click timeline zoom (1x -> zoomed) AND wait past 2.6s /api/rev poll
      // to verify parent-review approve NEVER wipes user notes and zoom throws zero errors
      await cdp.eval(
        `(() => {
          const doc = document.getElementById('realWorkbenchFrame').contentDocument;
          doc.getElementById('btnZoomCycle').click();
        })()`,
        sessionId
      );
      await new Promise((r) => setTimeout(r, 2700));
      const pgStillIntact = await cdp.eval(
        `(() => {
          const doc = document.getElementById('realWorkbenchFrame').contentDocument;
          const out = document.getElementById('pgLiveOutput')?.textContent || '';
          const mp4Btn = doc.querySelector('#exportMenu button[data-export="burned_mp4"]');
          return {
            hasNoteInOutput: out.includes('Docs playground E2E note'),
            noteCount: doc.querySelectorAll('.comment-card').length,
            mp4Hidden: Boolean(mp4Btn && mp4Btn.style.display === 'none'),
          };
        })()`,
        sessionId
      );
      assert.equal(pgStillIntact.hasNoteInOutput, true, 'Playground user note must survive /api/rev poll after parent review');
      assert.equal(pgStillIntact.mp4Hidden, true, 'Playground must hide unsupported local-FFmpeg burned_mp4 export option');
      assert.ok(pgStillIntact.noteCount >= 1, `Playground comment card wiped after rev poll: ${JSON.stringify(pgStillIntact)}`);
      assert.deepEqual(docsNotFound, [], `Static docs/ playground had 404s: ${JSON.stringify(docsNotFound)}`);
    } finally {
      try { docsSrv.close(); } catch {}
    }

    assert.deepEqual(uncaught, [], `Uncaught browser JS exceptions: ${JSON.stringify(uncaught)}`);
  } finally {
    if (cdp) cdp.close();
    if (mockReleaseSrv) {
      try { mockReleaseSrv.close(); } catch {}
    }
    killChildTree(chrome?.child);
    killChildTree(sidecar?.child);
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
