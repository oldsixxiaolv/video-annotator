/**
 * Deterministic test suite for:
 *   - lib/temporal_defects.mjs  (pure frame-sequence math + FFmpeg CLI integration)
 *   - lib/playwright_trace.mjs  (pure-Node ZIP reader/writer, trace parser, correlator)
 *   - bin/video-annotator.mjs   (`defects` CLI subcommand + `--trace` + `--fail-on`)
 *   - examples/playwright-flicker-demo/ (real Chrome-rendered fixture & trace.zip)
 *
 * Pure Node.js 20+ ESM, zero external dependencies.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync } from 'node:zlib';
import {
  correlateEventsWithTime,
  createStoredZipBuffer,
  parsePlaywrightTrace,
  readZipEntries,
} from '../lib/playwright_trace.mjs';
import { analyzeFrameSequenceDefects } from '../lib/temporal_defects.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const BIN_PATH = join(REPO_ROOT, 'bin', 'video-annotator.mjs');
const DEMO_DIR = join(REPO_ROOT, 'examples', 'playwright-flicker-demo');
const BUG_MP4 = join(DEMO_DIR, 'ui-flicker-bug.mp4');
const FIXED_MP4 = join(DEMO_DIR, 'ui-fixed.mp4');
const TRACE_ZIP = join(DEMO_DIR, 'trace.zip');

/** Create an rgb24 frame filled with a solid color. */
function makeFrame(width, height, r = 240, g = 242, b = 245) {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
  }
  return buf;
}

/** Draw a filled rectangle onto an rgb24 frame in-place. */
function fillRect(buf, width, height, x, y, w, h, r, g, b) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.floor(x + w));
  const y1 = Math.min(height, Math.floor(y + h));
  for (let py = y0; py < y1; py++) {
    let off = (py * width + x0) * 3;
    for (let px = x0; px < x1; px++) {
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      off += 3;
    }
  }
  return buf;
}

/** Build a minimal deflate (method 8) single-entry ZIP buffer for decoder testing. */
function createDeflateZipBuffer(name, text) {
  const nameBuf = Buffer.from(name, 'utf8');
  const raw = Buffer.from(text, 'utf8');
  const comp = deflateRawSync(raw);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0800, 6);
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0x0800, 8);
  cdh.writeUInt16LE(8, 10); // deflate
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);

  const cdOffset = lfh.length + nameBuf.length + comp.length;
  const cdSize = cdh.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, comp, cdh, nameBuf, eocd]);
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN_PATH, ...args], {
      cwd: REPO_ROOT,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: Number(err.code ?? 1), stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

test('analyzeFrameSequenceDefects detects 1-frame and 2-frame aba_flicker', () => {
  const W = 128;
  const H = 72;
  const base = makeFrame(W, H, 245, 246, 248);

  // 1-frame flash at frame 4
  const seq1 = Array.from({ length: 10 }, () => Buffer.from(base));
  fillRect(seq1[4], W, H, 20, 16, 48, 20, 200, 30, 30);
  const res1 = analyzeFrameSequenceDefects(seq1, W, H, { fps: 30 });
  assert.equal(res1.summary.aba_flicker, 1);
  assert.equal(res1.summary.motion_stall, 0);
  assert.equal(res1.summary.instant_jump, 0);
  assert.equal(res1.defects[0].frame, 4);
  assert.equal(res1.defects[0].end_frame, 4);

  // 2-frame flash at frames 5-6
  const seq2 = Array.from({ length: 12 }, () => Buffer.from(base));
  fillRect(seq2[5], W, H, 24, 16, 56, 20, 185, 28, 28);
  fillRect(seq2[6], W, H, 24, 16, 56, 20, 185, 28, 28);
  const res2 = analyzeFrameSequenceDefects(seq2, W, H, { fps: 30 });
  assert.equal(res2.summary.aba_flicker, 1);
  assert.equal(res2.defects[0].frame, 5);
  assert.equal(res2.defects[0].end_frame, 6);
  assert.ok(res2.defects[0].bbox_norm.w < 0.85);
});

test('analyzeFrameSequenceDefects detects motion_stall sandwiched inside active motion', () => {
  const W = 128;
  const H = 72;
  const frames = [];
  // High-contrast vertical panel sliding smoothly, then stalling for 3 frames (frames 6, 7, 8)
  const positions = [20, 32, 44, 56, 68, 80, 80, 80, 80, 92, 104, 116];
  for (const x of positions) {
    const f = makeFrame(W, H, 245, 246, 248);
    fillRect(f, W, H, x, 0, 128 - x, H, 18, 24, 38);
    frames.push(f);
  }
  const res = analyzeFrameSequenceDefects(frames, W, H, { fps: 30 });
  assert.equal(res.summary.motion_stall, 1);
  assert.equal(res.summary.aba_flicker, 0);
  const stall = res.defects.find((d) => d.kind === 'motion_stall');
  assert.ok(stall);
  assert.equal(stall.frame, 5);
  assert.equal(stall.end_frame, 8);
});

test('analyzeFrameSequenceDefects detects instant_jump and ignores smooth motion', () => {
  const W = 128;
  const H = 72;
  const frames = [];
  for (let i = 0; i < 12; i++) {
    const f = makeFrame(W, H, 248, 248, 250);
    const y = i < 6 ? 12 : 36; // abrupt 24px vertical CLS jump at frame 6
    fillRect(f, W, H, 24, y, 64, 24, 20, 32, 56);
    frames.push(f);
  }
  const res = analyzeFrameSequenceDefects(frames, W, H, { fps: 30 });
  assert.equal(res.summary.instant_jump, 1);
  assert.equal(res.summary.aba_flicker, 0);
  assert.equal(res.summary.motion_stall, 0);
  const jump = res.defects[0];
  assert.equal(jump.frame, 6);
  assert.equal(jump.end_frame, 6);

  // Smooth linear slide produces zero defects
  const smooth = [];
  for (let i = 0; i < 16; i++) {
    const f = makeFrame(W, H, 248, 248, 250);
    fillRect(f, W, H, 8 + i * 6, 16, 36, 40, 20, 32, 56);
    smooth.push(f);
  }
  const smoothRes = analyzeFrameSequenceDefects(smooth, W, H, { fps: 30 });
  assert.equal(smoothRes.summary.total, 0);
  assert.equal(smoothRes.summary.status, 'ok');
});

test('analyzeFrameSequenceDefects ignores full-frame cuts, uniform fades, static holds, and minor noise', () => {
  const W = 128;
  const H = 72;

  // Full-frame scene cut (white -> dark -> white) must not flag aba_flicker or instant_jump
  const cutSeq = [
    makeFrame(W, H, 250, 250, 250),
    makeFrame(W, H, 250, 250, 250),
    makeFrame(W, H, 15, 18, 24),
    makeFrame(W, H, 250, 250, 250),
    makeFrame(W, H, 250, 250, 250),
  ];
  assert.equal(analyzeFrameSequenceDefects(cutSeq, W, H, { fps: 30 }).summary.total, 0);

  // Uniform fade across full frame
  const fadeSeq = Array.from({ length: 12 }, (_, i) => {
    const v = Math.round(20 + (i / 11) * 210);
    return makeFrame(W, H, v, v, v);
  });
  assert.equal(analyzeFrameSequenceDefects(fadeSeq, W, H, { fps: 30 }).summary.total, 0);

  // Minor deterministic compression-style jitter (<= 4 luma levels)
  const noiseSeq = Array.from({ length: 12 }, (_, i) => {
    const f = makeFrame(W, H, 200, 200, 200);
    for (let k = 0; k < f.length; k += 3) {
      const jitter = ((k + i * 17) % 7) - 3;
      f[k] = 200 + jitter;
      f[k + 1] = 200 - jitter;
      f[k + 2] = 200;
    }
    return f;
  });
  assert.equal(analyzeFrameSequenceDefects(noiseSeq, W, H, { fps: 30 }).summary.total, 0);

  // Short clip (< 3 frames) returns clean empty result; truncated buffer throws
  assert.equal(analyzeFrameSequenceDefects([makeFrame(W, H)], W, H, { fps: 30 }).summary.total, 0);
  assert.throws(() => analyzeFrameSequenceDefects([Buffer.alloc(10), Buffer.alloc(10), Buffer.alloc(10)], W, H));
});

test('ZIP reader/writer round-trips stored and deflate entries and enforces safety caps', () => {
  const storedZip = createStoredZipBuffer([
    { name: '0-trace.trace', data: '{"type":"context-options","monotonicTime":1000}\n' },
    { name: 'docs/你好.txt', data: 'utf8-content' },
    { name: '../outside.trace', data: '{"type":"console","text":"ignored"}\n' },
  ]);

  const all = readZipEntries(storedZip);
  assert.equal(all.length, 3);
  assert.equal(all[1].name, 'docs/你好.txt');
  assert.equal(all[1].data.toString('utf8'), 'utf8-content');

  const onlyTrace = readZipEntries(storedZip, { filter: (n) => n === '0-trace.trace' });
  assert.equal(onlyTrace.length, 1);

  // Deflate (method 8) decompression works
  const deflatedZip = createDeflateZipBuffer('0-trace.trace', '{"hello":"deflate"}\n');
  const dec = readZipEntries(deflatedZip);
  assert.equal(dec.length, 1);
  assert.equal(dec[0].method, 8);
  assert.equal(dec[0].data.toString('utf8'), '{"hello":"deflate"}\n');

  // Zip-bomb cap rejects oversized entries
  assert.throws(() => readZipEntries(storedZip, { maxEntryBytes: 12 }), /max allowed/i);
  assert.throws(() => readZipEntries(deflatedZip, { maxEntryBytes: 8 }));

  // Malformed buffer rejected
  assert.throws(() => readZipEntries(Buffer.from('not a zip')), /Invalid ZIP/i);
});

test('parsePlaywrightTrace and correlateEventsWithTime normalize timestamps and correlate errors', () => {
  const monoEvents = [
    { type: 'context-options', wallTime: 1766000000000, monotonicTime: 5000 },
    {
      type: 'before',
      callId: 'c1',
      apiName: 'locator.click',
      params: { selector: 'button[data-testid="submit"]' },
      monotonicTime: 5800,
    },
    { type: 'after', callId: 'c1', endTime: 5950 },
    { type: 'console', messageType: 'error', text: 'Hydration mismatch on badge', monotonicTime: 6050 },
    {
      type: 'event',
      method: 'pageerror',
      params: { error: { name: 'Error', message: 'React error #418' } },
      monotonicTime: 6100,
    },
  ];

  const traceZip = createStoredZipBuffer({
    '0-trace.trace': `${monoEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
  });
  const parsed = parsePlaywrightTrace(traceZip);
  assert.equal(parsed.anchor_kind, 'monotonicTime');
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0].selector, 'button[data-testid="submit"]');
  assert.equal(parsed.actions[0].start_time_sec, 0.8);
  assert.equal(parsed.actions[0].duration_ms, 150);

  const corr = correlateEventsWithTime(parsed, 1.2, { windowBeforeSec: 1.5, windowAfterSec: 0.5 });
  assert.equal(corr.triggering_action?.selector, 'button[data-testid="submit"]');
  assert.equal(corr.console_errors.length, 1);
  assert.match(corr.console_errors[0].text, /Hydration mismatch/);
  assert.equal(corr.errors.length, 1);
  assert.match(corr.errors[0].message, /React error #418/);

  // wallTime fallback when monotonicTime is absent
  const wallZip = createStoredZipBuffer({
    '0-trace.trace': [
      JSON.stringify({ type: 'context-options', wallTime: 100000 }),
      JSON.stringify({ type: 'console', messageType: 'error', text: 'Boom', wallTime: 101500 }),
    ].join('\n'),
  });
  const wallParsed = parsePlaywrightTrace(wallZip);
  assert.equal(wallParsed.anchor_kind, 'wallTime');
  assert.equal(wallParsed.console_messages[0].time_sec, 1.5);
});

test('playwright-flicker-demo kit stays compact and passes real CLI defects + trace correlation', async () => {
  assert.ok(existsSync(BUG_MP4), 'ui-flicker-bug.mp4 must exist');
  assert.ok(existsSync(FIXED_MP4), 'ui-fixed.mp4 must exist');
  assert.ok(existsSync(TRACE_ZIP), 'trace.zip must exist');

  const bugSize = statSync(BUG_MP4).size;
  const fixedSize = statSync(FIXED_MP4).size;
  const traceSize = statSync(TRACE_ZIP).size;
  assert.ok(bugSize < 250 * 1024, `ui-flicker-bug.mp4 too large: ${bugSize} bytes`);
  assert.ok(fixedSize < 250 * 1024, `ui-fixed.mp4 too large: ${fixedSize} bytes`);
  assert.ok(bugSize + fixedSize + traceSize < 500 * 1024, 'demo kit total must stay < 500 KiB');

  // Help documents defects subcommand
  const helpRes = await runCli(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /\bdefects\b/);

  // Buggy clip catches all 3 real defects, writes proof strips, pins trace causal context, exits 1 on --fail-on
  const outDir = mkdtempSync(join(tmpdir(), 'va-defects-test-'));
  try {
    const bugRun = await runCli([
      'defects',
      BUG_MP4,
      '--trace',
      TRACE_ZIP,
      '--out',
      outDir,
      '--fail-on',
      'aba_flicker,instant_jump',
    ]);
    assert.equal(bugRun.code, 1, `expected exit 1 with --fail-on, stderr=${bugRun.stderr}`);
    const payload = JSON.parse(bugRun.stdout);
    assert.equal(payload.frames_scanned, 90);
    assert.equal(payload.summary.aba_flicker, 1);
    assert.equal(payload.summary.motion_stall, 1);
    assert.equal(payload.summary.instant_jump, 1);
    assert.equal(payload.summary.total, 3);
    assert.equal(payload.summary.status, 'fail');
    assert.equal(payload.trace_anchor_kind, 'monotonicTime');

    const flicker = payload.defects.find((d) => d.kind === 'aba_flicker');
    assert.ok(flicker);
    assert.equal(flicker.frame, 36);
    assert.equal(flicker.end_frame, 37);
    assert.equal(flicker.causal_context?.triggering_action?.selector, 'button[data-testid="save-billing"]');
    assert.ok(flicker.causal_context.console_errors.some((c) => /Hydration failed/i.test(c.text)));
    assert.ok(flicker.causal_context.errors.some((e) => /React error #418/i.test(e.message)));

    const stall = payload.defects.find((d) => d.kind === 'motion_stall');
    assert.ok(stall);
    assert.equal(stall.causal_context?.triggering_action?.selector, '[data-testid="billing-saved-drawer"]');

    const jump = payload.defects.find((d) => d.kind === 'instant_jump');
    assert.ok(jump);
    assert.equal(jump.frame, 72);

    for (const d of payload.defects) {
      assert.ok(d.strip_path && existsSync(d.strip_path), `expected strip PNG for ${d.id}`);
      assert.ok(readFileSync(d.strip_path).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }

  // Fixed clip reports 0 defects and exits 0 even with strict --fail-on
  const fixedRun = await runCli([
    'defects',
    FIXED_MP4,
    '--no-strips',
    '--fail-on',
    'aba_flicker,motion_stall,instant_jump',
  ]);
  assert.equal(fixedRun.code, 0, `expected exit 0 on fixed clip, stderr=${fixedRun.stderr}`);
  const fixedPayload = JSON.parse(fixedRun.stdout);
  assert.equal(fixedPayload.summary.total, 0);
  assert.equal(fixedPayload.summary.status, 'ok');
  assert.deepEqual(fixedPayload.defects, []);
});
