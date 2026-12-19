#!/usr/bin/env node
/**
 * Reproducible, zero-dependency generator for the Playwright UI Flicker Demo Kit.
 *
 * Generates three compact, realistic artifacts in this directory:
 *   - ui-flicker-bug.mp4  (1280x720, 30fps, 3.0s = 90 frames)
 *       1. aba_flicker   @ t=1.20s (frames 36-37): 2-frame hydration error flash
 *       2. motion_stall  @ t=1.90s (frames 57-59): 3-frame main-thread drawer stall
 *       3. instant_jump  @ t=2.40s (frame 72):     1-frame 38px CLS layout shift
 *   - ui-fixed.mp4        (1280x720, 30fps, 3.0s = 90 frames, clean baseline)
 *   - trace.zip           (Playwright v1.x-compatible NDJSON trace anchored to the clip)
 *
 * Requirements: Node.js 20+, FFmpeg, and a local Chromium/Chrome binary.
 * Zero npm dependencies. Zero cloud calls.
 *
 * Usage:
 *   node examples/playwright-flicker-demo/generate_demo.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;
const TOTAL_FRAMES = 90;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Pure-Node stored ZIP writer (zero dependencies). */
function createStoredZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const sum = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // stored (no compression)
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function whichBin(name) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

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
  ].filter(Boolean);

  for (const c of candidates) {
    if (c.includes('/') || c.includes('\\')) {
      if (existsSync(c)) return c;
    } else {
      const found = whichBin(c);
      if (found) return found;
    }
  }

  // Fallback to locally installed Playwright Chromium caches if present
  const home = process.env.HOME || '';
  const pwRoot = join(home, 'Library', 'Caches', 'ms-playwright');
  const pwLinux = join(home, '.cache', 'ms-playwright');
  for (const root of [pwRoot, pwLinux]) {
    if (!existsSync(root)) continue;
    for (const dir of readdirSync(root).sort().reverse()) {
      const tries = [
        join(root, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        join(root, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        join(root, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(root, dir, 'chrome-linux', 'chrome'),
        join(root, dir, 'chrome-linux64', 'chrome'),
      ];
      for (const t of tries) {
        if (existsSync(t)) return t;
      }
    }
  }
  return null;
}

/** Minimal pure-Node RFC 6455 WebSocket CDP client (Node 20+). */
class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP socket closed'));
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
        rejectClient(new Error('CDP handshake timeout'));
      }, 15000);
      sock.once('error', (err) => {
        clearTimeout(timer);
        rejectClient(err);
      });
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
        sock.off('data', onHandshake);
        clearTimeout(timer);
        const header = handshake.slice(0, idx).toString('ascii');
        if (!/^HTTP\/1\.1 101 /m.test(header)) {
          sock.destroy();
          rejectClient(new Error(`CDP upgrade failed: ${header.split('\r\n')[0]}`));
          return;
        }
        const client = new CdpClient(sock);
        const rest = handshake.slice(idx + 4);
        if (rest.length) client.#onData(rest);
        resolveClient(client);
      };
      sock.on('data', onHandshake);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    const mask = randomBytes(4);
    let head;
    if (payload.length < 126) {
      head = Buffer.alloc(2);
      head[0] = 0x81;
      head[1] = 0x80 | payload.length;
    } else if (payload.length < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x81;
      head[1] = 0x80 | 126;
      head.writeUInt16BE(payload.length, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x81;
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, masked]));
    return new Promise((resolveMsg, rejectMsg) => {
      this.pending.set(id, { resolve: resolveMsg, reject: rejectMsg });
    });
  }

  close() {
    this.socket.destroy();
  }

  #onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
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
      if (this.buf.length < offset + len) return;
      const payload = this.buf.slice(offset, offset + len);
      this.buf = this.buf.slice(offset + len);
      if (opcode === 0x08) {
        this.socket.end();
        return;
      }
      if (opcode === 0x01) {
        let msg;
        try {
          msg = JSON.parse(payload.toString('utf8'));
        } catch {
          continue;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      }
    }
  }
}

async function launchChromium(chromeBin, profileDir) {
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-sync',
      '--hide-scrollbars',
      '--mute-audio',
      `--window-size=${WIDTH},${HEIGHT}`,
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stderr = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for DevTools URL:\n${stderr}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chromium exited early (${code}):\n${stderr}`));
    });
  });

  const port = new URL(wsUrl).port;
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    proc.kill('SIGTERM');
    throw new Error('Could not find Chromium page target');
  }
  const cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return { proc, cdp };
}

/** Authentic calm Stripe/Linear-style Billing Settings HTML (zero gradients, zero neon). */
function buildHtmlDocument() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Ledgerly — Billing Settings</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #f6f7f9;
    color: #111827;
    -webkit-font-smoothing: antialiased;
    font-size: 14px;
    line-height: 1.45;
  }
  .app {
    display: flex;
    width: 100%;
    height: 100%;
    position: relative;
  }
  .sidebar {
    width: 224px;
    background: #fbfcfd;
    border-right: 1px solid #e5e7eb;
    padding: 18px 14px;
    display: flex;
    flex-direction: column;
    gap: 20px;
    flex-shrink: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 2px 8px;
    font-weight: 600;
    font-size: 15px;
    color: #111827;
    letter-spacing: -0.01em;
  }
  .brand-mark {
    width: 22px;
    height: 22px;
    border-radius: 5px;
    background: #111827;
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    font-weight: 700;
  }
  .nav-group { display: flex; flex-direction: column; gap: 2px; }
  .nav-label {
    font-size: 11px;
    font-weight: 600;
    color: #6b7280;
    padding: 4px 10px 6px;
    letter-spacing: 0.02em;
  }
  .nav-item {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 10px;
    border-radius: 6px;
    color: #4b5563;
    font-size: 13.5px;
    font-weight: 500;
  }
  .nav-item.active {
    background: #eef2f6;
    color: #111827;
    font-weight: 600;
  }
  .nav-dot {
    width: 14px;
    height: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #6b7280;
  }
  .nav-item.active .nav-dot { color: #111827; }
  .main-wrap {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .topbar {
    height: 54px;
    background: #ffffff;
    border-bottom: 1px solid #e5e7eb;
    padding: 0 32px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .crumbs { font-size: 13px; color: #6b7280; }
  .crumbs strong { color: #111827; font-weight: 600; }
  .user-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #374151;
  }
  .avatar {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: #e5e7eb;
    color: #1f2937;
    font-size: 11px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .content {
    padding: 28px 40px;
    max-width: 960px;
    width: 100%;
    position: relative;
  }
  .page-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    margin-bottom: 20px;
  }
  h1 {
    font-size: 22px;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: #111827;
  }
  .subtitle {
    margin-top: 3px;
    font-size: 13.5px;
    color: #6b7280;
  }
  .btn-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    height: 36px;
    padding: 0 16px;
    border-radius: 7px;
    background: #111827;
    color: #ffffff;
    border: 1px solid #111827;
    font-size: 13.5px;
    font-weight: 500;
    letter-spacing: -0.005em;
  }
  .btn-primary.pressed {
    background: #1f2937;
    transform: translateY(1px);
  }
  .btn-primary.saving {
    background: #374151;
    border-color: #374151;
  }
  .btn-primary.saved {
    background: #15803d;
    border-color: #15803d;
  }
  .btn-secondary {
    height: 32px;
    padding: 0 12px;
    border-radius: 6px;
    background: #ffffff;
    color: #111827;
    border: 1px solid #d1d5db;
    font-size: 13px;
    font-weight: 500;
  }
  .status-slot {
    height: 46px;
    margin-bottom: 16px;
    position: relative;
  }
  .status-normal {
    height: 46px;
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 8px;
    padding: 0 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    color: #374151;
  }
  .status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    background: #f0fdf4;
    color: #166534;
    border: 1px solid #bbf7d0;
    font-size: 12px;
    font-weight: 500;
  }
  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: #16a34a;
  }
  /* Hydration double-render error flash (frames 36-37 in bug clip only) */
  .hydration-flash {
    position: absolute;
    left: -6px;
    right: -6px;
    top: -12px;
    height: 112px;
    border-radius: 8px;
    background: #b91c1c;
    border: 2px solid #7f1d1d;
    color: #ffffff;
    padding: 16px 20px;
    display: none;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    z-index: 20;
  }
  .hydration-flash.visible { display: flex; }
  .hydration-flash strong { font-size: 15px; font-weight: 650; }
  .hydration-flash span { font-size: 13px; color: #fee2e2; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }

  /* CLS banner that pops in unreserved on frame 72 in bug clip */
  .cls-banner {
    height: 0;
    overflow: hidden;
    margin-bottom: 0;
    border-radius: 8px;
    background: #eff6ff;
    border: 0 solid #bfdbfe;
    color: #1e3a8a;
    padding: 0 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
  }
  .cls-banner.open {
    height: 44px;
    margin-bottom: 14px;
    border-width: 1px;
  }
  .cls-link { color: #1d4ed8; font-weight: 500; }

  .card {
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 10px;
    padding: 20px 22px;
    margin-bottom: 16px;
  }
  .plan-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  .plan-title { font-size: 16px; font-weight: 650; color: #111827; }
  .plan-meta { font-size: 13px; color: #6b7280; margin-top: 2px; }
  .plan-price { text-align: right; }
  .plan-price strong { font-size: 20px; font-weight: 650; letter-spacing: -0.02em; color: #111827; }
  .plan-price span { font-size: 12.5px; color: #6b7280; display: block; }
  .meter-track {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: #f1f5f9;
    overflow: hidden;
    margin-bottom: 8px;
  }
  .meter-fill {
    width: 60%;
    height: 100%;
    border-radius: 999px;
    background: #2563eb;
  }
  .meter-foot {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: #6b7280;
  }
  .form-title { font-size: 14.5px; font-weight: 600; color: #111827; margin-bottom: 14px; }
  .form-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px 18px;
  }
  .field label {
    display: block;
    font-size: 12.5px;
    font-weight: 500;
    color: #374151;
    margin-bottom: 5px;
  }
  .input {
    height: 36px;
    padding: 0 11px;
    border: 1px solid #d1d5db;
    border-radius: 6px;
    background: #ffffff;
    color: #111827;
    font-size: 13px;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .input-muted { color: #6b7280; font-size: 12px; }
  .checkbox-row {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 9px;
    margin-top: 2px;
    font-size: 13px;
    color: #374151;
  }
  .check {
    width: 15px;
    height: 15px;
    border-radius: 4px;
    background: #111827;
    color: #ffffff;
    font-size: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  /* Slide-over confirmation drawer (dark crisp neutral panel, zero glass/glow) */
  .drawer {
    position: absolute;
    top: 0;
    right: 0;
    width: 420px;
    height: 720px;
    background: #111827;
    color: #f9fafb;
    border-left: 1px solid #1f2937;
    padding: 28px 26px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    transform: translateX(420px);
    z-index: 30;
  }
  .drawer-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: #86efac;
    font-weight: 500;
    margin-bottom: 12px;
  }
  .drawer h2 { font-size: 20px; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 6px; }
  .drawer p { font-size: 13px; color: #9ca3af; margin-bottom: 22px; }
  .summary-list {
    border-top: 1px solid #1f2937;
  }
  .summary-item {
    display: flex;
    justify-content: space-between;
    padding: 13px 0;
    border-bottom: 1px solid #1f2937;
    font-size: 13px;
  }
  .summary-item .k { color: #9ca3af; }
  .summary-item .v { color: #f9fafb; font-weight: 500; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .drawer-foot {
    border-top: 1px solid #1f2937;
    padding-top: 16px;
    font-size: 12px;
    color: #9ca3af;
    display: flex;
    justify-content: space-between;
  }

  /* Crisp native-looking pointer cursor */
  .cursor {
    position: absolute;
    left: 0;
    top: 0;
    width: 22px;
    height: 22px;
    z-index: 50;
    pointer-events: none;
    transform: translate(680px, 410px);
  }
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">L</div><span>Ledgerly</span></div>
    <div class="nav-group">
      <div class="nav-label">Workspace</div>
      <div class="nav-item"><span class="nav-dot">&#9633;</span>Overview</div>
      <div class="nav-item"><span class="nav-dot">&#9673;</span>Usage</div>
      <div class="nav-item"><span class="nav-dot">&#9675;</span>Team</div>
    </div>
    <div class="nav-group">
      <div class="nav-label">Settings</div>
      <div class="nav-item active"><span class="nav-dot">&#9632;</span>Billing</div>
      <div class="nav-item"><span class="nav-dot">&#9672;</span>API Keys</div>
      <div class="nav-item"><span class="nav-dot">&#9671;</span>Security</div>
    </div>
  </aside>

  <div class="main-wrap">
    <header class="topbar">
      <div class="crumbs">Settings &nbsp;/&nbsp; <strong>Billing</strong></div>
      <div class="user-pill">
        <div class="avatar">NL</div>
        <span>nina@ledgerly.app</span>
      </div>
    </header>

    <main class="content">
      <div class="page-head">
        <div>
          <h1>Billing</h1>
          <div class="subtitle">Manage your plan, invoice email, and payment defaults.</div>
        </div>
        <button id="save-btn" class="btn-primary" data-testid="save-billing">Save changes</button>
      </div>

      <div class="status-slot">
        <div class="status-normal">
          <div style="display:flex;align-items:center;gap:12px;">
            <span class="status-badge"><span class="status-dot"></span>Active</span>
            <span>Billing cycle: <strong>Monthly</strong></span>
          </div>
          <span style="color:#6b7280;">Next invoice Jan 1, 2027 &middot; $588.00</span>
        </div>
        <div id="hydration-flash" class="hydration-flash">
          <strong>Sync error: server billing cycle mismatch</strong>
          <span>Hydration failed: server rendered text did not match client (&quot;Monthly&quot; vs &quot;Error&quot;)</span>
        </div>
      </div>

      <div id="cls-banner" class="cls-banner">
        <span>Switch to annual billing and save 20% ($1,411/year) on 12 active seats.</span>
        <span class="cls-link">View annual pricing</span>
      </div>

      <section class="card" data-testid="current-plan-card">
        <div class="plan-row">
          <div>
            <div class="plan-title">Team Plan</div>
            <div class="plan-meta">12 active seats &middot; $49 per seat / month</div>
          </div>
          <div class="plan-price">
            <strong>$588.00</strong>
            <span>per month</span>
          </div>
        </div>
        <div class="meter-track"><div class="meter-fill"></div></div>
        <div class="meter-foot">
          <span>12 of 20 seats assigned</span>
          <span>Renews automatically</span>
        </div>
      </section>

      <section class="card">
        <div class="form-title">Invoice details</div>
        <div class="form-grid">
          <div class="field">
            <label>Billing email</label>
            <div class="input"><span>billing@northstar.co</span></div>
          </div>
          <div class="field">
            <label>Tax ID / VAT</label>
            <div class="input"><span>US-94-2817403</span></div>
          </div>
          <div class="field">
            <label>Payment method</label>
            <div class="input"><span>Visa ending in 4242</span><span class="input-muted">09/2028</span></div>
          </div>
          <div class="field">
            <label>Purchase order</label>
            <div class="input"><span style="color:#6b7280;">Optional reference</span></div>
          </div>
          <div class="checkbox-row">
            <div class="check">&#10003;</div>
            <span>Send PDF invoices automatically to finance@northstar.co</span>
          </div>
        </div>
      </section>
    </main>
  </div>

  <aside id="drawer" class="drawer" data-testid="billing-saved-drawer">
    <div>
      <div class="drawer-eyebrow">&#10003; Changes saved</div>
      <h2>Billing defaults updated</h2>
      <p>Your updated invoice settings apply to the next billing cycle starting Jan 1, 2027.</p>
      <div class="summary-list">
        <div class="summary-item"><span class="k">Plan</span><span class="v">Team (12 seats)</span></div>
        <div class="summary-item"><span class="k">Billing email</span><span class="v">billing@northstar.co</span></div>
        <div class="summary-item"><span class="k">Payment method</span><span class="v">Visa •••• 4242</span></div>
        <div class="summary-item"><span class="k">PDF invoices</span><span class="v">Enabled</span></div>
        <div class="summary-item"><span class="k">Next charge</span><span class="v">$588.00 USD</span></div>
      </div>
    </div>
    <div class="drawer-foot">
      <span>PATCH /api/v1/billing/settings</span>
      <span>200 OK</span>
    </div>
  </aside>

  <svg id="cursor" class="cursor" viewBox="0 0 24 24" fill="none">
    <path d="M4 2.5L19.5 11.2L11.8 12.6L8.4 19.8L4 2.5Z" fill="#111827" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>
</div>

<script>
  window.setFrame = function (frame, isBug) {
    const saveBtn = document.getElementById('save-btn');
    const flash = document.getElementById('hydration-flash');
    const clsBanner = document.getElementById('cls-banner');
    const drawer = document.getElementById('drawer');
    const cursor = document.getElementById('cursor');

    // Cursor glides calmly to the Save changes button between frames 4..24
    const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const cursorT = Math.max(0, Math.min(1, (frame - 4) / 20));
    const ce = easeInOut(cursorT);
    const cx = 680 + (1134 - 680) * ce;
    const cy = 410 + (100 - 410) * ce;
    cursor.style.transform = 'translate(' + cx.toFixed(1) + 'px, ' + cy.toFixed(1) + 'px)';

    // Button click feedback (frames 28..33 pressed/saving, 42+ saved)
    saveBtn.className = 'btn-primary';
    saveBtn.textContent = 'Save changes';
    if (frame >= 28 && frame <= 30) {
      saveBtn.className = 'btn-primary pressed';
    } else if (frame >= 31 && frame <= 41) {
      saveBtn.className = 'btn-primary saving';
      saveBtn.textContent = 'Saving...';
    } else if (frame >= 42) {
      saveBtn.className = 'btn-primary saved';
      saveBtn.textContent = 'Saved';
    }

    // Defect 1: 2-frame ABA flicker (frames 36-37) in bug clip only
    if (isBug && (frame === 36 || frame === 37)) {
      flash.className = 'hydration-flash visible';
    } else {
      flash.className = 'hydration-flash';
    }

    // Defect 2: Drawer slide-in from frame 48..66
    // Bug clip stalls identically at frames 57, 58, 59 (3 frames frozen mid-slide).
    // Fixed clip slides smoothly at a steady crisp velocity (linear-plus-tiny-ease)
    // so there are no false-positive mid-motion stalls.
    let drawerProgress = 0;
    if (frame >= 48) {
      const df = isBug && (frame === 57 || frame === 58 || frame === 59) ? 56 : frame;
      const raw = Math.max(0, Math.min(1, (df - 48) / 14));
      drawerProgress = raw;
    }
    const tx = 420 * (1 - drawerProgress);
    drawer.style.transform = 'translateX(' + tx.toFixed(2) + 'px)';

    // Defect 3: Instant 1-frame CLS layout shift at frame 72 in bug clip only
    // Fixed clip reserves the banner slot from frame 0 (zero layout shift).
    if (!isBug || frame >= 72) {
      clsBanner.className = 'cls-banner open';
    } else {
      clsBanner.className = 'cls-banner';
    }
  };
  window.setFrame(0, false);
</script>
</body>
</html>`;
}

async function renderClip({ chromeBin, ffmpegBin, isBug, outPath }) {
  const workDir = mkdtempSync(join(tmpdir(), 'va-demo-gen-'));
  const profileDir = join(workDir, 'profile');
  const frameDir = join(workDir, 'frames');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(frameDir, { recursive: true });

  const { proc, cdp } = await launchChromium(chromeBin, profileDir);
  try {
    const htmlPath = join(workDir, 'scene.html');
    writeFileSync(htmlPath, buildHtmlDocument(), 'utf8');
    await cdp.send('Page.navigate', { url: `file://${htmlPath}` });
    await new Promise((r) => setTimeout(r, 250));

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      await cdp.send('Runtime.evaluate', {
        expression: `window.setFrame(${f}, ${isBug ? 'true' : 'false'}); true;`,
        returnByValue: true,
      });
      // Wait for paint commit on Chromium compositor
      await cdp.send('Runtime.evaluate', {
        expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
        awaitPromise: true,
      });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const file = join(frameDir, `frame_${String(f).padStart(4, '0')}.png`);
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
    }

    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-framerate', String(FPS),
        '-i', join(frameDir, 'frame_%04d.png'),
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '24',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-an',
        outPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
  } finally {
    cdp.close();
    if (proc.exitCode === null) {
      await new Promise((done) => {
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          done();
        }, 1500);
        timer.unref();
        proc.once('exit', () => { clearTimeout(timer); done(); });
        try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); done(); }
      });
    }
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort cleanup of temp Chromium profile dir.
    }
  }
}

function buildTraceZip() {
  const baseWall = 1766124000000; // 2025-12-19T06:00:00.000Z (deterministic)
  const baseMono = 10000; // ms
  const at = (sec) => ({
    wallTime: Math.round(baseWall + sec * 1000),
    monotonicTime: Math.round(baseMono + sec * 1000),
  });

  const events = [
    {
      type: 'context-options',
      version: 6,
      origin: 'library',
      browserName: 'chromium',
      title: 'tests/billing.spec.ts > updates billing settings',
      options: {
        viewport: { width: WIDTH, height: HEIGHT },
        recordVideo: { dir: 'test-results', size: { width: WIDTH, height: HEIGHT } },
      },
      ...at(0),
    },
    {
      type: 'before',
      callId: 'call@1',
      title: 'page.goto',
      class: 'Frame',
      method: 'goto',
      apiName: 'page.goto',
      params: { url: 'http://127.0.0.1:4173/settings/billing' },
      startTime: baseMono + 20,
      ...at(0.02),
    },
    {
      type: 'after',
      callId: 'call@1',
      endTime: baseMono + 180,
      ...at(0.18),
    },
    {
      type: 'before',
      callId: 'call@2',
      title: 'locator.click',
      class: 'Frame',
      method: 'click',
      apiName: 'locator.click',
      params: { selector: 'button[data-testid="save-billing"]', strict: true },
      startTime: baseMono + 900,
      ...at(0.9),
    },
    {
      type: 'after',
      callId: 'call@2',
      endTime: baseMono + 1050,
      ...at(1.05),
    },
    {
      type: 'console',
      messageType: 'error',
      text: 'Hydration failed: server rendered text did not match client ("Monthly" vs "Error") in <BillingStatusBanner />',
      location: { url: 'http://127.0.0.1:4173/assets/billing-4f8c2a.js', lineNumber: 214, columnNumber: 18 },
      time: baseMono + 1120,
      ...at(1.12),
    },
    {
      type: 'event',
      class: 'Page',
      method: 'pageerror',
      params: {
        error: {
          name: 'Error',
          message: 'Minified React error #418; Hydration failed because the server rendered HTML did not match the client.',
          stack: 'Error: Minified React error #418\n    at BillingStatusBanner (billing-4f8c2a.js:214:18)',
        },
      },
      time: baseMono + 1150,
      ...at(1.15),
    },
    {
      type: 'before',
      callId: 'call@3',
      title: 'locator.waitFor',
      class: 'Frame',
      method: 'waitForSelector',
      apiName: 'locator.waitFor',
      params: { selector: '[data-testid="billing-saved-drawer"]', state: 'visible' },
      startTime: baseMono + 1600,
      ...at(1.6),
    },
    {
      type: 'console',
      messageType: 'warning',
      text: 'Long animation frame detected: 100ms blocked on main thread (recalculateStyle during drawer transition)',
      location: { url: 'http://127.0.0.1:4173/assets/drawer-91d0e4.js', lineNumber: 88, columnNumber: 6 },
      time: baseMono + 1860,
      ...at(1.86),
    },
    {
      type: 'after',
      callId: 'call@3',
      endTime: baseMono + 2100,
      ...at(2.1),
    },
    {
      type: 'console',
      messageType: 'warning',
      text: 'Layout shift (CLS 0.14): [data-testid="current-plan-card"] shifted +38px without reserved space',
      location: { url: 'http://127.0.0.1:4173/assets/billing-4f8c2a.js', lineNumber: 302, columnNumber: 12 },
      time: baseMono + 2380,
      ...at(2.38),
    },
  ];

  const network = [
    {
      type: 'resource-snapshot',
      snapshot: {
        request: { method: 'PATCH', url: 'http://127.0.0.1:4173/api/v1/billing/settings' },
        response: { status: 200, statusText: 'OK' },
        time: 142,
      },
    },
  ];

  return createStoredZipBuffer([
    { name: '0-trace.trace', content: `${events.map((e) => JSON.stringify(e)).join('\n')}\n` },
    { name: '0-trace.network', content: `${network.map((e) => JSON.stringify(e)).join('\n')}\n` },
  ]);
}

async function main() {
  const ffmpegBin = whichBin('ffmpeg');
  if (!ffmpegBin) throw new Error('ffmpeg not found in PATH');
  const chromeBin = findChromiumBinary();
  if (!chromeBin) throw new Error('No Chromium/Chrome binary found. Set VA_CHROME_BIN or install Chromium.');

  const outBug = resolve(__dirname, 'ui-flicker-bug.mp4');
  const outFixed = resolve(__dirname, 'ui-fixed.mp4');
  const outTrace = resolve(__dirname, 'trace.zip');

  console.log(`Using Chromium: ${chromeBin}`);
  console.log(`Using FFmpeg:   ${ffmpegBin}`);

  await renderClip({ chromeBin, ffmpegBin, isBug: true, outPath: outBug });
  await renderClip({ chromeBin, ffmpegBin, isBug: false, outPath: outFixed });
  writeFileSync(outTrace, buildTraceZip());

  const bugSize = statSync(outBug).size;
  const fixedSize = statSync(outFixed).size;
  const traceSize = statSync(outTrace).size;
  console.log(`Wrote ui-flicker-bug.mp4 (${(bugSize / 1024).toFixed(1)} KiB)`);
  console.log(`Wrote ui-fixed.mp4       (${(fixedSize / 1024).toFixed(1)} KiB)`);
  console.log(`Wrote trace.zip          (${(traceSize / 1024).toFixed(1)} KiB)`);
  console.log(`Total size:              (${((bugSize + fixedSize + traceSize) / 1024).toFixed(1)} KiB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
