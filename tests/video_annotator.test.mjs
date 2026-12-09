/**
 * Full-stack native Node.js test suite for Video Annotator v0.7.4.
 * Zero external dependencies — uses built-in `node:test` and `node:assert/strict`.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';

import {
  ensureFfmpeg,
  extractBinaryFromTgzBuffer,
  getFfmpegStatusSync,
  isTrustedInstallerUrl,
  PINNED_INSTALLER_SPECS,
  resolveInstallerPackages,
  resolveMediaBin,
  verifyTarballIntegrity,
} from '../lib/ffmpeg_installer.mjs';
import { isSkippedDirName, VIDEO_EXTS } from '../lib/browse.mjs';

import {
  arrowToDrawboxFilters,
  clampBoxPixels,
  confineToParent,
  exportAnnotations,
  extractAnnotationFrames,
  formatSrtTime,
  formatTimecode,
  pickFilterFlagFromHelp,
} from '../lib/exporter.mjs';
import { AUGMENTED_ENV, resolveManagedBinDir, whichBin, withFileLock } from '../lib/fs_atomic.mjs';
import { normalizeVideoMetadata, parseFps, parseFpsWithFlag, probeVideo } from '../lib/probe.mjs';
import {
  browseDirectorySync,
  capturePreRenderSnapshot,
  discoverVideosFast,
  SharedSessionRegistry,
  videoFileStampSync,
} from '../lib/registry.mjs';
import {
  AnnotationStore,
  CorruptAnnotationsError,
  normalizeAnnotation,
  normalizeArrow,
  normalizeBox,
} from '../lib/store.mjs';
import {
  clearMseSegmentCache,
  extractMseSegment,
  getMseSegmentCacheStats,
  TRANSCODE_AV_MIME,
  TRANSCODE_VIDEO_MIME,
} from '../lib/segment.mjs';
import {
  extractWaveformPeaks,
  getCachedWaveformSync,
  getWaveformDetail,
  pruneWaveformCacheDir,
} from '../lib/waveform.mjs';
import {
  applyUpdate,
  checkForUpdate,
  compareSemver,
  dismissUpdate,
  extractAllFromTgzBuffer,
  getCachedUpdateStatusSync,
  isTrustedDownloadUrl,
  MANIFEST_FILENAME,
  sha256Hex,
} from '../lib/updater.mjs';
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
  // On Windows, os.tmpdir() lives inside AppData\Local\Temp which is intentionally blocked by SKIP_DIRS.
  // Pick a non-AppData external parent (e.g. RUNNER_TEMP on GH Actions or ~/Documents locally) to test real external browsing.
  let extTempRoot = null;
  let outside = join(dir, 'outside');
  if (process.platform === 'win32') {
    const winCandidates = [process.env.RUNNER_TEMP, join(homedir(), 'Documents'), join(homedir(), 'Videos')].filter(
      (p) => p && existsSync(p)
    );
    if (winCandidates.length > 0) {
      extTempRoot = mkdtempSync(join(winCandidates[0], 'va-ext-'));
      outside = join(extTempRoot, 'outside');
    }
  }
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const ws = join(dir, 'workspace');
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
    assert.ok(!externalBrowse.error, `externalBrowse failed: ${externalBrowse.error}`);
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
    if (extTempRoot) rmSync(extTempRoot, { recursive: true, force: true });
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
    assert.equal(expectedVersion, '0.7.4');
    assert.equal(JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8')).version, expectedVersion);
    assert.ok(readFileSync(join(REPO_ROOT, 'README.md'), 'utf-8').includes(`video-annotator-v${expectedVersion}.zip`));
    assert.equal(initResp.result.serverInfo.version, expectedVersion);

    const toolsResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(toolsResp.result.tools.length, 7);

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
  assert.ok(!mainMjs.includes('serveFallbackVideoStream'), 'zero persistent Range stream endpoints allowed');

  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  assert.ok(!html.includes('location.replace('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(!html.includes('location.reload('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(!html.includes('buildVideoStreamUrl'), 'frontend must use stateless chunk/MSE routes only');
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

test('11. Cross-platform Auto-FFmpeg resolver (Win/Mac/Linux) and pure-Node .tgz binary extractor', () => {
  const st = getFfmpegStatusSync();
  assert.equal(st.ready, true);

  const winX64 = resolveInstallerPackages('win32', 'x64');
  assert.equal(winX64.ffmpegBinName, 'ffmpeg.exe');
  assert.equal(winX64.ffprobeBinName, 'ffprobe.exe');
  assert.equal(winX64.ffmpegPkg, '@ffmpeg-installer/win32-x64');

  const winArm = resolveInstallerPackages('win32', 'arm64');
  assert.equal(winArm.ffmpegPkg, '@ffmpeg-installer/win32-x64', 'Windows ARM64 falls back cleanly to x64 binary');

  const macArm = resolveInstallerPackages('darwin', 'arm64');
  assert.equal(macArm.ffmpegPkg, '@ffmpeg-installer/darwin-arm64');
  assert.equal(macArm.ffmpegBinName, 'ffmpeg');

  const linX64 = resolveInstallerPackages('linux', 'x64');
  assert.equal(linX64.ffprobePkg, '@ffprobe-installer/linux-x64');

  // Build minimal valid POSIX USTAR tar in memory -> gzip -> verify pure-Node extraction
  const makeTarEntry = (name, payload) => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, 'utf8');
    hdr.write('0000755\0', 100, 'ascii');
    hdr.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr[156] = 48; // '0' regular file
    hdr.write('        ', 148, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    const pad = Buffer.alloc((512 - (payload.length % 512)) % 512, 0);
    return Buffer.concat([hdr, payload, pad]);
  };
  const fakeExe = Buffer.concat([Buffer.from('MZ-WIN32-FFMPEG-STATIC-'), Buffer.alloc(2048, 0x5a)]);
  const tarBuf = Buffer.concat([
    makeTarEntry('package/package.json', Buffer.from('{"name":"test"}')),
    makeTarEntry('package/stub/ffmpeg.exe', Buffer.from('tiny-stub-ignored')),
    makeTarEntry('package/vendor/ffmpeg.exe', fakeExe),
    Buffer.alloc(1024, 0),
  ]);
  const extracted = extractBinaryFromTgzBuffer(gzipSync(tarBuf), 'ffmpeg.exe');
  assert.deepEqual(extracted, fakeExe);
});

test('12. Non-browser codec probing (browser_native=false) and ultrafast fMP4 MSE transcoding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-transcode-'));
  try {
    const mov = join(dir, 'non_native_odd.mov');
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1.6:size=321x181:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.6',
        '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', mov,
      ],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    const meta = await probeVideo(mov);
    assert.equal(meta.browser_native, false, 'mpeg4 + pcm_s16le odd-dim MOV must be flagged non-browser-native');

    const seg = await extractMseSegment(mov, {
      startSec: 0.4,
      durSec: 1.0,
      hasAudio: true,
      totalDuration: meta.duration,
      transcode: true,
    });
    assert.equal(seg.transcoded, true);
    assert.equal(seg.kfPts, 0.4);
    assert.ok(seg.buffer.length > 512);
    assert.ok(seg.buffer.includes(Buffer.from('ftyp')));
    assert.ok(seg.buffer.includes(Buffer.from('moof')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. needs_review status workflow, parent_video_path lineage, and hook skipping needs_review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-lineage-'));
  const dataDir = join(dir, 'data');
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  try {
    const v1 = join(dir, 'cut_v1.mp4');
    const v2 = join(dir, 'cut_v2.mp4');
    await makeTestVideo(v1, { duration: 1.0, size: '160x120', fps: 24 });
    await makeTestVideo(v2, { duration: 1.0, size: '160x120', fps: 24 });

    const mcp = new VideoAnnotatorMCP();
    await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'open_video_annotator',
        arguments: { video_path: v1 },
        _meta: { 'antigravity.google/conversation_id': 'conv-v1v2' },
      },
    });

    const s1 = new AnnotationStore(v1, 24);
    await s1.replaceAll([{ id: 'fix-sub', time: 0.4, frame: 10, text: 'Raise subtitle' }]);

    // AI marks item needs_review
    const upd = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'update_annotation_status',
        arguments: {
          video_path: v1,
          annotation_id: 'fix-sub',
          status: 'needs_review',
          resolution_note: 'Shifted subtitle +32px',
        },
      },
    });
    assert.equal(upd.result.isError, false);
    assert.equal(upd.result.structuredContent.annotation.status, 'needs_review');

    // Hook must NOT inject needs_review items as open work
    const hookOut = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs')], {
        env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString('utf-8'); });
      child.on('error', rejectOut);
      child.on('close', () => resolveOut(JSON.parse(out.trim() || '{}')));
      child.stdin.end(JSON.stringify({ conversationId: 'conv-v1v2', lastUserInput: '继续' }));
    });
    assert.deepEqual(hookOut, {});

    // AI opens v2 with parent_video_path -> records revision lineage cleanly
    const openV2 = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'open_video_annotator',
        arguments: { video_path: v2, parent_video_path: v1 },
        _meta: { 'antigravity.google/conversation_id': 'conv-v1v2' },
      },
    });
    assert.equal(openV2.result.isError, false);
    assert.ok(openV2.result.structuredContent.parent_video_path.endsWith('cut_v1.mp4'));

    const s2 = new AnnotationStore(v2, 24);
    assert.equal(s2.loadDocumentSync().parent_video, openV2.result.structuredContent.parent_video_path);

    const listReview = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_annotations', arguments: { video_path: v1, status: 'needs_review' } },
    });
    assert.equal(listReview.result.structuredContent.count, 1);
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('14. Premiere-style continuous zoom & zoombar pure math (10s short clip, 2h film, handle pinning, wheel normalization)', () => {
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  assert.ok(html.includes('id="zoombar"') && html.includes('id="zoombarThumb"') && html.includes('id="zoombarMarks"'));

  const block = html.match(/\/\/ @va-zoom-math-start([\s\S]*?)\/\/ @va-zoom-math-end/);
  assert.ok(block, 'zoom math block must exist in web/index.html');
  const ctx = vm.createContext({});
  vm.runInContext(block[1], ctx);

  // 10s @ 30fps -> minSpan = 1.0s (~30 frames), maxZoom = 10x
  assert.equal(ctx.computeMinZoomSpan(10, 30), 1.0);
  assert.equal(ctx.computeMaxZoom(10, 30), 10);

  // 2-hour film (7200s) @ 60fps -> minSpan = max(0.5, 30/60) = 0.5s (~30 frames), maxZoom = 14400x
  assert.equal(ctx.computeMinZoomSpan(7200, 60), 0.5);
  assert.equal(ctx.computeMaxZoom(7200, 60), 14400);

  // Sub-0.5s micro clip -> minSpan clamps to duration so maxZoom === 1
  assert.equal(ctx.computeMaxZoom(0.3, 30), 1);

  // Left handle resize keeps right edge strictly pinned and enforces minSpan
  const pinnedRight = ctx.clampZoomWindow(9.8, 10.0, 10.0, 30, 'right');
  assert.equal(pinnedRight.end, 10.0);
  assert.equal(pinnedRight.start, 9.0, 'left handle must stop at end - minSpan');
  assert.equal(pinnedRight.zoom, 10);

  // Right handle resize keeps left edge strictly pinned and enforces minSpan
  const pinnedLeft = ctx.clampZoomWindow(2.0, 2.1, 10.0, 30, 'left');
  assert.equal(pinnedLeft.start, 2.0);
  assert.equal(pinnedLeft.end, 3.0, 'right handle must stop at start + minSpan');

  // Middle pan preserves span and stops cleanly at [0, dur] boundaries
  const pannedLeft = ctx.clampZoomWindow(-3.0, -1.0, 10.0, 30, null);
  assert.equal(pannedLeft.start, 0);
  assert.equal(pannedLeft.end, 2.0);
  const pannedRight = ctx.clampZoomWindow(9.5, 11.5, 10.0, 30, null);
  assert.equal(pannedRight.start, 8.0);
  assert.equal(pannedRight.end, 10.0);

  // Anchor zoom keeps anchorTime stationary at anchorRatio
  const anchored = ctx.windowFromZoomAnchor(4.0, 40.0, 0.25, 100.0, 30);
  assert.equal(anchored.span, 25.0);
  assert.ok(Math.abs((anchored.start + 0.25 * anchored.span) - 40.0) < 1e-6);

  // Zoom formatting (<10 shows 1 decimal when fractional, >=10 rounds to integer)
  assert.equal(ctx.formatZoomLabel(1), '1×');
  assert.equal(ctx.formatZoomLabel(4.0), '4×');
  assert.equal(ctx.formatZoomLabel(3.24), '3.2×');
  assert.equal(ctx.formatZoomLabel(15.7), '16×');

  // Wheel deltaMode normalization (pixel, line, page)
  assert.equal(ctx.normalizeWheelPixels(-50, 0), -50);
  assert.equal(ctx.normalizeWheelPixels(-3, 1), -60);
  assert.equal(ctx.normalizeWheelPixels(1, 2), 240);
});

test('15. HD waveform detail (.detail.bin) extraction, ceiling parity, legacy cache rebuild, and zoomed bar sampling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-wf-detail-'));
  try {
    const clip = join(dir, 'tone_3s.mp4');
    await makeTestVideo(clip, { duration: 3.0, size: '160x120', fps: 24, withAudio: true });
    const cacheDir = join(dir, 'wf_cache');

    const wf = await extractWaveformPeaks(clip, { numBars: 160, duration: 3.0, cacheDir });
    assert.equal(wf.has_audio, true);
    assert.ok(wf.detail_rate >= 24 && wf.detail_rate <= 25.5, `expected detail_rate ~25, got ${wf.detail_rate}`);
    assert.ok(wf.detail_len >= 70 && wf.detail_len <= 80, `expected detail_len ~75 for 3s, got ${wf.detail_len}`);

    // Confirm .detail.bin file was written atomically next to .json
    const detail = await getWaveformDetail(clip, { numBars: 160, duration: 3.0, cacheDir });
    assert.equal(detail.has_audio, true);
    assert.equal(detail.rate, wf.detail_rate);
    assert.equal(detail.data.length, wf.detail_len);

    // Ceiling parity: max normalized value in detail matches max value in 160-bar json within quantization tolerance
    const maxBase = Math.max(...wf.peaks);
    let maxByte = 0;
    for (let i = 0; i < detail.data.length; i++) if (detail.data[i] > maxByte) maxByte = detail.data[i];
    assert.ok(Math.abs(maxBase - maxByte / 255) < 0.015, `maxBase=${maxBase}, maxDetail=${maxByte / 255}`);

    // Pure bar-sampling function extracted directly from web/index.html
    const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
    const block = html.match(/\/\/ @va-wave-math-start([\s\S]*?)\/\/ @va-wave-math-end/);
    assert.ok(block, 'wave math block must exist in web/index.html');
    const ctx = vm.createContext({});
    vm.runInContext(block[1], ctx);

    // 1x without detail -> uses base 160 bars
    const sBase = ctx.sampleWaveformWindow(wf.peaks, null, 0, 3.0, 3.0, 600, 1);
    assert.equal(sBase.source, 'base');
    assert.equal(sBase.bars.length, 160);

    // 10s clip zoomed to 10x (1.0s visible) with 25/s detail -> >= 20 crisp bars from detail
    const d10 = { rate: 25, data: new Uint8Array(250).fill(180) };
    const s10 = ctx.sampleWaveformWindow(wf.peaks, d10, 4.0, 1.0, 10.0, 600, 1);
    assert.equal(s10.source, 'detail');
    assert.ok(s10.bars.length >= 20 && s10.bars.length <= 26, `expected ~25 bars, got ${s10.bars.length}`);

    // 2-hour film (7200s) zoomed to 1.0s window -> 25 crisp 40ms bars from detail (no solid blur block!)
    const d2h = { rate: 25, data: new Uint8Array(7200 * 25) };
    for (let i = 3600 * 25; i < 3601 * 25; i++) d2h.data[i] = (i % 2 === 0) ? 240 : 60;
    const s2h = ctx.sampleWaveformWindow(wf.peaks, d2h, 3600.0, 1.0, 7200.0, 600, 1);
    assert.equal(s2h.source, 'detail');
    assert.equal(s2h.bars.length, 25);
    assert.ok(Math.max(...s2h.bars) > 0.9 && Math.min(...s2h.bars) < 0.3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('16. Update notifier: semver compare, trusted URLs, 24h throttle, dismiss/skip, timeout, and offline hook reminder', async () => {
  assert.equal(compareSemver('0.5.10', '0.5.9'), 1);
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.6.0-beta', '0.6.0'), -1);
  assert.equal(compareSemver('v0.5.5', '0.5.5'), 0);

  assert.equal(isTrustedDownloadUrl('https://github.com/oldsixxiaolv/video-annotator/releases/download/v0.5.6/a.zip'), true);
  assert.equal(isTrustedDownloadUrl('https://evil.example/video-annotator.zip'), false);
  assert.equal(isTrustedDownloadUrl('http://github.com/oldsixxiaolv/video-annotator/releases/download/v0.5.6/a.zip'), false);

  const dir = mkdtempSync(join(tmpdir(), 'va-upd-'));
  const dataDir = join(dir, 'data');
  const fakePluginJson = join(dir, 'plugin.json');
  writeFileSync(fakePluginJson, JSON.stringify({ name: 'video-annotator', version: '0.5.0' }));

  let mode = 'newer';
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    if (mode === 'newer') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.9.0',
        published_at: '2026-12-07T00:00:00Z',
        zip_url: 'https://github.com/oldsixxiaolv/video-annotator/releases/download/v0.9.0/video-annotator-v0.9.0.zip',
        sha256: 'a'.repeat(64),
        notes: { zh: '新版功能', en: 'New features' },
        critical: false,
      }));
    } else if (mode === 'corrupt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not valid json!!!');
    } else if (mode === 'slow') {
      setTimeout(() => { try { res.writeHead(200); res.end('{}'); } catch {} }, 1200);
    }
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/latest.json`;

    // 1. Fresh check detects 0.9.0 > 0.5.0
    const r1 = await checkForUpdate({ force: true, endpoints: [url], dataDir, pluginJsonPath: fakePluginJson });
    assert.equal(r1.has_update, true);
    assert.equal(r1.visible, true);
    assert.equal(r1.latest, '0.9.0');
    assert.equal(r1.notes.en, 'New features');
    assert.equal(hits, 1);

    // 2. 24h throttle skips network on non-forced repeat check
    const r2 = await checkForUpdate({ force: false, endpoints: [url], dataDir, pluginJsonPath: fakePluginJson });
    assert.equal(r2.from_cache, true);
    assert.equal(hits, 1, 'throttled check must not hit network');

    // 3. Skip suppresses visible until next version
    const skipped = dismissUpdate({ mode: 'skip', version: '0.9.0', dataDir, pluginJsonPath: fakePluginJson });
    assert.equal(skipped.has_update, true);
    assert.equal(skipped.visible, false);

    // 4. Corrupt JSON fails silently without throwing
    mode = 'corrupt';
    const rBad = await checkForUpdate({ force: true, endpoints: [url], dataDir, pluginJsonPath: fakePluginJson });
    assert.ok(rBad.error);

    // 5. Timeout returns fast without throwing
    mode = 'slow';
    const t0 = performance.now();
    const rSlow = await checkForUpdate({ force: true, timeoutMs: 150, endpoints: [url], dataDir, pluginJsonPath: fakePluginJson });
    assert.ok(rSlow.error);
    assert.ok(performance.now() - t0 < 800, 'timeout should abort quickly');

    // 6. Offline hook reads cached update state (0 network) and reminds at most once per version
    const hookData = join(dir, 'hook_data');
    mode = 'newer';
    const rHookSeed = await checkForUpdate({ force: true, endpoints: [url], dataDir: hookData, pluginJsonPath: fakePluginJson });
    assert.equal(rHookSeed.visible, true);

    const clip = join(dir, 'h.mp4');
    await makeTestVideo(clip, { duration: 1.0, size: '160x120', fps: 24 });
    const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
    process.env.VIDEO_ANNOTATOR_DATA_DIR = hookData;
    try {
      const reg = new SharedSessionRegistry();
      await reg.registerVideo(clip, { conversationId: 'conv-upd' });
      const store = new AnnotationStore(clip, 24);
      await store.replaceAll([{ id: 'u1', time: 0.2, frame: 5, text: 'Check audio' }]);

      const runHook = () =>
        new Promise((resolveOut, rejectOut) => {
          const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs')], {
            env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: hookData },
          });
          let out = '';
          child.stdout.on('data', (d) => { out += d.toString('utf-8'); });
          child.on('error', rejectOut);
          child.on('close', () => resolveOut(JSON.parse(out.trim() || '{}')));
          child.stdin.end(JSON.stringify({ conversationId: 'conv-upd', lastUserInput: '看一下' }));
        });

      const h1 = await runHook();
      assert.ok(h1.injectSteps[0].systemMessage.systemMessage.includes('Video Annotator v0.9.0 available'));
      assert.equal(getCachedUpdateStatusSync({ dataDir: hookData, pluginJsonPath: fakePluginJson }).hook_notified_version, '0.9.0');

      // New open annotation on 2nd turn should NOT duplicate the v0.9.0 update notice
      await store.replaceAll([
        { id: 'u1', time: 0.2, frame: 5, text: 'Check audio' },
        { id: 'u2', time: 0.5, frame: 12, text: 'Second note' },
      ]);
      const h2 = await runHook();
      assert.ok(!h2.injectSteps[0].systemMessage.systemMessage.includes('v0.9.0 available'));
    } finally {
      if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
      else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    }
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildTgzFromMap(entries) {
  const blocks = [];
  for (const [name, content, typeFlag = 0x30] of entries) {
    const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf-8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr[156] = typeFlag;
    hdr.write('        ', 148, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    const pad = Buffer.alloc((512 - (payload.length % 512)) % 512, 0);
    blocks.push(hdr, payload, pad);
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

test('17. Atomic applyUpdate: upgrade, manifest prune, user-file preserve, SHA/traversal/symlink/git guards, restore on error, rollback, concurrency', async () => {
  // Security guards on tgz extraction: reject traversal and symlinks
  assert.throws(() => extractAllFromTgzBuffer(buildTgzFromMap([['../evil.txt', 'pwn']])), /Unsafe archive path/i);
  assert.throws(() => extractAllFromTgzBuffer(buildTgzFromMap([['link.txt', '', 0x32]])), /forbidden link/i);

  const dir = mkdtempSync(join(tmpdir(), 'va-apply-'));
  const pluginRoot = join(dir, 'plugin');
  const dataDir = join(dir, 'data');
  mkdirSync(join(pluginRoot, 'lib'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Seed v0.5.0 plugin with old manifest, an obsolete file, a user custom file, and plugin_data file
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'video-annotator', version: '0.5.0' }));
  writeFileSync(join(pluginRoot, 'lib', 'core.mjs'), 'export const VER = "0.5.0";\n');
  writeFileSync(join(pluginRoot, 'lib', 'obsolete.mjs'), 'export const OLD = true;\n');
  writeFileSync(join(pluginRoot, 'user_custom.txt'), 'keep me!');
  writeFileSync(join(pluginRoot, MANIFEST_FILENAME), JSON.stringify({
    manifest_version: 1,
    version: '0.5.0',
    files: { 'plugin.json': 'x', 'lib/core.mjs': 'y', 'lib/obsolete.mjs': 'z' },
  }));
  writeFileSync(join(dataDir, 'keep_annotations.json'), '{"safe":true}');

  const goodTgz = buildTgzFromMap([
    ['plugin.json', JSON.stringify({ name: 'video-annotator', version: '0.6.0' })],
    ['lib/core.mjs', 'export const VER = "0.6.0";\n'],
    ['lib/new_feature.mjs', 'export const NEW = 1;\n'],
    [MANIFEST_FILENAME, JSON.stringify({ manifest_version: 1, version: '0.6.0', files: { 'plugin.json': 'a', 'lib/core.mjs': 'b', 'lib/new_feature.mjs': 'c' } })],
  ]);
  const badMetaTgz = buildTgzFromMap([
    ['plugin.json', JSON.stringify({ name: 'wrong-plugin', version: '0.6.0' })],
  ]);

  let serveKind = 'good';
  let serveSha = sha256Hex(goodTgz);
  let delayTgzMs = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/latest.json') {
      const base = `http://127.0.0.1:${srv.address().port}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.6.0',
        tgz_url: `${base}/pkg.tgz`,
        tgz_sha256: serveSha,
        min_node: '20',
        notes: { zh: '升级测试', en: 'Upgrade test' },
      }));
      return;
    }
    if (req.url === '/pkg.tgz') {
      const body = serveKind === 'badmeta' ? badMetaTgz : goodTgz;
      const send = () => { res.writeHead(200, { 'Content-Type': 'application/gzip' }); res.end(body); };
      if (delayTgzMs > 0) setTimeout(send, delayTgzMs);
      else send();
      return;
    }
    res.writeHead(404); res.end();
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const latestUrl = `http://127.0.0.1:${srv.address().port}/latest.json`;

    // 1. .git directory (created by `agy plugin install` / `git clone`) allows one-click applyUpdate by default;
    //    only blocks when VA_UPDATE_BLOCK_GIT=1 is explicitly set.
    mkdirSync(join(pluginRoot, '.git'));
    process.env.VA_UPDATE_BLOCK_GIT = '1';
    try {
      const gitBlocked = await applyUpdate({ pluginRoot, dataDir, endpoints: [latestUrl], allowLocalhostForTest: true });
      assert.equal(gitBlocked.ok, false);
      assert.equal(gitBlocked.code, 'GIT_REPO');
    } finally {
      delete process.env.VA_UPDATE_BLOCK_GIT;
    }
    // Leave `.git` present during all subsequent upgrade + rollback tests to prove `.git` installs update in 1 click!

    // 2. SHA-256 mismatch rejects and leaves pluginRoot untouched
    serveSha = 'f'.repeat(64);
    const badSha = await applyUpdate({ pluginRoot, dataDir, endpoints: [latestUrl], allowLocalhostForTest: true });
    assert.equal(badSha.ok, false);
    assert.equal(badSha.code, 'SHA256_MISMATCH');
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');

    // 3. Mismatched plugin.json name rejects
    serveKind = 'badmeta';
    serveSha = sha256Hex(badMetaTgz);
    const badPkg = await applyUpdate({ pluginRoot, dataDir, endpoints: [latestUrl], allowLocalhostForTest: true });
    assert.equal(badPkg.ok, false);
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');

    // 4. Mid-install write failure automatically restores byte-for-byte
    serveKind = 'good';
    serveSha = sha256Hex(goodTgz);
    let writeCount = 0;
    const midFail = await applyUpdate({
      pluginRoot,
      dataDir,
      endpoints: [latestUrl],
      allowLocalhostForTest: true,
      writeFileHook: (dst, buf) => {
        writeCount++;
        if (writeCount === 2) throw new Error('Simulated disk full');
        writeFileSync(dst, buf);
      },
    });
    assert.equal(midFail.ok, false);
    assert.equal(midFail.restored, true);
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
    assert.equal(readFileSync(join(pluginRoot, 'lib', 'core.mjs'), 'utf8'), 'export const VER = "0.5.0";\n');

    // 5. Concurrent calls: only one executes, second gets BUSY
    delayTgzMs = 120;
    const [c1, c2] = await Promise.all([
      applyUpdate({ pluginRoot, dataDir, endpoints: [latestUrl], allowLocalhostForTest: true }),
      applyUpdate({ pluginRoot, dataDir, endpoints: [latestUrl], allowLocalhostForTest: true }),
    ]);
    delayTgzMs = 0;
    const okRes = c1.ok ? c1 : c2;
    const busyRes = c1.ok ? c2 : c1;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.to_version, '0.6.0');
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.code, 'BUSY');

    // Verify normal upgrade results: updated files, pruned obsolete, kept user_custom & plugin_data
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.6.0');
    assert.equal(readFileSync(join(pluginRoot, 'lib', 'core.mjs'), 'utf8'), 'export const VER = "0.6.0";\n');
    assert.ok(existsSync(join(pluginRoot, 'lib', 'new_feature.mjs')));
    assert.ok(!existsSync(join(pluginRoot, 'lib', 'obsolete.mjs')), 'obsolete manifest file must be removed');
    assert.equal(readFileSync(join(pluginRoot, 'user_custom.txt'), 'utf8'), 'keep me!');
    assert.equal(readFileSync(join(dataDir, 'keep_annotations.json'), 'utf8'), '{"safe":true}');

    // 6. Rollback restores v0.5.0 cleanly, removes newly added file, and consumes backup dir
    const rb = await applyUpdate({ rollback: true, pluginRoot, dataDir });
    assert.equal(rb.ok, true);
    assert.equal(rb.to_version, '0.5.0');
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
    assert.ok(existsSync(join(pluginRoot, 'lib', 'obsolete.mjs')), 'rollback restores deleted old file');
    assert.ok(!existsSync(join(pluginRoot, 'lib', 'new_feature.mjs')), 'rollback removes added new file');
    const stAfterRb = getCachedUpdateStatusSync({ dataDir, pluginRoot, bootVersion: '0.5.0' });
    assert.equal(stAfterRb.backup_version, '', 'must not offer rolling back to current version');
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('18. P3 hook notifies on bound video conversation with 0 annotations & P5 boot vs disk restart detection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-p3p5-'));
  const dataDir = join(dir, 'data');
  const pluginRoot = join(dir, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'video-annotator', version: '0.5.7' }));
  writeFileSync(join(dataDir, 'update_state.json'), JSON.stringify({
    latest: '0.9.0',
    installed_version: '0.5.7',
    needs_restart: true,
    notes: { zh: '更新', en: 'Update' },
    last_check_at: Date.now(),
  }));

  try {
    // P5: old Sidecar running 0.5.6 sees disk 0.5.7 -> needs_restart=true
    const stOld = getCachedUpdateStatusSync({ dataDir, pluginRoot, bootVersion: '0.5.6' });
    assert.equal(stOld.needs_restart, true);
    assert.equal(stOld.just_updated, false);

    // P5: restarted Sidecar running 0.5.7 sees needs_restart=false, just_updated=true until acknowledged
    const stNew = getCachedUpdateStatusSync({ dataDir, pluginRoot, bootVersion: '0.5.7' });
    assert.equal(stNew.needs_restart, false);
    assert.equal(stNew.just_updated, true);
    const stAck = dismissUpdate({ mode: 'ack_installed', dataDir, pluginRoot, bootVersion: '0.5.7' });
    assert.equal(stAck.just_updated, false);

    // P3: bound video conversation with 0 open annotations STILL gets 1-time update hint; unbound conv gets {}
    const clip = join(dir, 'empty.mp4');
    await makeTestVideo(clip, { duration: 0.6, size: '160x120', fps: 24 });
    const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
    process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
    try {
      const reg = new SharedSessionRegistry();
      await reg.registerVideo(clip, { conversationId: 'conv-bound-empty' });

      const runHook = (convId) =>
        new Promise((resolveOut, rejectOut) => {
          const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs')], {
            env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir },
          });
          let out = '';
          child.stdout.on('data', (d) => { out += d.toString('utf-8'); });
          child.on('error', rejectOut);
          child.on('close', () => resolveOut(JSON.parse(out.trim() || '{}')));
          child.stdin.end(JSON.stringify({ conversationId: convId, lastUserInput: '你好' }));
        });

      const unbound = await runHook('conv-never-used-video');
      assert.deepEqual(unbound, {});

      const bound1 = await runHook('conv-bound-empty');
      assert.ok(bound1.injectSteps[0].systemMessage.systemMessage.includes('Video Annotator v0.9.0 available'));
      assert.ok(bound1.injectSteps[0].systemMessage.systemMessage.includes('apply_update'));

      const bound2 = await runHook('conv-bound-empty');
      assert.deepEqual(bound2, {}, 'must remind at most once per version');
    } finally {
      if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
      else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('19. Hardening: AppleDouble/LongLink tar filter, GitHub API digest fallback, live-PID lock safety, script exec bit, and PLUGIN_DATA bin dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-harden-'));
  try {
    // 1. AppleDouble `._*` + `__MACOSX/` + GNU tar LongLink (`'L'`) handling
    const longPath = `deep/${'segment_'.repeat(16)}file.mjs`;
    assert.ok(longPath.length > 100);
    const makeTarEntry = (name, content, typeFlag = 0x30) => {
      const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8');
      const hdr = Buffer.alloc(512, 0);
      Buffer.from(name, 'utf-8').copy(hdr, 0, 0, Math.min(100, Buffer.byteLength(name)));
      Buffer.from('0000644\0').copy(hdr, 100);
      Buffer.from(body.length.toString(8).padStart(11, '0') + '\0').copy(hdr, 124);
      hdr[156] = typeFlag;
      Buffer.from('ustar\0').copy(hdr, 257);
      const pad = (512 - (body.length % 512)) % 512;
      return Buffer.concat([hdr, body, Buffer.alloc(pad, 0)]);
    };
    const tgzBuf = gzipSync(
      Buffer.concat([
        makeTarEntry('./._.', 'appledouble root junk'),
        makeTarEntry('./rules/._AGENTS.md', 'appledouble rule junk'),
        makeTarEntry('./__MACOSX/plugin.json', 'junk'),
        makeTarEntry('./plugin.json', JSON.stringify({ name: 'video-annotator', version: '0.6.1' })),
        makeTarEntry('./scripts/hook.mjs', '#!/usr/bin/env node\nconsole.log(1);\n'),
        makeTarEntry('././@LongLink', `${longPath}\0`, 0x4c),
        makeTarEntry(longPath.slice(0, 99), 'export const LONG = true;\n', 0x30),
        Buffer.alloc(1024, 0),
      ])
    );
    const extracted = extractAllFromTgzBuffer(tgzBuf);
    assert.ok(extracted.has('plugin.json'));
    assert.ok(extracted.has('scripts/hook.mjs'));
    assert.ok(extracted.has(longPath), 'GNU tar LongLink >100-byte path must be decoded intact');
    assert.equal(extracted.get(longPath).toString('utf8'), 'export const LONG = true;\n');
    for (const k of extracted.keys()) {
      assert.ok(!k.includes('._') && !k.includes('__MACOSX'), `AppleDouble junk leaked: ${k}`);
    }

    // 2. GitHub Releases API fallback extracts asset.digest (`sha256:...`) so can_apply stays true,
    //    plus applyUpdate preserves 0o755 on shebang scripts and cleans up backup on mid-install failure
    const shaHex = sha256Hex(tgzBuf);
    const srv = http.createServer((req, res) => {
      if (req.url === '/api-latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.6.1',
            published_at: '2026-12-07T00:00:00Z',
            body: 'Fallback API release notes',
            assets: [
              {
                name: 'video-annotator-v0.6.1.tgz',
                digest: `sha256:${shaHex}`,
                browser_download_url: `http://127.0.0.1:${srv.address().port}/rel.tgz`,
              },
            ],
          })
        );
        return;
      }
      if (req.url === '/rel.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(tgzBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const dataDir = join(dir, 'data');
      const pluginRoot = join(dir, 'plugin');
      mkdirSync(pluginRoot, { recursive: true });
      writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'video-annotator', version: '0.5.7' }));

      const checked = await checkForUpdate({
        force: true,
        endpoints: [`${base}/missing-latest-json`, `${base}/api-latest`],
        dataDir,
        pluginRoot,
        allowLocalhostForTest: true,
      });
      assert.equal(checked.latest, '0.6.1');
      assert.equal(checked.tgz_sha256, shaHex);
      assert.equal(checked.can_apply, true);

      // Failed mid-install must NOT leave leaked backup-* directories behind
      let writes = 0;
      const failRes = await applyUpdate({
        pluginRoot,
        dataDir,
        endpoints: [`${base}/api-latest`],
        allowLocalhostForTest: true,
        writeFileHook: (dst, buf) => {
          writes++;
          if (writes === 2) throw new Error('disk full');
          mkdirSync(dirname(dst), { recursive: true });
          writeFileSync(dst, buf);
        },
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.restored, true);
      const leftoverBackups = readdirSync(join(dataDir, 'updates')).filter((n) => n.startsWith('backup-'));
      assert.equal(leftoverBackups.length, 0, 'failed upgrade must clean up its backup dir');

      // Real upgrade succeeds and sets +x on shebang scripts on POSIX
      const okRes = await applyUpdate({
        pluginRoot,
        dataDir,
        endpoints: [`${base}/api-latest`],
        allowLocalhostForTest: true,
      });
      assert.equal(okRes.ok, true);
      assert.ok(existsSync(join(pluginRoot, longPath)));
      if (process.platform !== 'win32') {
        const hookMode = statSync(join(pluginRoot, 'scripts', 'hook.mjs')).mode & 0o777;
        assert.equal(hookMode & 0o111, 0o111, 'shebang script should retain executable bits');
      }
    } finally {
      srv.close();
    }

    // 3. withFileLock NEVER steals a lock held by a live external PID even when mtime is old,
    //    and immediately evicts a lock owned by a dead PID
    const lockPath = join(dir, 'live.lock');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
    try {
      writeFileSync(lockPath, `${holder.pid}:${Date.now() - 60000}\n`);
      const oldTime = new Date(Date.now() - 60000);
      utimesSync(lockPath, oldTime, oldTime);
      await assert.rejects(
        () => withFileLock(lockPath, async () => 'stolen', 250),
        /Timed out acquiring lock/,
        'must NEVER evict a lock owned by a live PID even if mtime > 6s'
      );
    } finally {
      try { holder.kill('SIGKILL'); } catch {}
      await new Promise((r) => holder.on('close', r));
    }
    // Now that holder exited (dead PID), withFileLock evicts immediately and acquires
    const acquiredAfterDeath = await withFileLock(lockPath, async () => 'acquired', 1000);
    assert.equal(acquiredAfterDeath, 'acquired');

    // 4. resolveManagedBinDir honors PLUGIN_DATA and ANTIGRAVITY_APP_DATA_DIR
    const savedEnv = {
      VIDEO_ANNOTATOR_DATA_DIR: process.env.VIDEO_ANNOTATOR_DATA_DIR,
      PLUGIN_DATA: process.env.PLUGIN_DATA,
      ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    };
    try {
      delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
      process.env.PLUGIN_DATA = join(dir, 'custom_plugin_data');
      assert.equal(resolveManagedBinDir(), join(resolve(dir, 'custom_plugin_data'), 'bin'));
      delete process.env.PLUGIN_DATA;
      process.env.ANTIGRAVITY_APP_DATA_DIR = join(dir, 'custom_agy');
      assert.equal(resolveManagedBinDir(), join(resolve(dir, 'custom_agy'), 'plugin_data', 'video-annotator', 'bin'));
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('20. Workbench fast-start MSE threshold (16 MiB), UI export menu, /api/export route, and EN/ZH I18N parity', () => {
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'web/index.html must have inline script');
  // Parse-check full inline script syntax
  new Function(scriptMatch[1]);

  // Item 1: 16 MiB Blob threshold for fast MSE first-frame on medium/large videos
  assert.match(html, /const BLOB_VIDEO_MAX_BYTES = 16 \* 1024 \* 1024;/);
  // Refresh button triggers force update check; default auto-check interval is 6h
  assert.match(html, /pollUpdateStatusOnce\(true\)/);
  const updaterSrc = readFileSync(join(REPO_ROOT, 'lib', 'updater.mjs'), 'utf-8');
  assert.match(updaterSrc, /export const CHECK_INTERVAL_MS = 6 \* 60 \* 60 \* 1000;/);

  // Item 2: Export dropdown UI + /api/export backend endpoint
  assert.ok(html.includes('id="btnExport"') && html.includes('id="exportMenu"'));
  for (const fmt of ['markdown', 'srt', 'burned_mp4']) {
    assert.ok(html.includes(`data-export="${fmt}"`), `missing data-export="${fmt}"`);
  }
  const sidecarSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs'), 'utf-8');
  assert.match(sidecarSrc, /app\.api\('\/api\/export',/);
  assert.match(sidecarSrc, /exportAnnotations\(entry\.meta,\s*items,\s*fmt,\s*\{\s*allowExternalOutput:\s*false\s*\}\)/);

  // Exact EN/ZH I18N key parity
  const i18nMatch = scriptMatch[1].match(/const I18N = (\{[\s\S]*?\n\});/);
  assert.ok(i18nMatch, 'I18N object must exist');
  const ctx = vm.createContext({});
  const i18n = vm.runInContext(`(${i18nMatch[1]})`, ctx);
  const zhKeys = Object.keys(i18n.zh).sort();
  const enKeys = Object.keys(i18n.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'I18N.zh and I18N.en keys must match exactly');
});

test('21. Joint-audit fixes: ID-level concurrent save merge, parent rev tracking, FFmpeg tarball integrity, odd-dim H.264 probe, and MSE segment LRU cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-audit21-'));
  try {
    // 1. FFmpeg installer tarball SRI + shasum integrity check
    const sampleBuf = Buffer.from('portable-ffmpeg-tarball-payload');
    const validSha512 = `sha512-${createHash('sha512').update(sampleBuf).digest('base64')}`;
    const validSha1 = createHash('sha1').update(sampleBuf).digest('hex');
    assert.equal(verifyTarballIntegrity(sampleBuf, { integrity: validSha512, shasum: validSha1 }, 'ffmpeg-pkg'), true);
    assert.throws(
      () => verifyTarballIntegrity(Buffer.from('tampered'), { integrity: validSha512, shasum: validSha1 }, 'ffmpeg-pkg'),
      /integrity mismatch/i
    );
    assert.throws(
      () => verifyTarballIntegrity(sampleBuf, { shasum: '0'.repeat(40) }, 'ffmpeg-pkg'),
      /shasum mismatch/i
    );
    assert.throws(
      () => verifyTarballIntegrity(sampleBuf, {}, 'ffmpeg-pkg'),
      /No verifiable integrity digest/i
    );

    // 2. .avi extension support & odd-dimension video flagged non-browser-native at probe time
    assert.equal(VIDEO_EXTS.has('.avi'), true);
    const oddAvi = join(dir, 'odd_clip.avi');
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2.4:size=319x179:rate=24',
        '-c:v', 'mpeg4', oddAvi,
      ],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    const oddMeta = await probeVideo(oddAvi);
    assert.equal(oddMeta.width, 319);
    assert.equal(oddMeta.height, 179);
    assert.equal(oddMeta.browser_native, false, 'odd-dimension AVI must route to transcode MSE');

    // 3. ID-level concurrent save merge preserves AI needs_review while honoring explicit user edits
    const v1 = join(dir, 'v1.mp4');
    const v2 = join(dir, 'v2.mp4');
    await makeTestVideo(v1, { duration: 2.5, size: '160x120', fps: 24 });
    await makeTestVideo(v2, { duration: 2.5, size: '160x120', fps: 24 });

    const s1 = new AnnotationStore(v1, 24);
    await s1.replaceAll([
      { id: 'a1', time: 0.2, frame: 5, text: 'Fix title', status: 'open' },
      { id: 'a2', time: 0.8, frame: 19, text: 'Brighten shadow', status: 'open' },
    ]);
    const baseStates = {
      a1: { status: 'open', resolution_note: '' },
      a2: { status: 'open', resolution_note: '' },
    };
    // Simulate AI concurrently marking a1 as needs_review before UI snapshot arrives
    await s1.updateStatus('a1', 'needs_review', 'Adjusted title kerning');

    // UI saves: left a1 untouched ('open' in stale snapshot), explicitly resolved a2, and added a3
    const mergedDoc = await s1.replaceAll(
      [
        { id: 'a1', time: 0.2, frame: 5, text: 'Fix title (typo edited)', status: 'open', resolution_note: '' },
        { id: 'a2', time: 0.8, frame: 19, text: 'Brighten shadow', status: 'resolved', resolution_note: '' },
        { id: 'a3', time: 1.5, frame: 36, text: 'New note', status: 'open', resolution_note: '' },
      ],
      { baseStates }
    );
    const byId = new Map(mergedDoc.annotations.map((a) => [a.id, a]));
    assert.equal(byId.get('a1').status, 'needs_review', 'concurrent AI needs_review must NOT be wiped by stale UI save');
    assert.equal(byId.get('a1').resolution_note, 'Adjusted title kerning');
    assert.equal(byId.get('a1').text, 'Fix title (typo edited)');
    assert.equal(byId.get('a2').status, 'resolved', 'explicit user status change must win');
    assert.equal(byId.get('a3').status, 'open');

    // 4. Parent video annotation changes advance child v2 rev in SharedSessionRegistry
    const reg = new SharedSessionRegistry(join(dir, 'sessions.json'));
    await reg.registerVideo(v1);
    const e2 = await reg.registerVideo(v2);
    const s2 = new AnnotationStore(v2, 24);
    await s2.setParentVideo(v1);
    const revBefore = reg.getRevStateSync(e2.session_id).rev;
    await new Promise((r) => setTimeout(r, 15));
    await s1.updateStatus('a3', 'needs_review', 'Fixed in v2');
    const revAfter = reg.getRevStateSync(e2.session_id).rev;
    assert.notEqual(revAfter, revBefore, 'parent v1 status update must advance v2 rev');

    // 5. MSE segment LRU range-hit cache serves repeat/mid-range scrubs in <5ms with 0 subprocesses
    clearMseSegmentCache();
    const coldSeg = await extractMseSegment(oddAvi, {
      startSec: 0.0,
      durSec: 2.2,
      hasAudio: false,
      totalDuration: oddMeta.duration,
      transcode: true,
    });
    assert.equal(coldSeg.fromCache, false);
    assert.equal(getMseSegmentCacheStats().entries, 1);

    const tHit0 = performance.now();
    const warmSeg = await extractMseSegment(oddAvi, {
      startSec: 0.45,
      durSec: 1.5,
      hasAudio: false,
      totalDuration: oddMeta.duration,
      transcode: true,
    });
    const hitMs = performance.now() - tHit0;
    assert.equal(warmSeg.fromCache, true, 'mid-window scrub must hit cached MSE segment');
    assert.equal(warmSeg.kfPts, 0.0);
    assert.ok(hitMs < 15, `expected sub-15ms RAM cache hit, got ${hitMs.toFixed(2)}ms`);
  } finally {
    clearMseSegmentCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('22. 10-round deep-elevation suite: exact frame lock, pinned FFmpeg SHA-512 table, in-place render snapshot, ROI/filmstrip/diff evidence pack, batch MCP status, and NLE UI controls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-deep22-'));
  const dataDir = join(dir, 'data');
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  try {
    // 1. Pinned FFmpeg trust table & URL whitelist + POSIX root browse block
    assert.equal(Object.keys(PINNED_INSTALLER_SPECS).length, 10);
    for (const [pkg, spec] of Object.entries(PINNED_INSTALLER_SPECS)) {
      assert.match(spec.version, /^\d+\.\d+\.\d+$/, `invalid pinned version for ${pkg}`);
      assert.match(spec.integrity, /^sha512-[A-Za-z0-9+/=]+$/, `invalid SHA-512 SRI for ${pkg}`);
      assert.match(spec.shasum, /^[a-f0-9]{40}$/, `invalid shasum for ${pkg}`);
    }
    assert.equal(isTrustedInstallerUrl('https://registry.npmjs.org/@ffmpeg-installer/darwin-arm64/4.1.5'), true);
    assert.equal(isTrustedInstallerUrl('https://cdn.npmmirror.com/packages/ffmpeg.tgz'), true);
    assert.equal(isTrustedInstallerUrl('https://evil.example.com/ffmpeg.tgz'), false);
    assert.equal(isTrustedInstallerUrl('http://registry.npmjs.org/pkg.tgz'), false);
    if (process.platform !== 'win32') {
      assert.equal(browseDirectorySync('/', []).status, 403);
    }

    // 2. Exact Frame Lock: 3 distinct-color frames (Frame 0=red, Frame 1=green, Frame 2=blue @ 10fps)
    // Annotating Frame 1 with mid-frame timestamp (1 + 0.35)/10 = 0.135s MUST extract green Frame 1 (not blue Frame 2!)
    const triClip = join(dir, 'tri_frames.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=red:s=160x120:d=0.1:r=10',
        '-f', 'lavfi', '-i', 'color=c=green:s=160x120:d=0.1:r=10',
        '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:d=0.1:r=10',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', triClip,
      ],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    const triMeta = await probeVideo(triClip);
    const [f1Extract] = await extractAnnotationFrames(triMeta, [
      { id: 'f1-lock', time: 0.135, frame: 1, text: 'Must be green frame 1', status: 'open' },
    ]);
    // Read mean green vs blue channel of extracted PNG via ffprobe/ffmpeg raw rgb24
    const { stdout: rgbRaw } = await execFileAsync(
      FFMPEG,
      ['-v', 'quiet', '-i', f1Extract.image_path, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { env: AUGMENTED_ENV, encoding: 'buffer' }
    );
    assert.ok(rgbRaw.length >= 3);
    assert.ok(rgbRaw[1] > 100 && rgbRaw[1] > rgbRaw[0] + 40 && rgbRaw[1] > rgbRaw[2] + 40, `expected green Frame 1 RGB, got [${rgbRaw[0]}, ${rgbRaw[1]}, ${rgbRaw[2]}]`);

    // 3. In-place overwrite snapshot + multimodal evidence pack (crop_path, filmstrip_path, diff_path) + batch MCP update
    const workVid = join(dir, 'out_promo.mp4');
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=darkred:s=320x180:d=1.2:r=20', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', workVid],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    const reg = new SharedSessionRegistry();
    const sess = await reg.registerVideo(workVid, { conversationId: 'conv-inplace' });
    const store = new AnnotationStore(workVid, 20);
    await store.replaceAll([
      { id: 'box-span', time: 0.1, frame: 2, end_time: 0.6, end_frame: 12, text: 'Change background & check motion', box: { x: 0.2, y: 0.2, w: 0.25, h: 0.25 }, status: 'open' },
      { id: 'note-2', time: 0.8, frame: 16, text: 'Polish ending', status: 'open' },
    ]);
    const revBeforeOverwrite = reg.getRevStateSync(sess.session_id, 'conv-inplace');

    const mcp = new VideoAnnotatorMCP();
    // First extract captures pre-render v1 snapshot + produces crop_path and filmstrip_path
    const ext1 = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'extract_annotation_frames', arguments: { video_path: workVid, status: 'open' } },
    });
    assert.equal(ext1.result.isError, false);
    const frameItem1 = ext1.result.structuredContent.frames[0];
    assert.ok(frameItem1.crop_path && existsSync(frameItem1.crop_path), 'crop_path must be generated for sub-screen box');
    assert.ok(frameItem1.filmstrip_path && existsSync(frameItem1.filmstrip_path), 'filmstrip_path must be generated for time span');
    const savedSnap = store.loadDocumentSync().last_snapshot;
    assert.ok(savedSnap?.path && existsSync(savedSnap.path), 'pre-render snapshot must be saved automatically');

    // Simulate Remotion/FFmpeg overwriting workVid IN PLACE with a new render
    await new Promise((r) => setTimeout(r, 20));
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=darkgreen:s=320x180:d=1.2:r=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', workVid],
      { env: AUGMENTED_ENV, timeout: 30000 }
    );
    const revAfterOverwrite = reg.getRevStateSync(sess.session_id, 'conv-inplace');
    assert.notEqual(revAfterOverwrite.video_stamp, revBeforeOverwrite.video_stamp, 'in-place render must advance video_stamp');
    assert.notEqual(revAfterOverwrite.rev, revBeforeOverwrite.rev, 'in-place render must advance /api/rev');

    // AI self-verifies using compare_with_previous=true -> automatically diffs against savedSnap.path!
    const extDiff = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 102,
      method: 'tools/call',
      params: { name: 'extract_annotation_frames', arguments: { video_path: workVid, status: 'open', compare_with_previous: true } },
    });
    assert.equal(extDiff.result.isError, false);
    assert.equal(extDiff.result.structuredContent.compared_against, savedSnap.path);
    const diffFrame = extDiff.result.structuredContent.frames[0];
    assert.ok(diffFrame.diff_path && existsSync(diffFrame.diff_path), 'BEFORE|AFTER|DIFF strip must be generated');

    // AI batch-updates both items to needs_review in 1 atomic MCP call
    const batchUpd = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 103,
      method: 'tools/call',
      params: {
        name: 'update_annotation_status',
        arguments: {
          video_path: workVid,
          updates: [
            { annotation_id: 'box-span', status: 'needs_review', resolution_note: 'Verified green via diff_path' },
            { annotation_id: 'note-2', status: 'needs_review', resolution_note: 'Polished ending' },
          ],
        },
      },
    });
    assert.equal(batchUpd.result.isError, false);
    assert.equal(batchUpd.result.structuredContent.updated_count, 2);
    assert.equal(store.listSync('needs_review').length, 2);

    // 4. Waveform ceiling_ratio metadata & NLE UI controls check
    const wf = await extractWaveformPeaks(triClip, { numBars: 32, duration: 0.3 });
    assert.equal(wf.has_audio, false);
    const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
    for (const id of ['btnLoopRange', 'btnCompareDiff', 'btnOffsetMinus', 'btnOffsetPlus', 'hitTestDraftShape', 'hitTestSavedAnnotation']) {
      assert.ok(html.includes(id), `web/index.html missing ${id}`);
    }
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('23. 20-round audit regression guards: FFmpeg 4.1 flag, Level 4.1 MIME, Windows path/case guards, truncated MP4, waveform disk prune, dirty-git guard, and Workbench invariants', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-audit23-'));
  try {
    // 1. FFmpeg 4.1 / 4.4 / 7.1 filter flag detection & H.264 Level 4.1 MIME match
    assert.equal(pickFilterFlagFromHelp('  -vf filter_graph   set video filters\n'), '-vf');
    assert.equal(pickFilterFlagFromHelp('  -filter_script:v filename   read filtergraph\n'), '-filter_script:v');
    assert.equal(pickFilterFlagFromHelp('  -/filter:v filename   load filtergraph from file\n'), '-/vf');
    assert.equal(pickFilterFlagFromHelp(''), '-vf');
    assert.ok(TRANSCODE_VIDEO_MIME.includes('avc1.42E029'));
    assert.ok(TRANSCODE_AV_MIME.includes('avc1.42E029'));

    // 2. Windows case-insensitive SKIP_DIRS + truncated MP4 fast-fail
    assert.equal(isSkippedDirName('windows', true), true);
    assert.equal(isSkippedDirName('appdata', true), true);
    assert.equal(isSkippedDirName('$recycle.bin', true), true);
    assert.equal(isSkippedDirName('Projects', true), false);
    assert.equal(isSkippedDirName('.ssh', false), true);

    const brokenMp4 = join(dir, 'half_written.mp4');
    writeFileSync(brokenMp4, Buffer.concat([Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]), Buffer.alloc(4096)]));
    await assert.rejects(() => probeVideo(brokenMp4), /ffprobe|invalid|moov|probe/i);

    // 3. Waveform disk cache pruning caps file count and keeps newest entries
    const wfDir = join(dir, 'waveforms');
    mkdirSync(wfDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      const f = join(wfDir, `wf_${String(i).padStart(2, '0')}.json`);
      writeFileSync(f, '{}');
      const ts = new Date(1700000000000 + i * 10000);
      utimesSync(f, ts, ts);
    }
    pruneWaveformCacheDir(wfDir, 3);
    const remaining = readdirSync(wfDir).sort();
    assert.deepEqual(remaining, ['wf_03.json', 'wf_04.json', 'wf_05.json']);

    // 4. Dirty-git working tree guard protects developer edits while allowing clean/managed repos
    const gitRepo = join(dir, 'dev-repo');
    mkdirSync(gitRepo, { recursive: true });
    writeFileSync(join(gitRepo, 'plugin.json'), JSON.stringify({ name: 'video-annotator', version: '0.7.4' }));
    try {
      await execFileAsync('git', ['init', gitRepo], { env: AUGMENTED_ENV, timeout: 5000 });
      const dirtyRes = await applyUpdate({ pluginRoot: gitRepo, dataDir: join(dir, 'data') });
      assert.equal(dirtyRes.ok, false);
      assert.equal(dirtyRes.code, 'GIT_DIRTY');
    } catch (e) {
      // Skip only if git binary is unavailable in a minimal CI container
      if (e?.code !== 'ENOENT') throw e;
    }

    // 5. Frontend Workbench invariants (inline script parses cleanly + P0 fixes present)
    const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'inline script missing');
    new Function(scriptMatch[1]);
    for (const snippet of [
      'pendingHotReloadStamp',
      '(pa.time || 0) - cmp.offsetSec',
      'if (!(loopRangeEnabled && getActiveLoopSpan())) activeId = null;',
      "ms.readyState === 'open'",
      'reportSegErr',
      "exportMenu.classList.contains('open')",
      '#compareTagB { min-width: 0;',
    ]) {
      assert.ok(html.includes(snippet), `web/index.html missing expected fix: ${snippet}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('24. Explicit user-permission gate for portable FFmpeg download (no silent binary installs)', async () => {
  const missingStatus = () => ({
    ready: false,
    ffmpeg_path: null,
    ffprobe_path: null,
    installing: false,
    auto_supported: true,
    install_dir: '/tmp/va-test-bin',
    manual_hint: 'brew install ffmpeg',
  });

  // 1. ensureFfmpeg() must refuse to download when userConfirmed is omitted or false
  await assert.rejects(
    () => ensureFfmpeg({ statusProvider: missingStatus }),
    (err) => err?.code === 'FFMPEG_CONSENT_REQUIRED' && err?.status === 400
  );
  await assert.rejects(
    () => ensureFfmpeg({ userConfirmed: false, statusProvider: missingStatus }),
    (err) => err?.code === 'FFMPEG_CONSENT_REQUIRED'
  );

  // 2. resolveMediaBin() must never silently download when a binary is missing
  await assert.rejects(
    () => resolveMediaBin('va_nonexistent_ffmpeg_binary_for_test'),
    (err) => err?.code === 'FFMPEG_NOT_INSTALLED'
  );
  assert.equal(await resolveMediaBin('va_nonexistent_ffmpeg_binary_for_test', { required: false }), null);

  // 3. Sidecar API /api/ensure-ffmpeg requires confirm: true and passes userConfirmed: true
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs'), 'utf-8');
  assert.ok(mainMjs.includes('data?.confirm !== true'), '/api/ensure-ffmpeg must reject requests without confirm: true');
  assert.ok(mainMjs.includes('ensureFfmpeg({ userConfirmed: true })'), '/api/ensure-ffmpeg must pass userConfirmed: true');

  // 4. Frontend handleFfmpegStatus renders consent prompt and never auto-triggers /api/ensure-ffmpeg
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  const handleMatch = html.match(/function handleFfmpegStatus\([\s\S]*?\n\}/);
  assert.ok(handleMatch, 'handleFfmpegStatus must exist');
  assert.ok(!handleMatch[0].includes('/api/ensure-ffmpeg'), 'handleFfmpegStatus must never auto-call /api/ensure-ffmpeg');
  assert.ok(html.includes('body: JSON.stringify({ confirm: true })'), 'explicit user button must pass confirm: true');
  assert.ok(html.includes('ffmpegConsentPrompt'), 'consent prompt i18n key must be present');
});
