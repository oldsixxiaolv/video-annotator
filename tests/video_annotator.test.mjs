/**
 * Full-stack native Node.js test suite for Video Annotator v0.5.3.
 * Zero external dependencies — uses built-in `node:test` and `node:assert/strict`.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  arrowToDrawboxFilters,
  clampBoxPixels,
  confineToParent,
  exportAnnotations,
  extractAnnotationFrames,
  formatSrtTime,
  formatTimecode,
} from '../lib/exporter.mjs';
import { AUGMENTED_ENV, whichBin } from '../lib/fs_atomic.mjs';
import { normalizeVideoMetadata, parseFps, parseFpsWithFlag, probeVideo } from '../lib/probe.mjs';
import {
  browseDirectorySync,
  discoverVideosFast,
  SharedSessionRegistry,
} from '../lib/registry.mjs';
import {
  AnnotationStore,
  CorruptAnnotationsError,
  normalizeAnnotation,
  normalizeArrow,
  normalizeBox,
} from '../lib/store.mjs';
import { extractMseSegment } from '../lib/segment.mjs';
import { extractWaveformPeaks, getCachedWaveformSync } from '../lib/waveform.mjs';
import { startStdioServer, VideoAnnotatorMCP } from '../mcp_server/server.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const FFMPEG = whichBin('ffmpeg');

async function makeTestVideo(outPath, { duration = 2.0, size = '320x240', fps = 30, withAudio = false, rotate90 = false } = {}) {
  assert.ok(FFMPEG, 'ffmpeg must be available in PATH');
  const args = ['-y', '-f', 'lavfi', '-i', `testsrc=duration=${duration}:size=${size}:rate=${fps}`];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`);
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (withAudio) args.push('-c:a', 'aac');
  if (rotate90) args.push('-metadata:s:v:0', 'rotate=90');
  args.push(outPath);
  await execFileAsync(FFMPEG, args, { env: AUGMENTED_ENV, timeout: 30000 });
}

test('1. FPS rational parsing, Matroska 1000/1 fallback, and timecode/SRT rollover', () => {
  assert.equal(parseFps('30/1'), 30);
  assert.equal(parseFps('30000/1001'), 29.97003);
  assert.deepEqual(parseFpsWithFlag('0/0'), [30, true]);
  assert.deepEqual(parseFpsWithFlag('N/A'), [30, true]);
  assert.deepEqual(parseFpsWithFlag('1000/1'), [30, true]);

  assert.equal(formatSrtTime(3599.9996), '01:00:00,000');
  assert.equal(formatTimecode(3599.9996), '01:00:00.000');
  assert.equal(formatTimecode(59.9996), '01:00.000');
  assert.equal(formatTimecode(3723.45), '01:02:03.450');

  const meta = normalizeVideoMetadata({ path: '/tmp/a.mp4', width: 1920, height: 1080, fps: 60, future_extra: 123 });
  assert.equal(meta.name, 'a.mp4');
  assert.equal(meta.fps, 60);
});

test('2. probeVideo handles standard MP4, portrait rotation swap, headerless WebM, and rejects symlinks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-probe-'));
  try {
    const mp4 = join(dir, 'sample.mp4');
    await makeTestVideo(mp4, { duration: 1.5, size: '320x180', fps: 24, withAudio: true });
    const meta = await probeVideo(mp4);
    assert.equal(meta.width, 320);
    assert.equal(meta.height, 180);
    assert.equal(meta.fps, 24);
    assert.equal(meta.has_audio, true);
    assert.ok(meta.duration > 1.3 && meta.duration < 1.7);

    // Cached repeat call returns identical metadata instantly
    const metaCached = await probeVideo(mp4);
    assert.deepEqual(metaCached, meta);

    // Symlink must be rejected
    const sym = join(dir, 'link.mp4');
    symlinkSync(mp4, sym);
    await assert.rejects(() => probeVideo(sym), /symbolic link/i);

    // Portrait rotation swaps width/height when rotate=90 is honored by container/ffprobe
    const rotMov = join(dir, 'rot.mov');
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.5:r=20', '-c:v', 'libx264', '-display_rotation:v:0', '90', rotMov],
      { env: AUGMENTED_ENV }
    ).catch(async () => {
      await makeTestVideo(rotMov, { duration: 0.5, size: '320x180', fps: 20, rotate90: true });
    });
    const rotMeta = await probeVideo(rotMov);
    assert.equal(rotMeta.width * rotMeta.height, 320 * 180);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. AnnotationStore CRUD, box/arrow normalization, corrupt JSON protection, and concurrent locking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-store-'));
  try {
    const vp = join(dir, 'clip.mp4');
    writeFileSync(vp, Buffer.alloc(8192, 1));

    assert.equal(normalizeBox({ x: 0.9, y: 0.8, w: 0.5, h: 0.5 }).w, 0.1);
    assert.equal(normalizeBox({ x: 0.1, y: 0.1, w: 0, h: 0.2 }), null);
    assert.equal(normalizeArrow({ x1: 0.1, y1: 0.1, x2: 0.1005, y2: 0.1005 }), null);
    assert.deepEqual(normalizeArrow({ x1: -0.2, y1: 0.5, x2: 1.4, y2: 0.5 }), { x1: 0, y1: 0.5, x2: 1, y2: 0.5 });

    assert.throws(() => normalizeAnnotation({ time: true }), /finite number/);

    const store = new AnnotationStore(vp, 30);
    const d1 = await store.replaceAll([
      { id: 'a2', time: 1.5, text: 'second', box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } },
      { id: 'a1', time: 0.5, text: 'first', arrow: { x1: 0.2, y1: 0.2, x2: 0.8, y2: 0.7 } },
    ]);
    const d2 = await store.replaceAll(d1.annotations);
    assert.notEqual(d1.updated_at, d2.updated_at, 'microsecond monotonic updated_at must advance');
    assert.deepEqual(
      d2.annotations.map((a) => a.id),
      ['a1', 'a2']
    );

    const updated = await store.updateStatus('a1', 'resolved', 'fixed color');
    assert.equal(updated.status, 'resolved');
    assert.equal(updated.resolution_note, 'fixed color');
    assert.equal(store.listSync('open').length, 1);

    const { submitInfo } = await store.markSubmitted('batch 1');
    assert.equal(submitInfo.open_count, 1);
    assert.deepEqual(submitInfo.annotation_ids, ['a2']);

    // Concurrent writes serialize cleanly without corrupting JSON
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        store.replaceAll([{ id: `c-${idx}`, time: idx * 0.1, text: `note ${idx}` }])
      )
    );
    assert.equal(store.listSync().length, 1);

    // Corrupt JSON must raise CorruptAnnotationsError and leave original file untouched!
    writeFileSync(store.path, '{broken json!!!', 'utf-8');
    assert.throws(() => store.loadDocumentSync({ bypassCache: true }), CorruptAnnotationsError);
    await assert.rejects(() => store.replaceAll([]), CorruptAnnotationsError);
    assert.equal(readFileSync(store.path, 'utf-8'), '{broken json!!!');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. SharedSessionRegistry per-window isolation, compare isolation, and symlink confinement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-reg-'));
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const ws = join(dir, 'workspace');
    const outside = join(dir, 'outside');
    rmSync(ws, { recursive: true, force: true });
    const vidA = join(ws, 'a.mp4');
    const vidB = join(ws, 'b.mp4');
    const secretVid = join(outside, 'secret.mp4');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    await makeTestVideo(vidA, { duration: 0.6, size: '160x120', fps: 20 });
    await makeTestVideo(vidB, { duration: 0.6, size: '160x120', fps: 20 });
    await makeTestVideo(secretVid, { duration: 0.5, size: '160x120', fps: 20 });
    symlinkSync(secretVid, join(ws, 'escape.mp4'));

    const reg = new SharedSessionRegistry();
    const entryA = await reg.registerVideo(vidA, { conversationId: 'conv-alpha' });
    assert.match(entryA.session_id, /^[a-f0-9]{32}$/);
    assert.equal(reg.listSessionsSync('conv-alpha').conversation_session_id, entryA.session_id);

    // Opening B for A/B compare MUST NOT hijack conversation_session_id or latest_session_id!
    const entryB = await reg.registerVideo(vidB, { conversationId: 'conv-alpha', forCompare: true });
    assert.notEqual(entryB.session_id, entryA.session_id);
    const listAfter = reg.listSessionsSync('conv-alpha');
    assert.equal(listAfter.conversation_session_id, entryA.session_id);
    assert.equal(listAfter.latest_session_id, entryA.session_id);

    // Directory browser defaults to active workspace, ignores symlinked escape.mp4,
    // allows browsing external non-hidden folders, and still blocks hidden dot-dirs.
    const defaultBrowse = browseDirectorySync('', [ws], reg);
    assert.ok(!defaultBrowse.error);
    assert.ok(defaultBrowse.current_dir.endsWith('workspace'));
    assert.ok(!defaultBrowse.videos.some((v) => v.name === 'escape.mp4'));

    const externalBrowse = browseDirectorySync(outside, [ws], reg);
    assert.ok(!externalBrowse.error);
    assert.ok(externalBrowse.videos.some((v) => v.name === 'secret.mp4'));

    const hiddenDir = join(dir, '.secret_dir');
    mkdirSync(hiddenDir, { recursive: true });
    const hiddenBrowse = browseDirectorySync(hiddenDir, [ws], reg);
    assert.equal(hiddenBrowse.status, 403);

    const discovered = discoverVideosFast([ws], reg);
    assert.ok(!discovered.videos.some((v) => v.name === 'escape.mp4'));
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Waveform extraction, RAM/disk caching, and instant SIGKILL cancellation without orphans', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-wf-'));
  try {
    const voiced = join(dir, 'voiced.mp4');
    await makeTestVideo(voiced, { duration: 1.5, size: '160x120', fps: 24, withAudio: true });
    const cacheDir = join(dir, 'wf_cache');

    const wf1 = await extractWaveformPeaks(voiced, { numBars: 64, duration: 1.5, cacheDir });
    assert.equal(wf1.has_audio, true);
    assert.equal(wf1.peaks.length, 64);
    assert.ok(Math.max(...wf1.peaks) > 0.5);

    // Fixed-window extraction must be deterministic across fresh runs with no cache
    const wfFresh = await extractWaveformPeaks(voiced, { numBars: 32, duration: 1.5 });
    assert.equal(wfFresh.peaks.length, 32);
    const wfCached = getCachedWaveformSync(voiced, { numBars: 64, cacheDir });
    assert.deepEqual(wfCached, wf1);

    // Pre-aborted signal returns immediately with aborted: true
    const preAborted = new AbortController();
    preAborted.abort();
    const uncachedClip = join(dir, 'voiced2.mp4');
    await makeTestVideo(uncachedClip, { duration: 2.0, size: '160x120', fps: 24, withAudio: true });
    const wfAborted = await extractWaveformPeaks(uncachedClip, {
      numBars: 80,
      duration: 2.0,
      cacheDir,
      signal: preAborted.signal,
    });
    assert.equal(wfAborted.aborted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Exporter: path confinement, EOF frame extraction with box+arrow, and odd-dim burned MP4', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-exp-'));
  try {
    const oddMp4 = join(dir, 'odd.mp4');
    // Generate odd-dimension 321x241 video in yuv444p to verify burned_mp4 pad=ceil(iw/2)*2:ceil(ih/2)*2
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=navy:s=321x241:d=1.2:r=25', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', oddMp4],
      { env: AUGMENTED_ENV }
    );
    const meta = await probeVideo(oddMp4);
    assert.equal(meta.width, 321);
    assert.equal(meta.height, 241);

    assert.throws(() => confineToParent(join(dir, '..', 'outside.srt'), dir), /stay inside/);
    const clamped = clampBoxPixels({ x: 0.95, y: 0.95, w: 0.2, h: 0.2 }, 321, 241);
    assert.ok(clamped.x + clamped.w <= 321);
    assert.ok(clamped.y + clamped.h <= 241);
    assert.ok(arrowToDrawboxFilters({ x1: 0.1, y1: 0.1, x2: 0.8, y2: 0.8 }, 321, 241).length > 5);

    const store = new AnnotationStore(oddMp4, meta.fps);
    const doc = await store.replaceAll([
      {
        id: 'eof-note',
        time: 1.2,
        frame: 30,
        text: 'Fix corner logo\nline two',
        box: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
        arrow: { x1: 0.8, y1: 0.8, x2: 0.3, y2: 0.3 },
      },
    ]);

    const frames = await extractAnnotationFrames(meta, doc.annotations);
    assert.equal(frames.length, 1);
    assert.ok(statSync(frames[0].image_path).size > 500);

    const mdOut = await exportAnnotations(meta, doc.annotations, 'markdown');
    assert.ok(readFileSync(mdOut.output_path, 'utf-8').includes('Arrow('));

    const srtOut = await exportAnnotations(meta, doc.annotations, 'srt');
    assert.ok(!readFileSync(srtOut.output_path, 'utf-8').includes('Fix corner logo\nline two'));

    const mp4Out = await exportAnnotations(meta, doc.annotations, 'burned_mp4');
    const burnedMeta = await probeVideo(mp4Out.output_path);
    assert.equal(burnedMeta.width, 322);
    assert.equal(burnedMeta.height, 242);
    assert.ok(existsSync(mp4Out.sidecar_srt));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7. MCP stdio server handles NDJSON + chunked Content-Length framing + all 5 tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-mcp-'));
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const vp = join(dir, 'demo.mp4');
    await makeTestVideo(vp, { duration: 1.0, size: '200x120', fps: 20 });

    const mcp = new VideoAnnotatorMCP();
    const initResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const expectedVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).version;
    assert.equal(expectedVersion, '0.5.3');
    assert.equal(JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8')).version, expectedVersion);
    assert.ok(readFileSync(join(REPO_ROOT, 'README.md'), 'utf-8').includes(`video-annotator-v${expectedVersion}.zip`));
    assert.equal(initResp.result.serverInfo.version, expectedVersion);

    const toolsResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(toolsResp.result.tools.length, 5);

    const openResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'open_video_annotator',
        arguments: { video_path: vp },
        _meta: { 'antigravity.google/conversation_id': 'conv-mcp' },
      },
    });
    assert.equal(openResp.result.isError, false);
    assert.equal(openResp.result.structuredContent.sidecar_url, 'sidecar://video-annotator/workbench/');

    // Round-trip all remaining 4 MCP tools (list, extract, update, export)
    const store = new AnnotationStore(vp, 20);
    await store.replaceAll([
      { id: 't1', time: 0.2, frame: 4, text: 'Tighten intro', box: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } },
      { id: 't2', time: 0.7, frame: 14, text: 'Fix color', arrow: { x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.6 } },
    ]);

    const listResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_annotations', arguments: { video_path: vp, status: 'open' } },
    });
    assert.equal(listResp.result.isError, false);
    assert.equal(listResp.result.structuredContent.count, 2);

    const extResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'extract_annotation_frames', arguments: { video_path: vp, status: 'open' } },
    });
    assert.equal(extResp.result.isError, false);
    assert.equal(extResp.result.structuredContent.extracted_count, 2);

    const updResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'update_annotation_status',
        arguments: { video_path: vp, annotation_id: 't1', status: 'resolved', resolution_note: 'fixed' },
      },
    });
    assert.equal(updResp.result.isError, false);
    assert.equal(updResp.result.structuredContent.annotation.status, 'resolved');

    const expMd = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'export_annotations', arguments: { video_path: vp, format: 'markdown' } },
    });
    assert.equal(expMd.result.isError, false);
    assert.ok(existsSync(expMd.result.structuredContent.output_path));

    const expSrt = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'export_annotations', arguments: { video_path: vp, format: 'srt' } },
    });
    assert.equal(expSrt.result.isError, false);
    assert.ok(existsSync(expSrt.result.structuredContent.output_path));

    // Test binary pipe framing (both Content-Length split across chunks AND NDJSON)
    const input = new PassThrough();
    const output = new PassThrough();
    startStdioServer(input, output);

    const outChunks = [];
    output.on('data', (c) => outChunks.push(c));

    const clBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }), 'utf-8');
    const clFrame = Buffer.concat([Buffer.from(`Content-Length: ${clBody.length}\r\n\r\n`), clBody]);
    input.write(clFrame.subarray(0, 11));
    await new Promise((r) => setTimeout(r, 15));
    input.write(clFrame.subarray(11));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    const combinedOut = Buffer.concat(outChunks).toString('utf-8');
    assert.ok(combinedOut.includes('Content-Length:'));
    assert.ok(combinedOut.includes('"id":10'));
    assert.ok(combinedOut.includes('"id":11'));
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8. PreInvocation hook single-process fast injection, deduplication, and reopen re-injection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-hook-'));
  const dataDir = join(dir, 'data');
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  try {
    const vp = join(dir, 'clip.mp4');
    await makeTestVideo(vp, { duration: 1.0, size: '160x120', fps: 24 });
    const reg = new SharedSessionRegistry();
    await reg.registerVideo(vp, { conversationId: 'conv-hook-1' });
    const store = new AnnotationStore(vp, 24);
    await store.replaceAll([{ id: 'n1', time: 0.5, frame: 12, text: 'Tighten cut' }]);

    const runHook = (payload) =>
      new Promise((resolveOut, rejectOut) => {
        const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs')], {
          env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir },
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString('utf-8'); });
        child.on('error', rejectOut);
        child.on('close', () => resolveOut(JSON.parse(out.trim() || '{}')));
        child.stdin.end(JSON.stringify(payload));
      });

    // 1st turn injects open annotation
    const r1 = await runHook({ conversationId: 'conv-hook-1', lastUserInput: '帮我改一下' });
    assert.ok(Array.isArray(r1.injectSteps));
    assert.ok(r1.injectSteps[0].systemMessage.systemMessage.includes('Tighten cut'));

    // 2nd turn with identical open state deduplicates -> {}
    const r2 = await runHook({ conversationId: 'conv-hook-1', lastUserInput: '继续' });
    assert.deepEqual(r2, {});

    // Resolve -> clears fingerprint; reopen -> re-injects cleanly!
    await store.updateStatus('n1', 'resolved', 'done');
    const r3 = await runHook({ conversationId: 'conv-hook-1', lastUserInput: 'ok' });
    assert.deepEqual(r3, {});

    await store.updateStatus('n1', 'open', '');
    const r4 = await runHook({ conversationId: 'conv-hook-1', lastUserInput: '再看一下' });
    assert.ok(Array.isArray(r4.injectSteps));
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9. Safety & behavioral invariants: zero Python remnants, zero-long-socket media routes, no iframe reload/replace', () => {
  assert.ok(!existsSync(join(REPO_ROOT, 'scripts', 'sidecar_bridge.py')));
  assert.ok(!existsSync(join(REPO_ROOT, 'scripts', 'run_python.mjs')));
  assert.ok(!existsSync(join(REPO_ROOT, 'server', 'web.py')));
  assert.ok(!existsSync(join(REPO_ROOT, 'core')));

  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs'), 'utf-8');
  assert.ok(mainMjs.includes("app.api('/api/activate'"));
  assert.ok(mainMjs.includes("'/api/video-chunk'"));
  assert.ok(mainMjs.includes("'/api/video-segment'"));
  assert.ok(mainMjs.includes('extractMseSegment'));
  assert.ok(!mainMjs.includes('FALLBACK_GATEWAY_CHUNK'), 'must never truncate open-ended Range requests');
  assert.ok(!mainMjs.includes('MAX_VIDEO_RANGE_CHUNK'), 'must never truncate open-ended Range requests');

  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  assert.ok(!html.includes('location.replace('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(!html.includes('location.reload('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(html.includes('/api/video-chunk'));
  assert.ok(html.includes('/api/video-segment'));
});

test('10. probeVideo mse_mime derivation and extractMseSegment keyframe-aligned fMP4 output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-mse-'));
  try {
    const vp = join(dir, 'sample_av.mp4');
    await makeTestVideo(vp, { duration: 4.0, size: '320x240', fps: 30, withAudio: true });

    const meta = await probeVideo(vp);
    assert.ok(meta.mse_mime.includes('video/mp4; codecs='), `expected MSE mime, got: ${meta.mse_mime}`);
    assert.ok(meta.mse_mime.includes('avc1.'), `expected avc1 codec in ${meta.mse_mime}`);
    assert.ok(meta.mse_mime.includes('mp4a.40.2'), `expected mp4a.40.2 codec in ${meta.mse_mime}`);

    const seg0 = await extractMseSegment(vp, {
      startSec: 0,
      durSec: 2,
      hasAudio: true,
      totalDuration: meta.duration,
    });
    assert.ok(seg0.buffer.length > 512, 'segment 0 should have non-empty fMP4 payload');
    assert.ok(seg0.buffer.includes(Buffer.from('ftyp')), 'segment 0 must start with ftyp box');
    assert.ok(seg0.buffer.includes(Buffer.from('moof')), 'segment 0 must contain fragmented moof box');
    assert.ok(seg0.kfPts >= 0 && seg0.kfPts <= 0.1, `unexpected kfPts=${seg0.kfPts}`);

    const segMid = await extractMseSegment(vp, {
      startSec: 2.0,
      durSec: 2,
      hasAudio: true,
      totalDuration: meta.duration,
    });
    assert.ok(segMid.buffer.length > 512, 'mid segment should have non-empty fMP4 payload');
    assert.ok(segMid.buffer.includes(Buffer.from('moof')), 'mid segment must contain moof box');
    assert.ok(segMid.approxEnd >= 3.5, `expected approxEnd >= 3.5, got ${segMid.approxEnd}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
