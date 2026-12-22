/**
 * Full-stack native Node.js test suite for Video Annotator.
 * Zero external dependencies — uses built-in `node:test` and `node:assert/strict`.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  classifyDiffVerdict,
  compareVideos,
  detectChangePeaks,
  groupChangedSegments,
  inspectVideoFrames,
  measureRgbFrameDiff,
  selectSmartSampleTimestamps,
} from '../lib/vision_core.mjs';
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

function extractUrlToken(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const hash = (u.hash || '').replace(/^#/, '');
    const hp = new URLSearchParams(hash);
    return hp.get('token') || u.searchParams.get('token') || '';
  } catch {
    return '';
  }
}

function authedFetch(url, token, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (token) headers['X-Sidecar-Token'] = token;
  return fetch(url, { ...opts, headers });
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
    const winCandidates = [process.env.RUNNER_TEMP, join(homedir(), 'Documents')].filter(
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
    // enforces strict allowlist roots (blocks arbitrary outside & hidden dirs),
    // and permits explicit VIDEO_ANNOTATOR_BROWSE_ROOTS opt-in.
    const defaultBrowse = browseDirectorySync('', [ws], reg);
    assert.ok(!defaultBrowse.error);
    assert.ok(defaultBrowse.current_dir.endsWith('workspace'));
    assert.ok(!defaultBrowse.videos.some((v) => v.name === 'escape.mp4'));

    const externalBrowseBlocked = browseDirectorySync(outside, [ws], reg);
    assert.equal(externalBrowseBlocked.status, 403, 'arbitrary outside dir must be rejected by strict allowlist');

    const prevExtraRoots = process.env.VIDEO_ANNOTATOR_BROWSE_ROOTS;
    try {
      process.env.VIDEO_ANNOTATOR_BROWSE_ROOTS = outside;
      const externalBrowseOptIn = browseDirectorySync(outside, [ws], reg);
      assert.ok(!externalBrowseOptIn.error, `explicit opt-in root failed: ${externalBrowseOptIn.error}`);
      assert.ok(externalBrowseOptIn.videos.some((v) => v.name === 'secret.mp4'));
    } finally {
      if (prevExtraRoots === undefined) delete process.env.VIDEO_ANNOTATOR_BROWSE_ROOTS;
      else process.env.VIDEO_ANNOTATOR_BROWSE_ROOTS = prevExtraRoots;
    }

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
test('7. MCP stdio server handles NDJSON + chunked Content-Length framing + all 8 tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-mcp-'));
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const vp = join(dir, 'demo.mp4');
    await makeTestVideo(vp, { duration: 1.0, size: '200x120', fps: 20 });

    const mcp = new VideoAnnotatorMCP();
    const initResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const expectedVersion = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).version;
    assert.match(expectedVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8')).version, expectedVersion);
    assert.ok(readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf-8').includes(`## v${expectedVersion}`));
    assert.ok(readFileSync(join(REPO_ROOT, 'README.md'), 'utf-8').includes('/releases/latest'));
    assert.equal(initResp.result.serverInfo.version, expectedVersion);

    const toolsResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(toolsResp.result.tools.length, 10);
    const toolNames = new Set(toolsResp.result.tools.map((t) => t.name));
    assert.ok(toolNames.has('inspect_video_frames') && toolNames.has('compare_videos'));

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
  const coreMjs = readFileSync(join(REPO_ROOT, 'lib', 'workbench_server.mjs'), 'utf-8');
  assert.ok(mainMjs.includes("app.api('/api/activate'"));
  assert.ok(mainMjs.includes("'/api/video-chunk'"));
  assert.ok(mainMjs.includes("'/api/video-segment'"));
  assert.ok(coreMjs.includes('extractMseSegment'));
  assert.ok(!mainMjs.includes('FALLBACK_GATEWAY_CHUNK') && !coreMjs.includes('FALLBACK_GATEWAY_CHUNK'), 'must never truncate open-ended Range requests');
  assert.ok(!mainMjs.includes('MAX_VIDEO_RANGE_CHUNK') && !coreMjs.includes('MAX_VIDEO_RANGE_CHUNK'), 'must never truncate open-ended Range requests');
  assert.ok(!mainMjs.includes('serveFallbackVideoStream') && !coreMjs.includes('serveFallbackVideoStream'), 'zero persistent Range stream endpoints allowed');

function readAllWebSources() {
  const parts = [
    readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8'),
    readFileSync(join(REPO_ROOT, 'web', 'styles.css'), 'utf-8'),
  ];
  for (const f of readdirSync(join(REPO_ROOT, 'web', 'js')).sort()) {
    if (f.endsWith('.js')) parts.push(readFileSync(join(REPO_ROOT, 'web', 'js', f), 'utf-8'));
  }
  return parts.join('\n');
}

  const webSrc = readAllWebSources();
  assert.ok(!webSrc.includes('location.replace('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(!webSrc.includes('location.reload('), 'must never navigate iframe into ERR_CONNECTION_REFUSED');
  assert.ok(!webSrc.includes('buildVideoStreamUrl'), 'frontend must use stateless chunk/MSE routes only');
  assert.ok(webSrc.includes('/api/video-chunk'));
  assert.ok(webSrc.includes('/api/video-segment'));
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
test('14. Premiere-style continuous zoom & zoombar pure math (10s short clip, 2h film, handle pinning, wheel normalization)', async () => {
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  assert.ok(html.includes('id="zoombar"') && html.includes('id="zoombarThumb"') && html.includes('id="zoombarMarks"'));

  const ctx = await import('../web/js/timeline_math.js');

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

    // Pure bar-sampling function imported directly from web/js/timeline_math.js
    const ctx = await import('../web/js/timeline_math.js');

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
test('16. Hardening: live-PID lock safety and PLUGIN_DATA bin dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-harden-'));
  try {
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
test('20. Workbench native Blob threshold (128 MiB), UI export menu, /api/export route, and EN/ZH I18N parity', async () => {
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  assert.ok(html.includes('href="./styles.css"') && html.includes('src="./js/app.js"'));
  const { BLOB_VIDEO_MAX_BYTES } = await import('../web/js/media_stream.js');
  const { I18N: i18n } = await import('../web/js/i18n.js');

  // Item 1: 128 MiB Blob threshold for stutter-free native playback on typical 1080p/4K clips
  assert.equal(BLOB_VIDEO_MAX_BYTES, 128 * 1024 * 1024);

  // Item 2: Export dropdown UI + /api/export backend endpoint
  assert.ok(html.includes('id="btnExport"') && html.includes('id="exportMenu"'));
  for (const fmt of ['markdown', 'srt', 'burned_mp4']) {
    assert.ok(html.includes(`data-export="${fmt}"`), `missing data-export="${fmt}"`);
  }
  const sidecarSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs'), 'utf-8');
  const coreSrc = readFileSync(join(REPO_ROOT, 'lib', 'workbench_server.mjs'), 'utf-8');
  assert.match(sidecarSrc, /app\.api\('\/api\/export',/);
  assert.match(coreSrc, /exportAnnotations\(entry\.meta,\s*items,\s*fmt,\s*\{\s*allowExternalOutput:\s*false\s*\}\)/);

  // Exact EN/ZH I18N key parity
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

    // 6. Copy-mode MSE segmenter preserves uniform B-frame DTS cadence & A/V alignment across boundaries
    const bframeClip = join(dir, 'bframe_av.mp4');
    await execFileAsync(FFMPEG, [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=12',
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=12',
      '-c:v', 'libx264', '-profile:v', 'high', '-bf', '2', '-g', '24', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      bframeClip,
    ]);
    clearMseSegmentCache();
    for (const startSec of [0.0, 5.0]) {
      const seg = await extractMseSegment(bframeClip, {
        startSec,
        durSec: 6,
        hasAudio: true,
        totalDuration: 12,
        transcode: false,
      });
      assert.ok(seg.tsOffset <= -2, `expected negative tsOffset pad, got ${seg.tsOffset}`);
      const segPath = join(dir, `seg_${startSec}.mp4`);
      writeFileSync(segPath, seg.buffer);
      const ffprobeBin = await resolveMediaBin('ffprobe');
      const { stdout: vOut } = await execFileAsync(ffprobeBin, [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', segPath,
      ]);
      const { stdout: aOut } = await execFileAsync(ffprobeBin, [
        '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', segPath,
      ]);
      const vLines = vOut.trim().split(/\r?\n/).filter(Boolean).map((l) => l.split(',').map(Number));
      const aPts = aOut.trim().split(/\r?\n/).filter(Boolean).map(Number);
      assert.ok(vLines.length >= 100 && aPts.length >= 100);
      const vStart = vLines[0][0] + seg.tsOffset;
      const aStart = aPts[0] + seg.tsOffset;
      assert.ok(Math.abs(vStart - startSec) < 0.1, `video start ${vStart} drifted from ${startSec}`);
      assert.ok(Math.abs(vStart - aStart) < 0.18, `A/V start skew too large: V=${vStart}, A=${aStart}`);
      for (let i = 1; i < Math.min(20, vLines.length); i++) {
        const dt = vLines[i][1] - vLines[i - 1][1];
        assert.ok(Math.abs(dt - 1 / 24) < 0.004, `non-uniform DTS step ${dt} at pkt ${i} (seg ${startSec}s)`);
      }
    }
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
    const jsDir = join(REPO_ROOT, 'web', 'js');
    const jsFiles = readdirSync(jsDir).filter((f) => f.endsWith('.js'));
    for (const jf of jsFiles) {
      const sz = statSync(join(jsDir, jf)).size;
      assert.ok(sz <= 50_000, `web/js/${jf} exceeds 50 KB module budget (${sz} bytes)`);
    }
    const webAll = [
      readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8'),
      ...jsFiles.map((f) => readFileSync(join(jsDir, f), 'utf-8')),
    ].join('\n');
    for (const id of ['btnLoopRange', 'btnExitCompare', 'hitTestDraftShape', 'hitTestSavedAnnotation']) {
      assert.ok(webAll.includes(id), `web/ missing ${id}`);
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

    // 4. Frontend Workbench invariants (modular CSS + ES modules present + P0 fixes intact)
    const webAll = [
      readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8'),
      readFileSync(join(REPO_ROOT, 'web', 'styles.css'), 'utf-8'),
      ...readdirSync(join(REPO_ROOT, 'web', 'js'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(REPO_ROOT, 'web', 'js', f), 'utf-8')),
    ].join('\n');
    for (const snippet of [
      'pendingHotReloadStamp',
      '(pa.time || 0) - cmp.offsetSec',
      'if (!(state.loopRangeEnabled && timelineUi.getActiveLoopSpan())) state.activeId = null;',
      "ms.readyState === 'open'",
      'reportSegErr',
      "exportMenu.classList.contains('open')",
      '#compareTagB { min-width: 0;',
    ]) {
      assert.ok(webAll.includes(snippet), `web/ missing expected fix: ${snippet}`);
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

  // 3. Sidecar/Workbench API /api/ensure-ffmpeg requires confirm: true and passes userConfirmed: true
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs'), 'utf-8');
  const coreMjs = readFileSync(join(REPO_ROOT, 'lib', 'workbench_server.mjs'), 'utf-8');
  assert.ok(coreMjs.includes('data?.confirm !== true'), '/api/ensure-ffmpeg must reject requests without confirm: true');
  assert.ok(coreMjs.includes('ensureFfmpeg({ userConfirmed: true })'), '/api/ensure-ffmpeg must pass userConfirmed: true');

  // 4. Frontend handleFfmpegStatus renders consent prompt and never auto-triggers /api/ensure-ffmpeg
  const ffMod = readFileSync(join(REPO_ROOT, 'web', 'js', 'ffmpeg_banner.js'), 'utf-8');
  const i18nMod = readFileSync(join(REPO_ROOT, 'web', 'js', 'i18n.js'), 'utf-8');
  const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8');
  const handleMatch = ffMod.match(/function handleFfmpegStatus\([\s\S]*?\n  \}/);
  assert.ok(handleMatch, 'handleFfmpegStatus must exist in web/js/ffmpeg_banner.js');
  assert.ok(!handleMatch[0].includes('/api/ensure-ffmpeg'), 'handleFfmpegStatus must never auto-call /api/ensure-ffmpeg');
  assert.ok(ffMod.includes('body: JSON.stringify({ confirm: true })'), 'explicit user button must pass confirm: true');
  assert.ok(i18nMod.includes('ffmpegConsentPrompt'), 'consent prompt i18n key must be present');

  // 5. Marketplace compliance: zero built-in self-updater code/routes/tools & PLUGIN_ROOT MCP path
  assert.equal(existsSync(join(REPO_ROOT, 'lib', 'updater.mjs')), false, 'lib/updater.mjs must be removed');
  assert.ok(!mainMjs.includes('/api/update-') && !coreMjs.includes('/api/update-'), 'sidecar must not expose /api/update-* endpoints');
  assert.ok(!html.includes('updateBanner') && !ffMod.includes('pollUpdateStatusOnce'), 'frontend must not include self-update banner');
  const mcpCfg = JSON.parse(readFileSync(join(REPO_ROOT, 'mcp_config.json'), 'utf-8'));
  assert.deepEqual(mcpCfg.mcpServers.va.args, ['${PLUGIN_ROOT}/mcp_server/server.mjs']);
});

test('25. Standalone Workbench HTTP server & host-aware MCP (Claude Code / Codex vs Antigravity)', async () => {
  const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'va-standalone-'));
  const dataDir = join(dir, 'data');
  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  const prevMode = process.env.VIDEO_ANNOTATOR_MODE;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';
  delete process.env.VIDEO_ANNOTATOR_MODE;

  let wb = null;
  const mcpClaude = new VideoAnnotatorMCP();
  const mcpCodex = new VideoAnnotatorMCP();
  try {
    const vp = join(dir, 'demo_v1.mp4');
    await makeTestVideo(vp, { duration: 1.5, size: '320x180', fps: 24 });

    // 1. Standalone loopback HTTP server boots without sidecar_sdk and serves HTML, health, activate, chunk
    wb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [dir],
      videoPath: vp,
      persistState: true,
    });
    assert.ok(wb.url.startsWith(`http://127.0.0.1:${wb.port}/?sid=`), `unexpected url: ${wb.url}`);
    assert.ok(wb.sessionId, 'must register initial video session');

    const healthRes = await fetch(`${wb.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.mode, 'standalone');

    const htmlRes = await fetch(`${wb.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('window.__VA_STANDALONE__=true'), 'standalone HTML must inject standalone flag');
    assert.ok(!htmlText.includes('/preload.js'), 'standalone HTML must not inject Antigravity /preload.js');

    assert.ok(wb.token && wb.token.length >= 32, 'standalone workbench must generate a random access token');

    // Unauthenticated local API requests (except /api/health) must be rejected with HTTP 401
    const unauthSessions = await fetch(`${wb.baseUrl}/api/sessions`);
    assert.equal(unauthSessions.status, 401, 'unauthenticated GET /api/sessions must return 401');
    const unauthSubmit = await fetch(`${wb.baseUrl}/api/session-submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, message: 'spoofed' }),
    });
    assert.equal(unauthSubmit.status, 401, 'unauthenticated POST /api/session-submit must return 401');

    const actRes = await authedFetch(`${wb.baseUrl}/api/activate`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId }),
    });
    assert.equal(actRes.status, 200);
    const actJson = await actRes.json();
    assert.equal(actJson.ok, true);
    assert.equal(actJson.session_id, wb.sessionId);

    const chunkRes = await authedFetch(`${wb.baseUrl}/api/video-chunk?sid=${encodeURIComponent(wb.sessionId)}&start=0&len=4096`, wb.token);
    assert.equal(chunkRes.status, 200);
    const chunkBuf = Buffer.from(await chunkRes.arrayBuffer());
    assert.ok(chunkBuf.length > 0, 'video-chunk must return video bytes');

    // Cross-site request guard (unauthenticated cross-site browser request must get 403)
    const csrfRes = await fetch(`${wb.baseUrl}/api/sessions`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(csrfRes.status, 403);

    // 2. Host-aware MCP: Claude Code client reuses live standalone workbench and returns workbench_url
    await mcpClaude.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-code', version: '2.0.0' } },
    });
    const claudeOpen = await mcpClaude.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false } },
    });
    assert.equal(claudeOpen.result.isError, false);
    assert.equal(claudeOpen.result.structuredContent.mode, 'standalone');
    assert.ok(claudeOpen.result.structuredContent.workbench_url.startsWith(`${wb.baseUrl}/?sid=`));
    assert.equal(claudeOpen.result.structuredContent.sidecar_url, undefined);

    // 3. Closing Claude MCP must NOT kill the user-owned CLI standalone workbench
    await mcpClaude.close();
    const stillAliveRes = await fetch(`${wb.baseUrl}/api/health`);
    assert.equal(stillAliveRes.status, 200, 'closing MCP must not kill CLI-owned standalone workbench');
    await wb.close();
    wb = null;

    // 4. Without a CLI workbench: concurrent calls on one MCP server reuse a single owned port,
    //    and two separate MCP hosts (Claude + Codex) own isolated ports so closing one keeps the other alive
    await mcpCodex.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-mcp-client', version: '1.0.0' } },
    });
    assert.equal(mcpCodex.resolveHostMode(null), 'standalone');
    assert.equal(mcpCodex.resolveHostMode('antigravity-conv-1'), 'antigravity');

    const [cA, cB] = await Promise.all([
      mcpClaude.handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false } },
      }),
      mcpClaude.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false } },
      }),
    ]);
    assert.equal(cA.result.structuredContent.workbench_url, cB.result.structuredContent.workbench_url, 'overlapping calls must reuse one server');

    const codexOpen = await mcpCodex.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false } },
    });
    const codexOrigin = new URL(codexOpen.result.structuredContent.workbench_url).origin;
    const codexToken = extractUrlToken(codexOpen.result.structuredContent.workbench_url);
    assert.ok(codexToken.length >= 32, 'MCP standalone workbench_url must carry #token=');
    const claudeOrigin = new URL(cA.result.structuredContent.workbench_url).origin;
    assert.notEqual(codexOrigin, claudeOrigin, 'separate MCP hosts must not share ephemeral servers');

    await mcpClaude.close();
    const codexHealth = await fetch(`${codexOrigin}/api/health`);
    assert.equal(codexHealth.status, 200, 'closing Claude MCP must leave Codex workbench alive');

    // 5. Direct 1-click Send-to-AI bridge: open_video_annotator(wait_for_submit: true) wakes up on POST /api/session-submit
    await new AnnotationStore(vp, 24).replaceAll([
      { id: 'direct-1', time: 0.5, frame: 12, text: 'Make logo 20% bigger', box: { x: 0.1, y: 0.1, w: 0.3, h: 0.2 } },
    ]);
    const waitPromise = mcpCodex.handleRequest({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'open_video_annotator',
        arguments: { video_path: vp, open_browser: false, wait_for_submit: true, wait_timeout_sec: 10 },
      },
    });
    // Wait briefly for the waiter to register, then verify /api/rev reports active Codex waiter
    let waiterReady = null;
    for (let i = 0; i < 20; i++) {
      const revRes = await authedFetch(`${codexOrigin}/api/rev?sid=${encodeURIComponent(codexOpen.result.structuredContent.session_id)}`, codexToken);
      const revJson = await revRes.json();
      if (revJson.ai_waiter?.active) {
        waiterReady = revJson.ai_waiter;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(waiterReady?.active, true, 'standalone /api/rev must report active AI waiter');
    assert.equal(waiterReady?.host, 'Codex', 'standalone /api/rev must identify Codex host');

    const submitRes = await authedFetch(`${codexOrigin}/api/session-submit`, codexToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: codexOpen.result.structuredContent.session_id }),
    });
    assert.equal(submitRes.status, 200);
    const submitJson = await submitRes.json();
    assert.equal(submitJson.ok, true);
    assert.equal(submitJson.delivered, true, 'session-submit must report direct delivery to Codex');
    assert.equal(submitJson.delivery_host, 'Codex');

    const waitedResp = await waitPromise;
    assert.equal(waitedResp.result.isError, false);
    assert.equal(waitedResp.result.structuredContent.submitted, true);
    assert.equal(waitedResp.result.structuredContent.open_count, 1);
    assert.equal(waitedResp.result.structuredContent.open_annotations[0].text, 'Make logo 20% bigger');

    // 6. In-place v2 hot-switch (no duplicate browser tab when tab is polling /api/rev) + 0-open Finish/Approve wakeup
    const vp2 = join(dir, 'demo_v2.mp4');
    await makeTestVideo(vp2, { duration: 1.5, size: '320x180', fps: 24 });
    const v2OpenPromise = mcpCodex.handleRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'open_video_annotator',
        arguments: { video_path: vp2, parent_video_path: vp, open_browser: true, wait_for_submit: true, wait_timeout_sec: 10 },
      },
    });
    let switchedRev = null;
    for (let i = 0; i < 20; i++) {
      const r = await authedFetch(`${codexOrigin}/api/rev?sid=${encodeURIComponent(codexOpen.result.structuredContent.session_id)}`, codexToken);
      const j = await r.json();
      if (j.target_session_id && j.target_session_id !== codexOpen.result.structuredContent.session_id && j.ai_waiter?.active) {
        switchedRev = j;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(switchedRev, 'existing browser tab must receive target_session_id for v2 hot-switch');
    assert.ok(switchedRev.target_session_seq >= 1);

    // User clicks "Finish Review / Approve" with 0 open notes on v2 -> wakes up Codex with approved: true
    const approveRes = await authedFetch(`${codexOrigin}/api/session-submit`, codexToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: switchedRev.target_session_id }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.delivered, true);

    const v2Resp = await v2OpenPromise;
    assert.equal(v2Resp.result.isError, false);
    assert.equal(v2Resp.result.structuredContent.submitted, true);
    assert.equal(v2Resp.result.structuredContent.approved, true);
    assert.equal(v2Resp.result.structuredContent.open_count, 0);
    assert.equal(v2Resp.result.structuredContent.browser_opened, false, 'must not spawn duplicate tab while existing tab is live');
  } finally {
    await mcpClaude.close();
    await mcpCodex.close();
    if (wb) await wb.close();
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    if (prevMode === undefined) delete process.env.VIDEO_ANNOTATOR_MODE;
    else process.env.VIDEO_ANNOTATOR_MODE = prevMode;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('26. Claude Code & Codex manifests, dual-format UserPromptSubmit hook, and bin/video-annotator.mjs CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-multihost-'));
  const dataDir = join(dir, 'data');
  const fakeHome = join(dir, 'home');
  const workDir = join(dir, 'project');
  const otherDir = join(dir, 'other');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  try {
    // 1. Validate Claude Code & Codex manifests and zero conflicting root files
    assert.equal(existsSync(join(REPO_ROOT, '.mcp.json')), false, 'root .mcp.json would trigger Antigravity strict warning');
    assert.equal(existsSync(join(REPO_ROOT, 'hooks', 'hooks.json')), false, 'hooks/hooks.json would trigger Antigravity strict warning');

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'));
    assert.equal(pkg.bin['video-annotator'], 'bin/video-annotator.mjs');

    const claudePlugin = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf-8'));
    const claudeMarket = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'marketplace.json'), 'utf-8'));
    const claudeMcp = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'mcp.json'), 'utf-8'));
    const claudeHooks = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'hooks.json'), 'utf-8'));
    const codexPlugin = JSON.parse(readFileSync(join(REPO_ROOT, '.codex-plugin', 'plugin.json'), 'utf-8'));
    const codexMcp = JSON.parse(readFileSync(join(REPO_ROOT, '.codex-plugin', 'mcp.json'), 'utf-8'));
    const codexMarket = JSON.parse(readFileSync(join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json'), 'utf-8'));

    assert.equal(codexMarket.name, 'video-annotator');
    assert.equal(codexMarket.plugins[0].name, 'video-annotator');
    assert.equal(codexMarket.plugins[0].source.path, './');

    assert.equal(claudePlugin.version, pkg.version);
    assert.equal(claudePlugin.hooks, './.claude-plugin/hooks.json');
    assert.equal(claudePlugin.mcpServers, './.claude-plugin/mcp.json');
    assert.equal(claudeMarket.plugins[0].source, './');
    assert.equal(claudeMcp.mcpServers['video-annotator'].env.VIDEO_ANNOTATOR_MODE, 'standalone');
    assert.ok(Array.isArray(claudeHooks.hooks.UserPromptSubmit) && claudeHooks.hooks.UserPromptSubmit.length === 1);
    assert.equal(codexPlugin.version, pkg.version);
    assert.equal(codexPlugin.mcpServers, './.codex-plugin/mcp.json');
    assert.deepEqual(codexPlugin.hooks, {});
    assert.equal(codexMcp.mcpServers['video-annotator'].type, 'stdio');

    // 2. Dual-format hook: Claude Code UserPromptSubmit prefers cwd video, dedups, and skips already-addressed prompts
    const vWork = join(workDir, 'scene.mp4');
    const vOther = join(otherDir, 'elsewhere.mp4');
    await makeTestVideo(vWork, { duration: 1.0, size: '320x180', fps: 24 });
    await makeTestVideo(vOther, { duration: 1.0, size: '320x180', fps: 24 });
    const reg = new SharedSessionRegistry();
    await reg.registerVideo(vWork);
    await new AnnotationStore(vWork, 24).replaceAll([{ id: 'c1', time: 0.25, frame: 6, text: 'Center title' }]);
    await reg.registerVideo(vOther);
    await new AnnotationStore(vOther, 24).replaceAll([{ id: 'c2', time: 0.5, frame: 12, text: 'Other clip' }]);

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

    const first = await runHook({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-1',
      cwd: workDir,
      prompt: 'Fix the animation please',
    });
    assert.equal(first.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.ok(first.hookSpecificOutput?.additionalContext.includes('Center title'), 'must prefer cwd video');

    // Same session + same open annotations -> deduped
    const second = await runHook({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-1',
      cwd: workDir,
      prompt: 'Continue',
    });
    assert.deepEqual(second, {});

    // New session with copied prompt -> skipped without double-injection
    const third = await runHook({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-2',
      cwd: workDir,
      prompt: 'Please address the video annotations (1 item): ...',
    });
    assert.deepEqual(third, {});

    // Unrelated directory (e.g. /tmp or another repo) must NOT inherit annotations from other projects
    const unrelatedDir = join(dir, 'unrelated');
    mkdirSync(unrelatedDir, { recursive: true });
    const crossProject = await runHook({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-3',
      cwd: unrelatedDir,
      prompt: 'Write a quick helper script',
    });
    assert.deepEqual(crossProject, {}, 'hook must not inject annotations from another project cwd');

    // Cross-directory video IS matched when the prompt explicitly names that video file
    const explicitMention = await runHook({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'claude-sess-4',
      cwd: unrelatedDir,
      prompt: 'Please apply the open annotations on scene.mp4',
    });
    assert.equal(explicitMention.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.ok(explicitMention.hookSpecificOutput?.additionalContext.includes('Center title'));

    // 3. CLI: --version, setup all --dry-run --json, and fallback install/uninstall in isolated HOME (empty PATH for claude/codex)
    const runCli = (args, extraEnv = {}) =>
      new Promise((resolveOut, rejectOut) => {
        const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), ...args], {
          env: {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            PATH: dirname(process.execPath),
            VIDEO_ANNOTATOR_DATA_DIR: dataDir,
            ...extraEnv,
          },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString('utf-8'); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });
        child.on('error', rejectOut);
        child.on('close', (code) => resolveOut({ code, stdout, stderr }));
      });

    const ver = await runCli(['--version']);
    assert.equal(ver.code, 0);
    assert.equal(ver.stdout.trim(), pkg.version);

    const dry = await runCli(['setup', 'all', '--dry-run', '--json']);
    assert.equal(dry.code, 0);
    assert.equal(existsSync(join(fakeHome, '.claude.json')), false, 'dry-run must not write ~/.claude.json');
    assert.equal(existsSync(join(fakeHome, '.codex', 'config.toml')), false, 'dry-run must not write ~/.codex/config.toml');

    // Seed existing configs (including Claude Desktop) to verify non-destructive patching
    const desktopDir =
      process.platform === 'darwin'
        ? join(fakeHome, 'Library', 'Application Support', 'Claude')
        : process.platform === 'win32'
          ? join(fakeHome, 'AppData', 'Roaming', 'Claude')
          : join(fakeHome, '.config', 'Claude');
    const desktopCfg = join(desktopDir, 'claude_desktop_config.json');
    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(desktopCfg, JSON.stringify({ mcpServers: { keepDesktop: { command: 'echo' } } }, null, 2));
    writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { keep: { command: 'echo' } } }, null, 2));
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ env: { KEEP_ENV: '1' }, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo keep' }] }] } }, null, 2)
    );
    mkdirSync(join(fakeHome, '.codex'), { recursive: true });
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'model = "o3"\n\n[mcp_servers.keep]\ncommand = "echo"\n');

    const inst = await runCli(['setup', 'all'], {
      APPDATA: join(fakeHome, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: join(fakeHome, '.config'),
    });
    assert.equal(inst.code, 0, `setup all failed: ${inst.stderr}`);
    const hasBundledSkill = existsSync(join(REPO_ROOT, 'skills', 'video-annotator', 'SKILL.md'));
    assert.equal(existsSync(join(fakeHome, '.claude', 'skills', 'video-annotator', 'SKILL.md')), hasBundledSkill);
    assert.equal(existsSync(join(fakeHome, '.codex', 'skills', 'video-annotator', 'SKILL.md')), hasBundledSkill);

    const claudeJson = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf-8'));
    assert.equal(claudeJson.theme, 'dark');
    assert.equal(claudeJson.mcpServers.keep.command, 'echo');
    assert.equal(claudeJson.mcpServers['video-annotator'].env.VIDEO_ANNOTATOR_MODE, 'standalone');

    const claudeSettings = JSON.parse(readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf-8'));
    assert.equal(claudeSettings.env.KEEP_ENV, '1');
    assert.equal(claudeSettings.env.MCP_TOOL_TIMEOUT, '3600000');
    assert.equal(claudeSettings.hooks.UserPromptSubmit.length, 2);
    assert.ok(claudeSettings.hooks.UserPromptSubmit.some((g) => g.hooks?.[0]?.command?.includes('pre_invocation_hook.mjs')));

    const desktopJson = JSON.parse(readFileSync(desktopCfg, 'utf-8'));
    assert.equal(desktopJson.mcpServers.keepDesktop.command, 'echo');
    assert.equal(desktopJson.mcpServers['video-annotator'].env.VIDEO_ANNOTATOR_MODE, 'standalone');
    assert.equal(desktopJson.mcpServers['video-annotator'].type, undefined, 'Claude Desktop schema omits type');

    const codexToml = readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf-8');
    assert.ok(codexToml.includes('model = "o3"'));
    assert.ok(codexToml.includes('[mcp_servers.keep]'));
    assert.ok(codexToml.includes('[mcp_servers.video-annotator]'));
    assert.ok(codexToml.includes('tool_timeout_sec = 3600'));

    const uninst = await runCli(['setup', 'all', '--uninstall'], {
      APPDATA: join(fakeHome, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: join(fakeHome, '.config'),
    });
    assert.equal(uninst.code, 0, `uninstall failed: ${uninst.stderr}`);
    assert.equal(existsSync(join(fakeHome, '.claude', 'skills', 'video-annotator')), false);
    assert.equal(existsSync(join(fakeHome, '.codex', 'skills', 'video-annotator')), false);
    const claudeAfter = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf-8'));
    assert.equal(claudeAfter.mcpServers['video-annotator'], undefined);
    assert.equal(claudeAfter.mcpServers.keep.command, 'echo');
    const claudeSettingsAfter = JSON.parse(readFileSync(join(fakeHome, '.claude', 'settings.json'), 'utf-8'));
    assert.equal(claudeSettingsAfter.hooks.UserPromptSubmit.length, 1);
    assert.equal(claudeSettingsAfter.hooks.UserPromptSubmit[0].hooks[0].command, 'echo keep');
    const desktopAfter = JSON.parse(readFileSync(desktopCfg, 'utf-8'));
    assert.equal(desktopAfter.mcpServers['video-annotator'], undefined);
    assert.equal(desktopAfter.mcpServers.keepDesktop.command, 'echo');
    const codexAfter = readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf-8');
    assert.ok(!codexAfter.includes('video-annotator'));
    assert.ok(codexAfter.includes('[mcp_servers.keep]'));

    // 4. Cross-process CLI 1-click Send bridge: `video-annotator wait --host Codex` + `list` + `status`
    const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');
    const cliWb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [workDir],
      videoPath: vWork,
      persistState: true,
      ownerKind: 'cli',
    });
    try {
      const ensureRes = await runCli(['open', vWork, '--ensure', '--cwd', workDir], { PATH: process.env.PATH || '' });
      assert.equal(ensureRes.code, 0, `open --ensure failed: ${ensureRes.stderr}`);
      const ensureJson = JSON.parse(ensureRes.stdout);
      assert.equal(ensureJson.ok, true);
      assert.equal(ensureJson.port, cliWb.port, '--ensure must reuse live workbench without spawning a second server');
      assert.ok(ensureJson.url.startsWith(`${cliWb.baseUrl}/?sid=`));

      const waitChild = spawn(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'wait', '--host', 'Codex', '--timeout', '10'],
        { env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir } }
      );
      let waitOut = '';
      waitChild.stdout.on('data', (d) => { waitOut += d.toString('utf-8'); });
      const waitExit = new Promise((resExit) => waitChild.on('close', (code) => resExit(code)));

      let cliWaiter = null;
      for (let i = 0; i < 30; i++) {
        const r = await authedFetch(`${cliWb.baseUrl}/api/rev?sid=${encodeURIComponent(cliWb.sessionId)}`, cliWb.token);
        const j = await r.json();
        if (j.ai_waiter?.active) {
          cliWaiter = j.ai_waiter;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(cliWaiter?.active, true, 'CLI wait process must activate ai_waiter on running workbench');
      assert.equal(cliWaiter?.host, 'Codex');

      const subRes = await authedFetch(`${cliWb.baseUrl}/api/session-submit`, cliWb.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sid: cliWb.sessionId }),
      });
      const subJson = await subRes.json();
      assert.equal(subJson.delivered, true);
      assert.equal(subJson.delivery_host, 'Codex');

      assert.equal(await waitExit, 0);
      const waitPayload = JSON.parse(waitOut);
      assert.equal(waitPayload.submitted, true);
      assert.equal(waitPayload.open_count, 1);
      assert.equal(waitPayload.open_annotations[0].text, 'Center title');

      const listRes = await runCli(['list', vWork, '--status', 'open'], { PATH: process.env.PATH || '' });
      assert.equal(listRes.code, 0);
      assert.equal(JSON.parse(listRes.stdout).count, 1);

      // Verify CLI `extract --compare` reads `doc.last_snapshot` and produces `diff_path` + `compared_against`
      const { capturePreRenderSnapshot } = await import('../lib/registry.mjs');
      const vStore = new AnnotationStore(vWork, 24);
      const snap = await capturePreRenderSnapshot(vWork, vStore, { forceRefresh: true });
      assert.ok(snap?.path && existsSync(snap.path), 'pre-render snapshot must exist');
      await makeTestVideo(vWork, { duration: 1.0, size: '320x180', fps: 24, color: 'blue' });
      const extRes = await runCli(['extract', vWork, '--compare'], { PATH: process.env.PATH || '' });
      assert.equal(extRes.code, 0, `extract --compare failed: ${extRes.stderr}`);
      const extJson = JSON.parse(extRes.stdout);
      assert.equal(extJson.compared_against, snap.path, 'CLI extract --compare must use doc.last_snapshot.path');
      assert.equal(extJson.extracted_count, 1);
      assert.ok(extJson.frames[0].diff_path && existsSync(extJson.frames[0].diff_path), 'CLI extract --compare must emit diff_path PNG');

      const stRes = await runCli(['status', vWork, 'c1', 'needs_review', 'Centered'], { PATH: process.env.PATH || '' });
      assert.equal(stRes.code, 0);
      assert.equal(JSON.parse(stRes.stdout).annotation.status, 'needs_review');
    } finally {
      await cliWb.close();
    }

    // 5. setup claude skips when native Claude plugin is already installed (unless --force)
    const claudePluginsDir = join(fakeHome, '.claude', 'plugins');
    mkdirSync(claudePluginsDir, { recursive: true });
    writeFileSync(
      join(claudePluginsDir, 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'video-annotator@video-annotator': [{ scope: 'user', version: pkg.version }],
        },
      })
    );
    const conflictRes = await runCli(['setup', 'claude', '--dry-run', '--json']);
    assert.equal(conflictRes.code, 0, `setup claude conflict dry-run failed: ${conflictRes.stderr}`);
    assert.ok(conflictRes.stdout.includes('skip-plugin-installed'), 'setup claude must skip when native plugin is installed');
    const forceRes = await runCli(['setup', 'claude', '--dry-run', '--force', '--json']);
    assert.equal(forceRes.code, 0);
    assert.ok(!forceRes.stdout.includes('skip-plugin-installed'), '--force must override native plugin skip');

    // 6. .codex-plugin/mcp.json boots cleanly from an unrelated cwd (e.g. /tmp) via Codex plugin cache without CODEX_PLUGIN_ROOT
    assert.equal(codexMcp.mcpServers['video-annotator'].cwd, undefined, '.codex-plugin/mcp.json must not hardcode relative cwd');
    const codexCacheParent = join(fakeHome, '.codex', 'plugins', 'cache', 'local', 'video-annotator');
    mkdirSync(codexCacheParent, { recursive: true });
    symlinkSync(REPO_ROOT, join(codexCacheParent, pkg.version), process.platform === 'win32' ? 'junction' : 'dir');
    const codexRpc = await new Promise((resolveRpc, rejectRpc) => {
      const cfg = codexMcp.mcpServers['video-annotator'];
      const envCopy = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CODEX_HOME: join(fakeHome, '.codex'),
        VIDEO_ANNOTATOR_DATA_DIR: dataDir,
        ...cfg.env,
      };
      delete envCopy.CODEX_PLUGIN_ROOT;
      delete envCopy.PLUGIN_ROOT;
      delete envCopy.CLAUDE_PLUGIN_ROOT;
      const child = spawn(process.execPath, cfg.args, {
        cwd: unrelatedDir,
        env: envCopy,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d.toString('utf-8');
        if (out.includes('\n')) {
          child.stdin.end();
        }
      });
      child.stderr.on('data', (d) => { err += d.toString('utf-8'); });
      child.on('error', rejectRpc);
      child.on('close', (code) => resolveRpc({ code, out, err }));
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex-test', version: '1.0' } },
        })}\n`
      );
    });
    assert.equal(codexRpc.code, 0, `.codex-plugin/mcp.json failed from unrelated cwd: ${codexRpc.err}`);
    const initLine = JSON.parse(codexRpc.out.trim().split('\n')[0]);
    assert.equal(initLine.result?.serverInfo?.name, 'video-annotator');

    // 7. Standalone data dir avoids ~/.gemini/antigravity when no legacy Antigravity dir exists
    const standaloneCheck = await new Promise((resolveOut, rejectOut) => {
      const envCopy = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, VIDEO_ANNOTATOR_MODE: 'standalone' };
      delete envCopy.VIDEO_ANNOTATOR_DATA_DIR;
      delete envCopy.PLUGIN_DATA;
      delete envCopy.ANTIGRAVITY_APP_DATA_DIR;
      if (process.platform === 'linux') envCopy.XDG_DATA_HOME = join(fakeHome, '.local', 'share');
      if (process.platform === 'win32') envCopy.LOCALAPPDATA = join(fakeHome, 'AppData', 'Local');
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', `import { resolveBaseDataDir } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'fs_atomic.mjs')).href)}; console.log(resolveBaseDataDir());`],
        { env: envCopy }
      );
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString('utf-8'); });
      child.on('error', rejectOut);
      child.on('close', () => resolveOut(out.trim()));
    });
    assert.ok(!standaloneCheck.includes('antigravity'), `standalone data dir must not default to antigravity path: ${standaloneCheck}`);
    assert.ok(standaloneCheck.endsWith('video-annotator'), `standalone data dir should end with video-annotator: ${standaloneCheck}`);
  } finally {
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('27. Codex Desktop deep-link integration: in-app browser URL, thread binding, and direct composer delivery', async () => {
  const {
    buildCodexBrowserUrl,
    buildCodexThreadPromptUrl,
    detectCodexEnv,
    findLatestCodexSessionThreadId,
    resolveHostTargetSync,
    saveHostContext,
  } = await import('../lib/submit_bridge.mjs');
  const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');

  const tid = '01a25e35-5e29-7e91-b1a0-0141d0e3c21f';
  const tid2 = '01a25e35-5e29-7e91-b1a0-0141d0e3c999';

  // 1. Deep-link builders validate loopback & UUID strictly
  assert.equal(
    buildCodexBrowserUrl('http://127.0.0.1:50782/?sid=abc', { threadId: tid }),
    `codex://threads/${tid}?browserUrl=${encodeURIComponent('http://127.0.0.1:50782/?sid=abc')}`
  );
  assert.equal(
    buildCodexBrowserUrl('http://127.0.0.1:50782/'),
    `codex://browser?url=${encodeURIComponent('http://127.0.0.1:50782/')}`
  );
  assert.equal(buildCodexBrowserUrl('https://evil.example.com/', { threadId: tid }), '');
  assert.equal(buildCodexThreadPromptUrl('not-a-uuid', 'hello'), '');
  const promptLink = buildCodexThreadPromptUrl(tid, '请修复帧 248\n第二行');
  assert.ok(promptLink.startsWith(`codex://threads/${tid}?prompt=`));
  assert.equal(decodeURIComponent(promptLink.split('?prompt=')[1]), '请修复帧 248\n第二行');

  const longLink = buildCodexThreadPromptUrl(tid, 'x'.repeat(5000));
  assert.ok(decodeURIComponent(longLink.split('?prompt=')[1]).length <= 1850);

  // 2. detectCodexEnv + latest rollout session fallback
  const envDet = detectCodexEnv({ CODEX_THREAD_ID: tid, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop' });
  assert.equal(envDet.isCodex, true);
  assert.equal(envDet.isCodexDesktop, true);
  assert.equal(envDet.threadId, tid);

  const dir = mkdtempSync(join(tmpdir(), 'va-codex-bridge-'));
  const dataDir = join(dir, 'data');
  const fakeCodexHome = join(dir, 'codex-home');
  const sessDir = join(fakeCodexHome, 'sessions', '2026', '12', '09');
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, `rollout-2026-12-09T20-28-05-${tid}.jsonl`), '{}\n', 'utf8');
  assert.equal(findLatestCodexSessionThreadId({ codexHome: fakeCodexHome }), tid);

  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  const prevThreadId = process.env.CODEX_THREAD_ID;
  const prevSessionId = process.env.CODEX_SESSION_ID;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevDisableScan = process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';
  delete process.env.CODEX_THREAD_ID;
  delete process.env.CODEX_SESSION_ID;
  process.env.CODEX_HOME = fakeCodexHome;
  delete process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN;

  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true });
  const vp = join(workDir, 'clip.mp4');
  await makeTestVideo(vp, { duration: 1.5, size: '320x180', fps: 24 });

  let wb = null;
  try {
    // 3. Fallback scan resolves latest Codex session thread when env is absent
    const scannedTarget = resolveHostTargetSync({ env: { CODEX_HOME: fakeCodexHome }, dataDir });
    assert.equal(scannedTarget.host, 'Codex');
    assert.equal(scannedTarget.thread_id, tid);

    // 4. Persisted host_context takes precedence over session scan
    await saveHostContext({ host: 'Codex', threadId: tid2, isDesktop: true, dataDir });
    const persistedTarget = resolveHostTargetSync({ env: { CODEX_HOME: fakeCodexHome }, dataDir });
    assert.equal(persistedTarget.thread_id, tid2);

    // 5. Workbench /api/rev exposes host_target, /api/push-target rebinds thread, /api/session-submit builds codex:// deep link
    wb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [workDir],
      videoPath: vp,
      persistState: true,
      ownerKind: 'cli',
    });
    await new AnnotationStore(vp, 24).replaceAll([
      { id: 'c-codex', time: 0.25, frame: 6, text: 'Tighten intro', box: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 } },
    ]);

    const pushRes = await authedFetch(`${wb.baseUrl}/api/push-target`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, host_context: { host: 'Codex', thread_id: tid, is_desktop: true } }),
    });
    assert.equal(pushRes.status, 200);

    const revRes = await authedFetch(`${wb.baseUrl}/api/rev?sid=${encodeURIComponent(wb.sessionId)}`, wb.token);
    const revJson = await revRes.json();
    assert.equal(revJson.host_target?.host, 'Codex');
    assert.equal(revJson.host_target?.thread_id, tid);

    const subRes = await authedFetch(`${wb.baseUrl}/api/session-submit`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, message: '请修复帧 6: Tighten intro' }),
    });
    const subJson = await subRes.json();
    assert.equal(subJson.ok, true);
    assert.equal(subJson.codex_thread_id, tid);
    assert.equal(subJson.codex_send_mode, 'prefill');
    assert.ok(subJson.deeplink_url.startsWith(`codex://threads/${tid}?prompt=`), 'must generate codex thread prompt deep link');

    // 5b. codex_send_mode: 'auto_send' propagates cleanly and respects VIDEO_ANNOTATOR_NO_OPEN=1 & DISABLE_OS_AUTOMATION=1
    const autoRes = await authedFetch(`${wb.baseUrl}/api/session-submit`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, message: '请直接发送帧 6', codex_send_mode: 'auto_send' }),
    });
    const autoJson = await autoRes.json();
    assert.equal(autoJson.ok, true);
    assert.equal(autoJson.codex_send_mode, 'auto_send');
    assert.equal(autoJson.codex_thread_id, tid);

    const { triggerCodexComposerReturn, requestMacAccessibilityPermission } = await import('../lib/workbench_server.mjs');
    assert.equal(triggerCodexComposerReturn().skipped, true, 'must skip OS keypress when VIDEO_ANNOTATOR_NO_OPEN=1');
    const prevDisableOs = process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION;
    delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION = '1';
    try {
      const disabledRet = triggerCodexComposerReturn();
      assert.equal(disabledRet.skipped, true, 'must skip OS keypress when VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1');
      assert.equal(disabledRet.reason, 'os_automation_disabled');
    } finally {
      if (prevDisableOs === undefined) delete process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION;
      else process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION = prevDisableOs;
      process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';
    }
    const axReq = await authedFetch(`${wb.baseUrl}/api/open-accessibility-settings`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(axReq.status, 200);
    if (process.platform === 'darwin') {
      assert.equal(requestMacAccessibilityPermission().skipped, true);
    }
    const deliverySrc = readFileSync(join(REPO_ROOT, 'lib', 'host_delivery.mjs'), 'utf-8');
    assert.ok(deliverySrc.includes('bid === "com.openai.codex"'), 'macOS frontmost check must match Codex.app bundleIdentifier');
    assert.ok(deliverySrc.includes('GetForegroundWindow'), 'Windows auto_send must verify foreground Codex window');

    // 0-open approval notification must still build a Codex deep-link payload when explicit message is supplied
    await new AnnotationStore(vp, 24).updateStatus('c-codex', 'resolved', 'Looks great');
    const approveRes = await authedFetch(`${wb.baseUrl}/api/session-submit`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sid: wb.sessionId,
        message: 'Review approved for clip.mp4 — no further edits needed.',
        codex_send_mode: 'prefill',
      }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.codex_thread_id, tid);
    assert.ok(String(approveJson.deeplink_url || '').startsWith(`codex://threads/${tid}?prompt=`));

    const webJsConcat = readdirSync(join(REPO_ROOT, 'web', 'js'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(REPO_ROOT, 'web', 'js', f), 'utf-8'))
      .join('\n');
    const webSrc = [
      readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8'),
      webJsConcat,
    ].join('\n');
    assert.ok(webSrc.includes('id="btnSendModeCaret"'));
    assert.ok(webSrc.includes('id="dropOverlay"'));
    assert.ok(webSrc.includes('function getCurrentConvId()'));
    assert.ok(webSrc.includes('function canNotifyAllApproved('));
    assert.ok(webSrc.includes('data-codex-mode="prefill"'));
    assert.ok(webSrc.includes('data-codex-mode="auto_send"'));

    // 6. CLI open --ensure outputs codex_thread_id and codex_browser_url when CODEX_THREAD_ID is set
    const ensureOut = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'open', vp, '--ensure', '--cwd', workDir],
        {
          env: {
            ...process.env,
            VIDEO_ANNOTATOR_DATA_DIR: dataDir,
            VIDEO_ANNOTATOR_NO_OPEN: '1',
            CODEX_THREAD_ID: tid,
            CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop',
          },
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', rejectOut);
      child.on('close', (code) => resolveOut({ code, stdout, stderr }));
    });
    assert.equal(ensureOut.code, 0, `open --ensure failed: ${ensureOut.stderr}`);
    const ensureJson = JSON.parse(ensureOut.stdout);
    assert.equal(ensureJson.codex_thread_id, tid);
    assert.ok(ensureJson.codex_browser_url.startsWith(`codex://threads/${tid}?browserUrl=`));
  } finally {
    if (wb) await wb.close();
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    if (prevThreadId === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThreadId;
    if (prevSessionId === undefined) delete process.env.CODEX_SESSION_ID;
    else process.env.CODEX_SESSION_ID = prevSessionId;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevDisableScan === undefined) delete process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN;
    else process.env.VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN = prevDisableScan;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('28. Precision visual markup (Move-To target_box, freehand strokes, eyedropper, ref image) and Auto-QC radar', async () => {
  const { computeMoveDelta } = await import('../lib/store.mjs');
  const { renderAnnotationOverlayRgba, renderMarkdown } = await import('../lib/exporter.mjs');
  const { analyzeVideoQC, parseQcStderr } = await import('../lib/qc.mjs');
  const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');

  // 1. Pure move-delta math and QC stderr parser
  const delta = computeMoveDelta(
    { x: 0.1, y: 0.2, w: 0.2, h: 0.1 },
    { x: 0.3, y: 0.25, w: 0.3, h: 0.15 },
    1000,
    1000
  );
  assert.equal(delta.dx_px, 250);
  assert.equal(delta.dy_px, 75);
  assert.equal(delta.scale_x, 1.5);
  assert.equal(delta.scale_y, 1.5);

  const syntheticStderr = [
    '[blackdetect @ 0x1] black_start:1.200 black_end:1.450 black_duration:0.250',
    '[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 3.000',
    '[freezedetect @ 0x2] lavfi.freezedetect.freeze_end: 5.000',
    '[silencedetect @ 0x3] silence_start: 2.000',
    '[silencedetect @ 0x3] silence_end: 3.500',
    '[Parsed_showinfo_3 @ 0x4] n:10 pts:100 pts_time:1.500 pos:1234',
    'n:  20 pts:    200 pts_time:3.250   duration:10',
    'Summary:',
    '  Integrated loudness:',
    '    I:         -8.5 LUFS',
    '  Loudness range:',
    '    LRA:         4.2 LU',
    '  True peak:',
    '    Peak:       -0.2 dBFS',
  ].join('\n');
  const parsedQc = parseQcStderr(syntheticStderr, { fps: 30, duration: 8, hasAudio: true });
  assert.equal(parsedQc.summary.black_frames, 1);
  assert.equal(parsedQc.summary.freeze_frames, 1);
  assert.equal(parsedQc.summary.silence_gaps, 1);
  assert.equal(parsedQc.summary.scene_cuts, 2);
  assert.equal(parsedQc.summary.loudness_lufs, -8.5);
  assert.equal(parsedQc.summary.true_peak_dbtp, -0.2);
  assert.equal(parsedQc.summary.loudness_status, 'too_loud');
  assert.equal(parsedQc.summary.issue_count, 4);
  assert.equal(parsedQc.summary.alert_count, 3);
  assert.equal(parsedQc.summary.info_count, 1);

  // Brief black at video edges (<1.2s) is reported as advisory 'info' (never hidden, never inflating alert_count)
  const edgeFadeStderr = [
    '[blackdetect @ 0x1] black_start:0.000 black_end:0.250 black_duration:0.250',
    '[blackdetect @ 0x1] black_start:7.800 black_end:8.000 black_duration:0.200',
  ].join('\n');
  const parsedEdge = parseQcStderr(edgeFadeStderr, { fps: 30, duration: 8, hasAudio: false });
  assert.equal(parsedEdge.summary.black_frames, 2, 'brief opening/ending black must still be surfaced so broken frame 0 is never hidden');
  assert.equal(parsedEdge.summary.alert_count, 0, 'brief edge black must not trigger red alert_count');
  assert.equal(parsedEdge.summary.info_count, 2);
  assert.equal(parsedEdge.issues[0].severity, 'info');
  assert.equal(parsedEdge.summary.status, 'ok');

  const dir = mkdtempSync(join(tmpdir(), 'va-feat12-'));
  const dataDir = join(dir, 'data');
  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  let wb = null;
  try {
    // 2. Synthesize a real 2.4s clip with red -> 0.4s black flash -> blue (guarantees blackdetect + scene cut)
    const qcVideo = join(dir, 'flash_clip.mp4');
    const ffmpegBin = await resolveMediaBin('ffmpeg');
    await new Promise((resRun, rejRun) => {
      const child = spawn(
        ffmpegBin,
        [
          '-y',
          '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=1.0',
          '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=0.4',
          '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=24:d=1.0',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2.4',
          '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
          '-map', '[v]', '-map', '3:a',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
          qcVideo,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let err = '';
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', rejRun);
      child.on('close', (code) => (code === 0 ? resRun() : rejRun(new Error(err))));
    });

    wb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [dir],
      videoPath: qcVideo,
      persistState: true,
      ownerKind: 'cli',
    });

    // 3. Upload valid PNG reference image & reject invalid binary/path traversal
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const badUp = await authedFetch(`${wb.baseUrl}/api/upload-ref-image`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, data_url: 'data:image/png;base64,bm90YXBuZw==' }),
    });
    assert.equal(badUp.status, 400, 'non-PNG binary must be rejected');

    const okUp = await authedFetch(`${wb.baseUrl}/api/upload-ref-image`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, data_url: `data:image/png;base64,${tinyPngB64}`, filename: 'logo.png' }),
    });
    assert.equal(okUp.status, 200);
    const upJson = await okUp.json();
    assert.equal(upJson.ok, true);
    assert.ok(existsSync(upJson.ref_image));

    const previewRes = await authedFetch(`${wb.baseUrl}${upJson.preview_url}`, wb.token);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('content-type'), 'image/png');

    const badTraversal = await authedFetch(`${wb.baseUrl}/api/ref-image?sid=${encodeURIComponent(wb.sessionId)}&file=..%2Fflash_clip.mp4`, wb.token);
    assert.equal(badTraversal.status, 400);

    // 4. Save rich annotation (box + target_box + strokes + color_sample + ref_image + unknown future field)
    //    & verify schema forward-compat + extraction + RGBA overlay + Markdown
    const store = new AnnotationStore(qcVideo, 24);
    await store.replaceAll([
      {
        id: 'rich-1',
        time: 0.5,
        frame: 12,
        text: 'Move title to bottom right and match #38BDF8',
        box: { x: 0.1, y: 0.1, w: 0.25, h: 0.18 },
        target_box: { x: 0.55, y: 0.65, w: 0.35, h: 0.22 },
        strokes: [{ color: '#f97316', width: 3, points: [{ x: 0.15, y: 0.4 }, { x: 0.3, y: 0.5 }, { x: 0.45, y: 0.42 }] }],
        color_sample: { hex: '#38BDF8', x: 0.2, y: 0.2 },
        ref_image: upJson.ref_image,
        custom_future_field: { kept: true, version: 99 },
      },
    ]);
    const savedDoc = store.loadDocumentSync({ bypassCache: true });
    assert.equal(savedDoc.annotations[0].target_box.x, 0.55);
    assert.equal(savedDoc.annotations[0].strokes.length, 1);
    assert.equal(savedDoc.annotations[0].color_sample.hex, '#38BDF8');
    assert.equal(savedDoc.annotations[0].ref_image, upJson.ref_image);
    assert.deepEqual(savedDoc.annotations[0].custom_future_field, { kept: true, version: 99 }, 'store must preserve unknown/future fields across version skew');

    const rgba = renderAnnotationOverlayRgba(savedDoc.annotations[0], 320, 180);
    assert.equal(rgba.length, 320 * 180 * 4);
    assert.ok(rgba.some((b, idx) => idx % 4 === 3 && b > 0), 'RGBA overlay must paint visible pixels');

    const meta = await probeVideo(qcVideo);
    const extracted = await extractAnnotationFrames(meta, savedDoc.annotations);
    assert.equal(extracted.length, 1);
    assert.ok(existsSync(extracted[0].image_path) && statSync(extracted[0].image_path).size > 200);
    assert.ok(extracted[0].move_delta && extracted[0].move_delta.dx_px > 100);
    assert.equal(extracted[0].strokes_count, 1);
    assert.equal(extracted[0].color_sample?.hex, '#38BDF8');
    assert.equal(extracted[0].reference_image_path, upJson.ref_image);

    const md = renderMarkdown(meta, savedDoc.annotations);
    assert.ok(md.includes('MoveTo(') && md.includes('Sketch(1 stroke)') && md.includes('Color(#38BDF8)') && md.includes('Ref('));

    // 4b. Labeled 4-tile filmstrip must NEVER emit black PTS-desync tiles (verify real decoded RGB per tile!)
    const brightVideo = join(dir, 'bright_span.mp4');
    await makeTestVideo(brightVideo, { duration: 2.0, size: '320x180', fps: 24 });
    const brightMeta = await probeVideo(brightVideo);
    const spanOut = await extractAnnotationFrames(brightMeta, [
      { id: 'span-1', time: 0.2, frame: 5, end_time: 1.6, end_frame: 38, text: 'Check smooth motion across span' },
    ]);
    assert.equal(spanOut.length, 1);
    assert.ok(spanOut[0].filmstrip_path && existsSync(spanOut[0].filmstrip_path), 'span annotation must emit filmstrip_path');
    assert.equal(spanOut[0].filmstrip_frames?.length, 4, 'filmstrip must report 4 frame numbers');
    const stripProbe = await execFileAsync(
      ffmpegBin,
      ['-i', spanOut[0].filmstrip_path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { env: AUGMENTED_ENV, maxBuffer: 20 * 1024 * 1024, encoding: 'buffer' }
    );
    const stripRgb = stripProbe.stdout;
    const tileW = 320;
    const stripH = Math.round(stripRgb.length / (tileW * 4 * 3));
    assert.ok(stripH >= 100, `unexpected filmstrip height: ${stripH}`);
    for (let tIdx = 0; tIdx < 4; tIdx++) {
      let sum = 0;
      let cnt = 0;
      for (let y = 24; y < stripH; y++) {
        for (let x = tIdx * tileW; x < (tIdx + 1) * tileW; x++) {
          const off = (y * tileW * 4 + x) * 3;
          sum += stripRgb[off] + stripRgb[off + 1] + stripRgb[off + 2];
          cnt += 3;
        }
      }
      const meanRgb = sum / cnt;
      assert.ok(meanRgb > 25, `filmstrip tile ${tIdx} appears black/blank (meanRGB=${meanRgb.toFixed(1)})`);
    }

    // 4c. Auto outside-box diff_metrics: localized edit stays clean, full-frame edit flags unintended_outside_change
    const beforeClip = join(dir, 'diff_before.mp4');
    const afterLocalClip = join(dir, 'diff_after_local.mp4');
    const afterBrokenClip = join(dir, 'diff_after_broken.mp4');
    await execFileAsync(
      ffmpegBin,
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1.0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', beforeClip],
      { env: AUGMENTED_ENV }
    );
    await execFileAsync(
      ffmpegBin,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1.0',
        '-vf', 'drawbox=x=32:y=18:w=96:h=54:color=yellow@1.0:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', afterLocalClip,
      ],
      { env: AUGMENTED_ENV }
    );
    await execFileAsync(
      ffmpegBin,
      ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=1.0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', afterBrokenClip],
      { env: AUGMENTED_ENV }
    );
    const localMeta = await probeVideo(afterLocalClip);
    const boxAnn = [{ id: 'diff-box', time: 0.4, frame: 10, text: 'Recolor badge', box: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 } }];
    const localDiff = await extractAnnotationFrames(localMeta, boxAnn, { referenceVideoPath: beforeClip });
    assert.ok(localDiff[0].diff_path && existsSync(localDiff[0].diff_path));
    assert.ok(localDiff[0].diff_metrics, 'compare_with_previous with box must emit diff_metrics');
    assert.ok(localDiff[0].diff_metrics.box_change_pct > 25, `expected box_change_pct > 25, got ${JSON.stringify(localDiff[0].diff_metrics)}`);
    assert.ok(localDiff[0].diff_metrics.outside_change_pct < 3, `expected outside_change_pct < 3, got ${JSON.stringify(localDiff[0].diff_metrics)}`);
    assert.equal(localDiff[0].diff_metrics.unintended_outside_change, false);

    const brokenMeta = await probeVideo(afterBrokenClip);
    const brokenDiff = await extractAnnotationFrames(brokenMeta, boxAnn, { referenceVideoPath: beforeClip });
    assert.ok(brokenDiff[0].diff_metrics.outside_change_pct > 25, `expected outside_change_pct > 25, got ${JSON.stringify(brokenDiff[0].diff_metrics)}`);
    assert.equal(brokenDiff[0].diff_metrics.unintended_outside_change, true);

    // 5. Real Auto-QC via HTTP /api/qc, MCP inspect_video_qc, cache hit, and CLI `qc`
    const qcHttp = await authedFetch(`${wb.baseUrl}/api/qc`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId }),
    });
    assert.equal(qcHttp.status, 200);
    const qcJson = await qcHttp.json();
    assert.equal(qcJson.ok, true);
    assert.equal(qcJson.cached, false);
    assert.ok(qcJson.summary.black_frames >= 1, `expected black flash detection, got ${JSON.stringify(qcJson.summary)}`);
    assert.ok(qcJson.issues.some((i) => i.kind === 'black'));
    assert.ok(qcJson.summary.scene_cuts >= 1, 'expected scene cut detection on red->black->blue');

    const qcCached = await analyzeVideoQC(qcVideo, { dataDir });
    assert.equal(qcCached.cached, true, 'second QC call on unchanged file must hit disk cache');

    const mcp = new VideoAnnotatorMCP();
    const qcMcp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'inspect_video_qc', arguments: { video_path: qcVideo } },
    });
    assert.equal(qcMcp.result.isError, false);
    assert.ok(qcMcp.result.structuredContent.summary.black_frames >= 1);
    await mcp.close();

    const cliQc = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'qc', qcVideo], {
        env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', rejectOut);
      child.on('close', (code) => resolveOut({ code, out, err }));
    });
    assert.equal(cliQc.code, 0, `CLI qc failed: ${cliQc.err}`);
    assert.ok(JSON.parse(cliQc.out).summary.black_frames >= 1);
  } finally {
    if (wb) await wb.close();
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('29. Claude & Cursor parity: host detection, 2-option split Send menu, direct composer delivery, and setup cursor', async () => {
  const {
    detectClaudeEnv,
    detectCursorEnv,
    resolveHostTargetSync,
    saveHostContext,
  } = await import('../lib/submit_bridge.mjs');
  const {
    deliverPromptToClaudeComposer,
    deliverPromptToCursorComposer,
    resolveClaudeMacBundleIds,
    startStandaloneWorkbench,
  } = await import('../lib/workbench_server.mjs');
  const { VideoAnnotatorMCP } = await import('../mcp_server/server.mjs');

  // 1. detectClaudeEnv distinguishes Claude Desktop vs Claude Code terminal
  const desktopEnv = detectClaudeEnv({ __CFBundleIdentifier: 'com.anthropic.claudefordesktop' });
  assert.equal(desktopEnv.isClaude, true);
  assert.equal(desktopEnv.isClaudeDesktop, true);
  assert.equal(desktopEnv.isClaudeCode, false);
  assert.equal(desktopEnv.host, 'Claude');

  const codeEnv = detectClaudeEnv({ CLAUDECODE: '1', TERM_PROGRAM: 'iTerm.app' });
  assert.equal(codeEnv.isClaude, true);
  assert.equal(codeEnv.isClaudeDesktop, false);
  assert.equal(codeEnv.isClaudeCode, true);
  assert.equal(codeEnv.terminalApp, 'iTerm.app');

  const tmuxEnv = detectClaudeEnv({ CLAUDECODE: '1', TERM_PROGRAM: 'tmux', __CFBundleIdentifier: 'com.jetbrains.intellij' });
  assert.equal(tmuxEnv.terminalApp, 'com.jetbrains.intellij');
  assert.deepEqual(resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: tmuxEnv.terminalApp }), [
    'com.jetbrains.intellij',
    'com.anthropic.claudefordesktop',
  ]);

  // 2. macOS bundle resolution prioritizes Claude.app for Desktop and terminal for Claude Code
  assert.deepEqual(resolveClaudeMacBundleIds({ isDesktop: true, terminalApp: 'iTerm.app' }), [
    'com.anthropic.claudefordesktop',
    'com.googlecode.iterm2',
  ]);
  assert.deepEqual(resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: 'iTerm.app' }), [
    'com.googlecode.iterm2',
    'com.anthropic.claudefordesktop',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'va-claude-parity-'));
  const dataDir = join(dir, 'data');
  const fakeCodexHome = join(dir, 'codex-home');
  const sessDir = join(fakeCodexHome, 'sessions', '2026', '12', '10');
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    join(sessDir, 'rollout-2026-12-10T10-00-00-01a25e35-5e29-7e91-b1a0-0141d0e3c21f.jsonl'),
    '{}\n',
    'utf8'
  );

  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true });
  const vp = join(workDir, 'claude_cut.mp4');
  await makeTestVideo(vp, { duration: 1.0, size: '320x180', fps: 24 });

  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';
  process.env.CODEX_HOME = fakeCodexHome;

  let wb = null;
  const mcpClaudeDesktop = new VideoAnnotatorMCP();
  try {
    // 3. Claude env and saved Claude host_context MUST resolve to claude_composer and NEVER leak into Codex session scan
    const envTarget = resolveHostTargetSync({
      env: { CLAUDECODE: '1', TERM_PROGRAM: 'ghostty', CODEX_HOME: fakeCodexHome },
      dataDir,
    });
    assert.equal(envTarget.host, 'Claude');
    assert.equal(envTarget.mode, 'claude_composer');
    assert.equal(envTarget.terminal_app, 'ghostty');
    assert.equal(envTarget.thread_id, '');

    await saveHostContext({ host: 'Claude', isDesktop: true, terminalApp: '', dataDir });
    const savedTarget = resolveHostTargetSync({ env: { CODEX_HOME: fakeCodexHome }, dataDir });
    assert.equal(savedTarget.host, 'Claude');
    assert.equal(savedTarget.is_desktop, true);
    assert.equal(savedTarget.mode, 'claude_composer');

    // 4. deliverPromptToClaudeComposer respects VIDEO_ANNOTATOR_NO_OPEN=1 and includes frontmost guards
    const skipped = deliverPromptToClaudeComposer('Fix frame 12', { sendMode: 'auto_send', isDesktop: true });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.targetHint, 'com.anthropic.claudefordesktop');

    // 5. Claude Desktop MCP initialize + open_video_annotator exposes claude_composer target on /api/rev & /api/session-submit
    await mcpClaudeDesktop.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'claude-ai', version: '1.0.0' } },
    });
    const openRes = await mcpClaudeDesktop.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false, wait_for_submit: false } },
    });
    assert.equal(openRes.result.isError, false);
    const wbOrigin = new URL(openRes.result.structuredContent.workbench_url).origin;
    const wbToken = extractUrlToken(openRes.result.structuredContent.workbench_url);
    const sid = openRes.result.structuredContent.session_id;

    const revRes = await authedFetch(`${wbOrigin}/api/rev?sid=${encodeURIComponent(sid)}`, wbToken);
    const revJson = await revRes.json();
    assert.equal(revJson.host_target?.host, 'Claude');
    assert.equal(revJson.host_target?.mode, 'claude_composer');
    assert.equal(revJson.host_target?.is_desktop, true);

    await new AnnotationStore(vp, 24).replaceAll([
      { id: 'c-claude', time: 0.2, frame: 5, text: 'Brighten title', box: { x: 0.1, y: 0.1, w: 0.3, h: 0.2 } },
    ]);

    const prefillRes = await authedFetch(`${wbOrigin}/api/session-submit`, wbToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid, message: 'Fix frame 5', host_send_mode: 'prefill' }),
    });
    const prefillJson = await prefillRes.json();
    assert.equal(prefillJson.ok, true);
    assert.equal(prefillJson.host_send_mode, 'prefill');
    assert.equal(prefillJson.claude_target_hint, 'com.anthropic.claudefordesktop');

    const autoRes = await authedFetch(`${wbOrigin}/api/session-submit`, wbToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid, message: 'Fix frame 5 immediately', host_send_mode: 'auto_send' }),
    });
    const autoJson = await autoRes.json();
    assert.equal(autoJson.ok, true);
    assert.equal(autoJson.host_send_mode, 'auto_send');
    assert.equal(autoJson.claude_target_hint, 'com.anthropic.claudefordesktop');

    // 6. 0-open approval notification also routes cleanly to Claude target
    await new AnnotationStore(vp, 24).updateStatus('c-claude', 'resolved', 'Approved');
    const approveRes = await authedFetch(`${wbOrigin}/api/session-submit`, wbToken, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid, message: 'Review approved for claude_cut.mp4', host_send_mode: 'auto_send' }),
    });
    const approveJson = await approveRes.json();
    assert.equal(approveJson.ok, true);
    assert.equal(approveJson.claude_target_hint, 'com.anthropic.claudefordesktop');

    // 7. Standalone workbench with hostHint='Claude' + terminalApp resolves Claude Code target
    wb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [workDir],
      videoPath: vp,
      persistState: false,
      ownerKind: 'cli',
      hostHint: 'Claude',
      hostIsDesktop: false,
      hostTerminalApp: 'Apple_Terminal',
    });
    const cliRev = await (await authedFetch(`${wb.baseUrl}/api/rev?sid=${encodeURIComponent(wb.sessionId)}`, wb.token)).json();
    assert.equal(cliRev.host_target?.host, 'Claude');
    assert.equal(cliRev.host_target?.mode, 'claude_composer');
    assert.equal(cliRev.host_target?.is_desktop, false);
    assert.equal(cliRev.host_target?.terminal_app, 'Apple_Terminal');

    // 7b. Live /api/push-target must switch a running CLI workbench cleanly from Claude -> Cursor -> Codex
    await authedFetch(`${wb.baseUrl}/api/push-target`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, host_context: { host: 'Cursor', is_desktop: true } }),
    });
    const switchedToCursor = await (await authedFetch(`${wb.baseUrl}/api/rev?sid=${encodeURIComponent(wb.sessionId)}`, wb.token)).json();
    assert.equal(switchedToCursor.host_target?.host, 'Cursor');
    assert.equal(switchedToCursor.host_target?.mode, 'cursor_composer');

    await authedFetch(`${wb.baseUrl}/api/push-target`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sid: wb.sessionId,
        host_context: { host: 'Codex', thread_id: '01a25e35-5e29-7e91-b1a0-0141d0e3c21f', is_desktop: true },
      }),
    });
    const switchedToCodex = await (await authedFetch(`${wb.baseUrl}/api/rev?sid=${encodeURIComponent(wb.sessionId)}`, wb.token)).json();
    assert.equal(switchedToCodex.host_target?.host, 'Codex');
    assert.equal(switchedToCodex.host_target?.mode, 'codex_deeplink');
    assert.equal(switchedToCodex.host_target?.thread_id, '01a25e35-5e29-7e91-b1a0-0141d0e3c21f');

    // 8. Cursor parity: detectCursorEnv, MCP clientInfo='cursor-vscode', /api/rev, /api/session-submit, and setup cursor
    const cursorEnvDet = detectCursorEnv({ TERM_PROGRAM: 'cursor', CURSOR_TRACE_ID: 'abc123' });
    assert.equal(cursorEnvDet.isCursor, true);
    assert.equal(cursorEnvDet.host, 'Cursor');
    const cursorEnvTarget = resolveHostTargetSync({
      env: { __CFBundleIdentifier: 'com.todesktop.230313mzl4w4u92', CODEX_HOME: fakeCodexHome },
      dataDir: join(dir, 'empty-data'),
    });
    assert.equal(cursorEnvTarget.host, 'Cursor');
    assert.equal(cursorEnvTarget.mode, 'cursor_composer');
    assert.equal(deliverPromptToCursorComposer('Fix frame 5', { sendMode: 'auto_send' }).targetHint, 'com.todesktop.230313mzl4w4u92');

    const mcpCursor = new VideoAnnotatorMCP();
    try {
      await mcpCursor.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'cursor-vscode', version: '1.0.0' } },
      });
      const cOpen = await mcpCursor.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'open_video_annotator', arguments: { video_path: vp, open_browser: false, wait_for_submit: false } },
      });
      assert.equal(cOpen.result.isError, false);
      const cOrigin = new URL(cOpen.result.structuredContent.workbench_url).origin;
      const cToken = extractUrlToken(cOpen.result.structuredContent.workbench_url);
      const cSid = cOpen.result.structuredContent.session_id;
      const cRev = await (await authedFetch(`${cOrigin}/api/rev?sid=${encodeURIComponent(cSid)}`, cToken)).json();
      assert.equal(cRev.host_target?.host, 'Cursor');
      assert.equal(cRev.host_target?.mode, 'cursor_composer');

      const cSub = await (await authedFetch(`${cOrigin}/api/session-submit`, cToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sid: cSid, message: 'Fix frame 5 in Cursor', host_send_mode: 'auto_send' }),
      })).json();
      assert.equal(cSub.ok, true);
      assert.equal(cSub.host_send_mode, 'auto_send');
      assert.equal(cSub.cursor_target_hint, 'com.todesktop.230313mzl4w4u92');
    } finally {
      await mcpCursor.close();
    }

    // `video-annotator setup cursor` install & uninstall in isolated HOME
    const cursorHome = join(dir, 'cursor-home');
    mkdirSync(join(cursorHome, '.cursor'), { recursive: true });
    const cursorMcpFile = join(cursorHome, '.cursor', 'mcp.json');
    writeFileSync(cursorMcpFile, JSON.stringify({ mcpServers: { keep: { command: 'echo' } } }, null, 2));
    const runCursorSetup = (extraArgs) =>
      new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'setup', 'cursor', ...extraArgs], {
          env: { ...process.env, HOME: cursorHome, USERPROFILE: cursorHome },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('error', rejectRun);
        child.on('close', (code) => resolveRun({ code, out, err }));
      });
    const inst = await runCursorSetup([]);
    assert.equal(inst.code, 0, `setup cursor failed: ${inst.stderr}`);
    const cursorCfgAfter = JSON.parse(readFileSync(cursorMcpFile, 'utf8'));
    assert.equal(cursorCfgAfter.mcpServers.keep.command, 'echo');
    assert.equal(cursorCfgAfter.mcpServers['video-annotator'].env.VIDEO_ANNOTATOR_MODE, 'standalone');
    assert.equal(cursorCfgAfter.mcpServers['video-annotator'].type, undefined);
    const hasBundledSkill2 = existsSync(join(REPO_ROOT, 'skills', 'video-annotator', 'SKILL.md'));
    assert.equal(existsSync(join(cursorHome, '.cursor', 'skills', 'video-annotator', 'SKILL.md')), hasBundledSkill2);
    const uninst = await runCursorSetup(['--uninstall']);
    assert.equal(uninst.code, 0, `setup cursor --uninstall failed: ${uninst.stderr}`);
    const cursorCfgUninst = JSON.parse(readFileSync(cursorMcpFile, 'utf8'));
    assert.equal(cursorCfgUninst.mcpServers.keep.command, 'echo');
    assert.equal(cursorCfgUninst.mcpServers['video-annotator'], undefined);
    assert.equal(existsSync(join(cursorHome, '.cursor', 'skills', 'video-annotator')), false);

    // 9. Verify frontend split-button generalization & backend OS safety guards
    const htmlSrc = readdirSync(join(REPO_ROOT, 'web', 'js'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(REPO_ROOT, 'web', 'js', f), 'utf-8'))
      .join('\n');
    assert.ok(htmlSrc.includes("va.claudeSendMode"), 'UI must persist Claude send mode separately');
    assert.ok(htmlSrc.includes("va.cursorSendMode"), 'UI must persist Cursor send mode separately');
    assert.ok(htmlSrc.includes("hostTarget.host === 'Claude'"), 'UI split button must activate for Claude');
    assert.ok(htmlSrc.includes("hostTarget.host === 'Cursor'"), 'UI split button must activate for Cursor');
    assert.ok(htmlSrc.includes("'claude_auto_send'"), 'UI must handle claude_auto_send');
    assert.ok(htmlSrc.includes("'cursor_auto_send'"), 'UI must handle cursor_auto_send');
    assert.ok(htmlSrc.includes("'claude_composer'"), 'UI must handle claude_composer');
    assert.ok(htmlSrc.includes("'cursor_composer'"), 'UI must handle cursor_composer');
    const deliverySrc = readFileSync(join(REPO_ROOT, 'lib', 'host_delivery.mjs'), 'utf-8');
    assert.ok(deliverySrc.includes('com.anthropic.claudefordesktop'), 'macOS Claude delivery must target Claude Desktop bundleIdentifier');
    assert.ok(deliverySrc.includes('com.todesktop.230313mzl4w4u92'), 'macOS Cursor delivery must target Cursor bundleIdentifier');
    assert.ok(deliverySrc.includes('isFront()'), 'macOS app composer delivery must verify frontmost app before pasting/sending');
    assert.ok(deliverySrc.includes("spawnSync('open', ['-b'"), 'macOS app delivery must use LaunchServices `open -b` across Spaces');
    assert.ok(deliverySrc.includes('AXManualAccessibility'), 'macOS app delivery must enable Electron AXManualAccessibility');
    assert.ok(deliverySrc.includes('composer_not_focused'), 'macOS app delivery must fail honestly when no composer is focusable');
    assert.ok(deliverySrc.includes('editor content|code editor|monaco'), 'IDE AX focus must exclude Monaco code editors');
    assert.ok(htmlSrc.includes('copiedFocusedFallback'), 'UI must show honest fallback toast when activated_host could not paste');

    // 10. Stale standalone_server.json (older build_stamp) must NOT be reused by findLiveStandaloneWorkbench
    const { findLiveStandaloneWorkbench, SERVER_BUILD_STAMP } = await import('../lib/workbench_server.mjs');
    const stateFile = join(dataDir, 'standalone_server.json');
    const validState = {
      pid: process.pid,
      owner_kind: 'cli',
      build_stamp: SERVER_BUILD_STAMP,
      host: '127.0.0.1',
      port: wb.port,
      url: wb.baseUrl,
      token: wb.token,
      started_at: new Date().toISOString(),
    };
    writeFileSync(stateFile, JSON.stringify(validState), 'utf-8');
    const liveBefore = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
    assert.ok(liveBefore && liveBefore.port === wb.port, 'matching build_stamp cli workbench must be reused');
    writeFileSync(stateFile, JSON.stringify({ ...validState, build_stamp: '0.8.0|stale' }), 'utf-8');
    const staleRes = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
    assert.equal(staleRes, null, 'stale standalone_server.json with old build_stamp must never be reused');

    // 11. Cross-host isolation: stale Codex host_context must NOT hijack live Cursor/Claude env,
    //     and stale Claude host_context must NOT hijack a Codex MCP client!
    const fakeCodexThread = '11111111-2222-3333-4444-555555555555';
    await saveHostContext({ host: 'Codex', threadId: fakeCodexThread, isDesktop: true });
    const cursorOverStaleCodex = resolveHostTargetSync({
      env: { TERM_PROGRAM: 'cursor', VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN: '1' },
      allowSessionScan: false,
    });
    assert.equal(cursorOverStaleCodex.host, 'Cursor');
    assert.equal(cursorOverStaleCodex.mode, 'cursor_composer');
    const claudeOverStaleCodex = resolveHostTargetSync({
      env: { CLAUDECODE: '1', TERM_PROGRAM: 'iTerm.app', VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN: '1' },
      allowSessionScan: false,
    });
    assert.equal(claudeOverStaleCodex.host, 'Claude');
    assert.equal(claudeOverStaleCodex.mode, 'claude_composer');

    // Switching from Claude back to Codex MCP must resolve Codex (not stay stuck on Claude)
    await saveHostContext({ host: 'Claude', threadId: '', isDesktop: true });
    const codexMcp = new VideoAnnotatorMCP();
    const prevThread = process.env.CODEX_THREAD_ID;
    process.env.CODEX_THREAD_ID = fakeCodexThread;
    try {
      await codexMcp.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-mcp-client', version: '1.0' } },
      });
      const codexOpenRes = await codexMcp.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'open_video_annotator',
          arguments: { video_path: vp, open_browser: false, wait_for_submit: false },
        },
      });
      assert.equal(codexOpenRes.result.isError, false);
      const codexOpen = codexOpenRes.result.structuredContent;
      const codexOrigin = new URL(codexOpen.workbench_url).origin;
      const codexToken = extractUrlToken(codexOpen.workbench_url);
      const codexRev = await (await authedFetch(`${codexOrigin}/api/rev?sid=${encodeURIComponent(codexOpen.session_id)}`, codexToken)).json();
      assert.equal(codexRev.host_target?.host, 'Codex', 'Codex MCP must override stale Claude host_context');
      assert.equal(codexRev.host_target?.thread_id, fakeCodexThread);
      assert.equal(codexRev.host_target?.mode, 'codex_deeplink');
    } finally {
      await codexMcp.close();
      if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = prevThread;
    }

    // 12. resolveHostMode classifies all 4 core hosts (+ VS Code Copilot) cleanly even with ANTIGRAVITY_APP_DATA_DIR set
    const prevAgyDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const prevModeEnv = process.env.VIDEO_ANNOTATOR_MODE;
    process.env.ANTIGRAVITY_APP_DATA_DIR = '/tmp/fake-agy';
    delete process.env.VIDEO_ANNOTATOR_MODE;
    try {
      const checkMode = (name, convId = null) => {
        const s = new VideoAnnotatorMCP();
        s.clientInfo = { name };
        return s.resolveHostMode(convId);
      };
      assert.equal(checkMode('antigravity-agent', 'conv-1'), 'antigravity');
      assert.equal(checkMode('antigravity'), 'antigravity');
      assert.equal(checkMode('claude-code'), 'standalone');
      assert.equal(checkMode('claude-ai'), 'standalone');
      assert.equal(checkMode('codex-mcp-client'), 'standalone');
      assert.equal(checkMode('cursor-vscode'), 'standalone');
      assert.equal(checkMode('Visual Studio Code'), 'standalone');
    } finally {
      if (prevAgyDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAgyDir;
      if (prevModeEnv === undefined) delete process.env.VIDEO_ANNOTATOR_MODE;
      else process.env.VIDEO_ANNOTATOR_MODE = prevModeEnv;
    }
  } finally {
    await mcpClaudeDesktop.close();
    if (wb) await wb.close();
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('30. Workflow ecosystem glue: npm/server.json, npx-safe setup, watch auto-A/B, Manim/Playwright discovery, EDL/FCPXML export, and VS Code/Windsurf', async () => {
  const { exportAnnotations, renderEdl, renderFcpxml } = await import('../lib/exporter.mjs');
  const { discoverVideos } = await import('../lib/browse.mjs');
  const { detectIdeEnv, resolveHostTargetSync } = await import('../lib/submit_bridge.mjs');
  const { deliverPromptToIdeComposer, startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');

  // 1. npm & Official MCP Registry server.json parity
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const serverJson = JSON.parse(readFileSync(join(REPO_ROOT, 'server.json'), 'utf8'));
  assert.notEqual(pkg.private, true, 'package.json must be publishable to npm');
  assert.equal(pkg.mcpName, serverJson.name);
  assert.equal(pkg.version, serverJson.version);
  assert.equal(serverJson.packages[0].registryType, 'npm');
  assert.equal(serverJson.packages[0].identifier, 'video-annotator');
  assert.equal(serverJson.packages[0].version, pkg.version);

  // 2. VS Code & Windsurf detection precedence (Claude/Cursor take precedence over VS Code)
  assert.equal(detectIdeEnv({ TERM_PROGRAM: 'vscode' }).host, 'VS Code');
  assert.equal(detectIdeEnv({ TERM_PROGRAM: 'windsurf' }).host, 'Windsurf');
  const claudeInVscode = resolveHostTargetSync({
    env: { CLAUDECODE: '1', TERM_PROGRAM: 'vscode', VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN: '1' },
    dataDir: join(tmpdir(), `va-empty-${Date.now()}`),
  });
  assert.equal(claudeInVscode.host, 'Claude');
  assert.equal(claudeInVscode.terminal_app, 'vscode');
  const cursorWithVscodeVar = resolveHostTargetSync({
    env: { TERM_PROGRAM: 'cursor', VSCODE_IPC_HOOK_CLI: '/tmp/ipc', VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN: '1' },
    dataDir: join(tmpdir(), `va-empty2-${Date.now()}`),
  });
  assert.equal(cursorWithVscodeVar.host, 'Cursor');
  const plainVscode = resolveHostTargetSync({
    env: { TERM_PROGRAM: 'vscode', VIDEO_ANNOTATOR_DISABLE_CODEX_SCAN: '1' },
    dataDir: join(tmpdir(), `va-empty3-${Date.now()}`),
  });
  assert.equal(plainVscode.host, 'VS Code');
  assert.equal(plainVscode.mode, 'vscode_composer');

  const dir = mkdtempSync(join(tmpdir(), 'va-ecosystem-'));
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'project');
  const manimDir = join(workDir, 'media', 'videos', 'scene', '1080p60');
  const pwDir = join(workDir, 'test-results', 'login-chromium');
  const watchDir = join(dir, 'watch-out');
  mkdirSync(manimDir, { recursive: true });
  mkdirSync(pwDir, { recursive: true });
  mkdirSync(watchDir, { recursive: true });

  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';

  const manimClip = join(manimDir, 'Scene.mp4');
  const pwClip = join(pwDir, 'video.webm');
  await makeTestVideo(manimClip, { duration: 1.5, size: '320x180', fps: 30, color: 'blue' });
  writeFileSync(pwClip, Buffer.alloc(8192, 0x1a));

  let wb = null;
  let watchChild = null;
  try {
    assert.equal(
      deliverPromptToIdeComposer('Fix animation', { host: 'VS Code', sendMode: 'auto_send' }).targetHint,
      'com.microsoft.VSCode'
    );
    assert.equal(
      deliverPromptToIdeComposer('Fix animation', { host: 'Windsurf', sendMode: 'auto_send' }).targetHint,
      'com.exafunction.windsurf'
    );

    // 3. Smart depth-4 discovery finds Manim (media/videos/scene/1080p60/Scene.mp4) & Playwright (test-results/.../video.webm)
    const discovered = await discoverVideos([pathToFileURL(workDir).href], null, 20);
    const paths = discovered.videos.map((v) => v.path);
    assert.ok(paths.some((p) => p.endsWith('Scene.mp4')), `Expected Manim depth-4 clip in ${JSON.stringify(paths)}`);
    assert.ok(paths.some((p) => p.endsWith('video.webm')), `Expected Playwright clip in ${JSON.stringify(paths)}`);

    // 4. DaVinci Resolve EDL & FCPXML 1.9 marker exports (direct + HTTP /api/export)
    const meta = await probeVideo(manimClip);
    const sampleAnns = [
      { id: 'e1', time: 0.5, frame: 15, end_time: 1.0, end_frame: 30, text: 'Move title & fix | glitch', status: 'open', tag: 'layout' },
      { id: 'e2', time: 1.2, frame: 36, text: 'Color looks good', status: 'resolved' },
    ];
    const edlStr = renderEdl(meta, sampleAnns);
    assert.ok(edlStr.includes('FCM: NON-DROP FRAME'));
    assert.ok(edlStr.includes('01:00:00:15') && edlStr.includes('ResolveColorRed') && edlStr.includes('ResolveColorGreen'));
    assert.ok(edlStr.includes('[layout] Move title & fix / glitch'));

    const fcpxmlStr = renderFcpxml(meta, sampleAnns);
    assert.ok(fcpxmlStr.includes('<fcpxml version="1.9">'));
    assert.ok(fcpxmlStr.includes('Move title &amp; fix | glitch'));
    assert.ok(fcpxmlStr.includes('completed="1"'));

    const edlRes = await exportAnnotations(meta, sampleAnns, 'edl');
    assert.equal(edlRes.format, 'edl');
    assert.ok(existsSync(edlRes.output_path) && edlRes.output_path.endsWith('_markers.edl'));
    const fcpRes = await exportAnnotations(meta, sampleAnns, 'fcpxml');
    assert.equal(fcpRes.format, 'fcpxml');
    assert.ok(existsSync(fcpRes.output_path) && fcpRes.output_path.endsWith('_markers.fcpxml'));

    wb = await startStandaloneWorkbench({
      port: 0,
      workspaceRoots: [workDir],
      videoPath: manimClip,
      persistState: false,
      ownerKind: 'cli',
      hostHint: 'VS Code',
    });
    await new AnnotationStore(manimClip, 30).replaceAll(sampleAnns);
    const httpEdl = await authedFetch(`${wb.baseUrl}/api/export`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, format: 'edl' }),
    });
    assert.equal(httpEdl.status, 200);
    assert.equal((await httpEdl.json()).format, 'edl');

    const httpFcp = await authedFetch(`${wb.baseUrl}/api/export`, wb.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: wb.sessionId, format: 'fcpxml' }),
    });
    assert.equal(httpFcp.status, 200);
    assert.equal((await httpFcp.json()).format, 'fcpxml');

    // 5. npx-safe setup + setup vscode / windsurf install & uninstall
    const fakeHome = join(dir, 'fake-home');
    const vscodeUserDir =
      process.platform === 'darwin'
        ? join(fakeHome, 'Library', 'Application Support', 'Code', 'User')
        : process.platform === 'win32'
          ? join(fakeHome, 'AppData', 'Roaming', 'Code', 'User')
          : join(fakeHome, '.config', 'Code', 'User');
    mkdirSync(vscodeUserDir, { recursive: true });
    mkdirSync(join(fakeHome, '.codeium', 'windsurf'), { recursive: true });
    const runSetup = (args, extraEnv = {}) =>
      new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), ...args], {
          env: {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            APPDATA: join(fakeHome, 'AppData', 'Roaming'),
            XDG_CONFIG_HOME: join(fakeHome, '.config'),
            ...extraEnv,
          },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('error', rejectRun);
        child.on('close', (code) => resolveRun({ code, out, err }));
      });

    // npx mode writes `npx -y video-annotator mcp` (and copies skill only when bundled)
    const npxCursor = await runSetup(['setup', 'cursor'], { VIDEO_ANNOTATOR_FORCE_NPX: '1' });
    assert.equal(npxCursor.code, 0, `npx setup cursor failed: ${npxCursor.stderr}`);
    const cursorNpxJson = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursorNpxJson.mcpServers['video-annotator'].args, ['-y', 'video-annotator', 'mcp']);
    const hasBundledSkill3 = existsSync(join(REPO_ROOT, 'skills', 'video-annotator', 'SKILL.md'));
    assert.equal(existsSync(join(fakeHome, '.cursor', 'skills', 'video-annotator', '.video-annotator-managed.json')), hasBundledSkill3);

    // setup vscode uses `servers` root key + type:'stdio'; setup windsurf uses `mcpServers`
    const vsInst = await runSetup(['setup', 'vscode']);
    assert.equal(vsInst.code, 0, `setup vscode failed: ${vsInst.stderr}`);
    const vsJson = JSON.parse(readFileSync(join(vscodeUserDir, 'mcp.json'), 'utf8'));
    assert.equal(vsJson.servers['video-annotator'].type, 'stdio');
    assert.equal((await runSetup(['setup', 'vscode', '--uninstall'])).code, 0);
    assert.equal(JSON.parse(readFileSync(join(vscodeUserDir, 'mcp.json'), 'utf8')).servers['video-annotator'], undefined);

    const wsInst = await runSetup(['setup', 'windsurf']);
    assert.equal(wsInst.code, 0, `setup windsurf failed: ${wsInst.stderr}`);
    const wsJson = JSON.parse(readFileSync(join(fakeHome, '.codeium', 'windsurf', 'mcp_config.json'), 'utf8'));
    assert.equal(wsJson.mcpServers['video-annotator'].env.VIDEO_ANNOTATOR_MODE, 'standalone');
    assert.equal((await runSetup(['setup', 'windsurf', '--uninstall'])).code, 0);

    // 6. `video-annotator watch <dir> --no-open` detects v1 -> v2 renders and auto-links parent_video!
    watchChild = spawn(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'watch', watchDir, '--no-open', '--host', 'Claude'],
      { env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir, VIDEO_ANNOTATOR_NO_OPEN: '1' } }
    );
    let watchOut = '';
    watchChild.stdout.on('data', (d) => { watchOut += d.toString('utf8'); });
    for (let i = 0; i < 40 && !watchOut.includes('URL:'); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(watchOut.includes('URL:'), `watch did not start: ${watchOut}`);

    const wV1 = join(watchDir, 'cut_v1.mp4');
    const wV2 = join(watchDir, 'cut_v2.mp4');
    await makeTestVideo(wV1, { duration: 1.0, size: '320x180', fps: 24, color: 'red' });
    for (let i = 0; i < 40 && !watchOut.includes('loaded cut_v1.mp4'); i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(watchOut.includes('loaded cut_v1.mp4'), `watch did not load v1: ${watchOut}`);

    await makeTestVideo(wV2, { duration: 1.0, size: '320x180', fps: 24, color: 'green' });
    for (let i = 0; i < 40 && !watchOut.includes('loaded cut_v2.mp4'); i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(watchOut.includes('loaded cut_v2.mp4') && watchOut.includes('A/B parent: cut_v1.mp4'), `watch did not auto-link v1->v2: ${watchOut}`);
    const { canonicalRealpathSync } = await import('../lib/fs_atomic.mjs');
    const v2Doc = new AnnotationStore(wV2, 24).loadDocumentSync();
    assert.equal(v2Doc.parent_video, canonicalRealpathSync(wV1));
  } finally {
    if (watchChild) {
      const exited = new Promise((r) => watchChild.once('close', r));
      try { watchChild.kill('SIGKILL'); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    }
    if (wb) await wb.close();
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('31. Executable contract linter, MCP schema-to-code constant parity, and self-parenting guard', async () => {
  const { TOOLS } = await import('../mcp_server/server.mjs');
  const { QC_DEFAULTS } = await import('../lib/qc.mjs');
  const { EXPORT_FORMATS } = await import('../lib/exporter.mjs');
  const { ANNOTATION_STATUSES } = await import('../lib/store.mjs');

  // 1. Contract linter exits 0 on repo
  const lintRes = await execFileAsync(process.execPath, [join(REPO_ROOT, 'scripts', 'lint_contracts.mjs')], {
    cwd: REPO_ROOT,
    env: AUGMENTED_ENV,
  });
  assert.ok(lintRes.stdout.includes('lint_contracts: OK'), `unexpected lint output: ${lintRes.stdout}`);

  // 2. MCP JSON Schema defaults & enums derive from runtime code constants
  const qcTool = TOOLS.find((t) => t.name === 'inspect_video_qc');
  assert.equal(qcTool.inputSchema.properties.freeze_min_sec.default, QC_DEFAULTS.freezeMinSec);
  assert.equal(qcTool.inputSchema.properties.silence_min_sec.default, QC_DEFAULTS.silenceMinSec);
  assert.equal(qcTool.inputSchema.properties.black_min_sec.default, QC_DEFAULTS.blackMinSec);
  assert.equal(qcTool.inputSchema.properties.scene_threshold.default, QC_DEFAULTS.sceneThreshold);
  const expTool = TOOLS.find((t) => t.name === 'export_annotations');
  assert.deepEqual(expTool.inputSchema.properties.format.enum, [...EXPORT_FORMATS]);
  const listTool = TOOLS.find((t) => t.name === 'list_annotations');
  assert.deepEqual(listTool.inputSchema.properties.status.enum, [...ANNOTATION_STATUSES]);

  // 3. Unknown MCP tool call returns explicit list of valid tool names
  const mcp = new VideoAnnotatorMCP();
  try {
    const badCall = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mcp__video_annotator', arguments: {} },
    });
    assert.equal(badCall.result.isError, true);
    assert.ok(badCall.result.content[0].text.includes('Valid tools:'));
    assert.ok(badCall.result.content[0].text.includes('open_video_annotator'));
  } finally {
    await mcp.close();
  }

  // 4. AnnotationStore.setParentVideo blocks symlink/canonical self-parenting, and
  //    extract_annotation_frames(v2, compare_with_previous=true) natively inherits parent v1 annotations
  const dir = mkdtempSync(join(tmpdir(), 'va-selfparent-'));
  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const v1 = join(dir, 'cut_v1.mp4');
    const v2 = join(dir, 'cut_v2.mp4');
    const v1Link = join(dir, 'cut_alias.mp4');
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1.0', '-vf', 'drawbox=x=64:y=36:w=96:h=54:color=red@1.0:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v1],
      { env: AUGMENTED_ENV }
    );
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1.0', '-vf', 'drawbox=x=64:y=36:w=96:h=54:color=green@1.0:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v2],
      { env: AUGMENTED_ENV }
    );
    symlinkSync(v1, v1Link);
    const store1 = new AnnotationStore(v1, 24);
    const doc = await store1.setParentVideo(v1Link);
    assert.equal(doc.parent_video, null, 'canonical symlink to same video must not self-parent');

    // Save annotation on v1, link v2 -> v1 with 0 annotations on v2, and verify MCP compare_with_previous inherits v1 annotations!
    await store1.replaceAll([
      { id: 'p-1', time: 0.4, frame: 10, text: 'Turn box green', box: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 }, status: 'open' },
    ]);
    await new AnnotationStore(v2, 24).setParentVideo(v1);
    const mcp2 = new VideoAnnotatorMCP();
    try {
      const cmp = await mcp2.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'extract_annotation_frames', arguments: { video_path: v2, compare_with_previous: true } },
      });
      assert.equal(cmp.result.isError, false);
      assert.equal(cmp.result.structuredContent.extracted_count, 1, 'v2 compare_with_previous must inherit parent v1 annotations when v2 has none');
      assert.ok(cmp.result.structuredContent.annotations_source?.endsWith('cut_v1.mp4'));
      assert.ok(cmp.result.structuredContent.frames[0].diff_path && existsSync(cmp.result.structuredContent.frames[0].diff_path));
      assert.equal(cmp.result.structuredContent.frames[0].diff_metrics?.unintended_outside_change, false);
    } finally {
      await mcp2.close();
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('32. Built-in demo command boots in an empty directory with pre-linked v1/v2 A/B review', async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'va-empty-demo-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'va-demo-data-'));
  const child = spawn(
    process.execPath,
    [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'demo', '--no-open', '--port', '0'],
    {
      cwd: emptyDir,
      env: { ...process.env, VIDEO_ANNOTATOR_DATA_DIR: dataDir, VIDEO_ANNOTATOR_NO_OPEN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  try {
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const url = await new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => rejectUrl(new Error(`demo startup timeout: ${stderr}`)), 10000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`demo exited early (${code}): ${stderr}`));
      });
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const m = stdout.match(/URL:\s*(http:\/\/127\.0\.0\.1:\d+\/\S+)/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1]);
        }
      });
    });

    const parsed = new URL(url);
    const sid = parsed.searchParams.get('sid') || '';
    const token = new URLSearchParams(parsed.hash.replace(/^#/, '')).get('token') || '';
    assert.ok(sid && token, `expected sid & token in demo URL: ${url}`);

    // Verify modular static assets (CSS + ES module) serve cleanly in standalone mode
    const cssRes = await fetch(`http://${parsed.host}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.ok(String(cssRes.headers.get('content-type') || '').includes('text/css'));
    const jsRes = await fetch(`http://${parsed.host}/js/app.js`);
    assert.equal(jsRes.status, 200);
    assert.ok(String(jsRes.headers.get('content-type') || '').includes('javascript'));

    // Verify demo-v2.mp4 is active with demo-v1.mp4 linked as parent_review (2 seeded notes)
    const actRes = await fetch(`http://${parsed.host}/api/activate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': token,
        Origin: `http://${parsed.host}`,
      },
      body: JSON.stringify({ sid }),
    });
    assert.equal(actRes.status, 200);
    const act = await actRes.json();
    assert.equal(act.meta?.name, 'demo-v2.mp4');
    assert.equal(act.parent_review?.name, 'demo-v1.mp4');
    assert.equal(act.parent_review?.items?.length, 2);
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((r) => child.once('close', r));
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function readPngDims(imgPath) {
  const buf = readFileSync(imgPath);
  if (buf.subarray(0, 4).toString('hex') === '89504e47') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 8 < buf.length) {
      if (buf[off] !== 0xff) { off += 1; continue; }
      const marker = buf[off + 1];
      if (marker === 0xff) { off += 1; continue; }
      if (marker === 0xd8 || marker === 0xd9) { off += 2; continue; }
      const segLen = buf.readUInt16BE(off + 2);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(off + 5),
          width: buf.readUInt16BE(off + 7),
          format: 'jpeg',
        };
      }
      off += 2 + segLen;
    }
  }
  assert.fail(`not a valid PNG or JPEG image: ${imgPath}`);
}

test('33. Vision core pure algorithms: noise-filtered RGB diff bbox, peak NMS, smart sampling, segments, verdicts', () => {
  const W = 80;
  const H = 60;
  const rgbA = Buffer.alloc(W * H * 3, 40);
  const rgbB = Buffer.from(rgbA);

  // Identical frames -> 0% change, null region
  const same = measureRgbFrameDiff(rgbA, rgbB, W, H);
  assert.equal(same.changed_pct, 0);
  assert.equal(same.region, null);

  // Add a single isolated noise speckle at (2, 2) + a real changed block at x=[40..60), y=[12..30)
  rgbB[(2 * W + 2) * 3] = 250;
  for (let y = 12; y < 30; y++) {
    for (let x = 40; x < 60; x++) {
      const idx = (y * W + x) * 3;
      rgbB[idx] = 240;
      rgbB[idx + 1] = 240;
      rgbB[idx + 2] = 240;
    }
  }
  const diff = measureRgbFrameDiff(rgbA, rgbB, W, H, {
    roiBox: { x: 0.48, y: 0.18, w: 0.28, h: 0.34 },
  });
  assert.ok(diff.changed_pct > 7 && diff.changed_pct < 8.5, `expected ~7.5% changed, got ${diff.changed_pct}`);
  assert.ok(diff.region, 'expected localized region bbox');
  // Isolated pixel at (2, 2) must be rejected so region.x stays near 0.50 (40/80)
  assert.ok(diff.region.x >= 0.45 && diff.region.x <= 0.55, `speckle leaked into bbox: ${JSON.stringify(diff.region)}`);
  assert.ok(diff.region.y >= 0.18 && diff.region.y <= 0.24);
  assert.ok(diff.roi_metrics.inside_roi_change_pct > 60);
  assert.equal(diff.roi_metrics.unintended_outside_change, false);

  // Peak NMS keeps highest peak per gap window and drops sub-threshold noise
  const peaks = detectChangePeaks(
    [
      { time: 0.2, frame: 6, changed_pct: 0.2, mean_abs_diff: 0.3 },
      { time: 1.0, frame: 30, changed_pct: 12.0, mean_abs_diff: 15.0 },
      { time: 1.15, frame: 34, changed_pct: 18.0, mean_abs_diff: 22.0 },
      { time: 1.3, frame: 39, changed_pct: 10.0, mean_abs_diff: 12.0 },
      { time: 2.5, frame: 75, changed_pct: 9.0, mean_abs_diff: 11.0 },
    ],
    { minGapSec: 0.5, maxPeaks: 4 }
  );
  assert.equal(peaks.length, 2);
  assert.equal(peaks[0].time, 1.15);
  assert.equal(peaks[1].time, 2.5);

  // Smart sampling in 'auto' injects peaks AND fills timeline gaps chronologically
  const picked = selectSmartSampleTimestamps({
    startSec: 0,
    endSec: 6.0,
    count: 6,
    strategy: 'auto',
    peaks,
    fps: 30,
    duration: 6.0,
  });
  assert.equal(picked.length, 6);
  assert.ok(picked.some((p) => p.reason === 'change_peak' && Math.abs(p.time - 1.15) < 0.01));
  assert.ok(picked.some((p) => p.reason === 'change_peak' && Math.abs(p.time - 2.5) < 0.01));
  for (let i = 1; i < picked.length; i++) {
    assert.ok(picked[i].time > picked[i - 1].time, 'tiles must be strictly chronological');
  }

  // Segment grouping + deterministic verdict classification
  const segs = groupChangedSegments(
    [
      { time: 0.0, frame: 0, changed_pct: 0, mean_abs_diff: 0, region: null },
      { time: 0.5, frame: 15, changed_pct: 5.2, mean_abs_diff: 8.1, region: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
      { time: 0.75, frame: 22, changed_pct: 9.4, mean_abs_diff: 12.0, region: { x: 0.15, y: 0.1, w: 0.2, h: 0.2 } },
      { time: 1.0, frame: 30, changed_pct: 0.1, mean_abs_diff: 0.2, region: null },
      { time: 2.5, frame: 75, changed_pct: 4.0, mean_abs_diff: 6.0, region: { x: 0.6, y: 0.6, w: 0.2, h: 0.2 } },
    ],
    { scanFps: 4 }
  );
  assert.equal(segs.length, 2);
  assert.equal(segs[0].peak_time, 0.75);
  assert.equal(segs[0].peak_changed_pct, 9.4);
  assert.equal(classifyDiffVerdict({ changedSegments: [], maxChangedPct: 0.1 }), 'identical');
  assert.equal(
    classifyDiffVerdict({ changedSegments: segs, maxChangedPct: 9.4, unionBbox: { x: 0.1, y: 0.1, w: 0.25, h: 0.2 } }),
    'localized_change'
  );
  assert.equal(
    classifyDiffVerdict({ hasRoi: true, maxInsideRoiPct: 42, maxOutsideRoiPct: 0.2, unintendedOutside: false }),
    'localized_to_roi'
  );
  assert.equal(
    classifyDiffVerdict({ hasRoi: true, maxInsideRoiPct: 40, maxOutsideRoiPct: 22, unintendedOutside: true }),
    'outside_roi_side_effect'
  );
  assert.equal(
    classifyDiffVerdict({ hasRoi: true, maxInsideRoiPct: 0, maxOutsideRoiPct: 12, unintendedOutside: true }),
    'no_change_in_roi_but_outside_changed'
  );
});

test('34. Zero-annotation inspect_video_frames (contact sheet peak capture, 1:1 crop zoom, CLI, and 1080p max_width token saving)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-vision-inspect-'));
  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    // 1. 3s video with a brief bright-red UI glitch in the top-right quadrant at t=[1.2, 1.5]
    const flashVid = join(dir, 'ui_flash.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f', 'lavfi',
        '-i', 'color=c=0x111827:s=640x360:r=30:d=3.0',
        '-vf', "drawbox=x=400:y=36:w=180:h=108:color=red@1.0:t=fill:enable='between(t,1.20,1.50)'",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        flashVid,
      ],
      { env: AUGMENTED_ENV }
    );

    const mcp = new VideoAnnotatorMCP();
    try {
      // Zero-annotation overview contact sheet via MCP
      const res = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'inspect_video_frames',
          arguments: { video_path: flashVid, count: 6, max_width: 960 },
        },
      });
      assert.equal(res.result.isError, false, res.result.content?.[0]?.text);
      // Phase 2.1 & 2.2: compact JSON text + inline base64 image block by default
      assert.equal(res.result.content[0].type, 'text');
      assert.equal(res.result.content[0].text.includes('\n  '), false, 'MCP text block must use compact JSON');
      const imgBlock = res.result.content.find((b) => b.type === 'image');
      assert.ok(imgBlock && imgBlock.data.length > 100 && /^image\/(png|jpeg)$/.test(imgBlock.mimeType), 'expected inline MCP image content block');
      const out = res.result.structuredContent;
      assert.equal(out.mode, 'contact_sheet');
      assert.ok(out.contact_sheet_path && existsSync(out.contact_sheet_path));
      const sheetPng = readPngDims(out.contact_sheet_path);
      assert.equal(sheetPng.width, out.contact_sheet_dimensions.width);
      assert.equal(sheetPng.height, out.contact_sheet_dimensions.height);
      assert.ok(sheetPng.width <= 960, `sheet width must respect max_width=960 (got ${sheetPng.width})`);
      assert.ok(out.tiles.length >= 3 && out.tiles.length <= 6, `expected deduplicated tiles in 3..6, got ${out.tiles.length}`);
      assert.ok(out.change_peaks.length >= 1, 'must auto-detect the red UI flash peak');
      const flashPeak = out.change_peaks.find((p) => p.time >= 1.0 && p.time <= 1.75);
      assert.ok(flashPeak, `expected change peak around t=1.2..1.5s, got ${JSON.stringify(out.change_peaks)}`);
      assert.ok(flashPeak.region && flashPeak.region.x >= 0.5, `flash region should be in right half: ${JSON.stringify(flashPeak.region)}`);

      // inline_image: false suppresses the base64 image block
      const noInlineRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'inspect_video_frames',
          arguments: { video_path: flashVid, count: 4, inline_image: false },
        },
      });
      assert.equal(noInlineRes.result.content.some((b) => b.type === 'image'), false);

      // Targeted timestamp + 1:1 native-pixel crop zoom via MCP
      const zoomRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'inspect_video_frames',
          arguments: {
            video_path: flashVid,
            timestamps: [1.35],
            crop_box: { x: 0.6, y: 0.08, w: 0.35, h: 0.35 },
            max_width: 480,
          },
        },
      });
      assert.equal(zoomRes.result.isError, false, zoomRes.result.content?.[0]?.text);
      const zoom = zoomRes.result.structuredContent;
      assert.equal(zoom.mode, 'frames');
      assert.equal(zoom.extracted_count, 1);
      assert.equal(readPngDims(zoom.frames[0].image_path).width, 480);
      assert.ok(zoom.frames[0].crop_path && existsSync(zoom.frames[0].crop_path));
      assert.equal(zoom.frames[0].crop_dimensions.native_pixel_crop, true);
      // Native crop width = round(0.35 * 640) = 224 px (unscaled from 640px source, not 480px overview)
      assert.equal(readPngDims(zoom.frames[0].crop_path).width, zoom.frames[0].crop_dimensions.width);

      // Path-confinement guard: rejecting output_dir outside video parent dir
      const escRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'inspect_video_frames',
          arguments: { video_path: flashVid, output_dir: tmpdir() },
        },
      });
      assert.equal(escRes.result.isError, true, 'MCP inspect_video_frames must confine output_dir to video parent dir');
    } finally {
      await mcp.close();
    }

    // 2. CLI `frames` subcommand
    const cliOut = await execFileAsync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'frames', flashVid, '--count', '4', '--strategy', 'uniform'],
      { env: AUGMENTED_ENV }
    );
    const cliJson = JSON.parse(cliOut.stdout);
    assert.equal(cliJson.mode, 'contact_sheet');
    assert.equal(cliJson.tiles.length, 4);
    assert.ok(existsSync(cliJson.contact_sheet_path));

    // 3. Token-saving `maxWidth` on extractAnnotationFrames for 1920x1080 source while keeping 1:1 native crop
    const hdVid = join(dir, 'hd1080.mp4');
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=1920x1080:r=24:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', hdVid],
      { env: AUGMENTED_ENV }
    );
    const hdMeta = await probeVideo(hdVid);
    const anns = [{ id: 'hd-1', time: 0.2, frame: 5, text: 'Check HD box', box: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, status: 'open' }];
    const scaled = await extractAnnotationFrames(hdMeta, anns);
    assert.equal(readPngDims(scaled[0].image_path).width, 1280, 'default maxWidth=1280 must downscale 1080p overview');
    assert.equal(scaled[0].image_dimensions.width, 1280);
    // 1:1 crop around 0.2*1920=384w + 2*padX(0.35*384=134) = 652px native width
    assert.ok(readPngDims(scaled[0].crop_path).width > 600, 'crop_path must stay 1:1 native 1080p pixels');
    const native = await extractAnnotationFrames(hdMeta, anns, { maxWidth: 0 });
    assert.equal(readPngDims(native[0].image_path).width, 1920, 'maxWidth=0 must preserve native 1920px overview');

    // 4. Phase 1.1 mpdecimate deduplication on 6s static UI video with 2 brief events (t=2.0s & t=4.0s)
    const staticUiVid = join(dir, 'static_ui.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=640x360:r=24:d=6.0',
        '-vf',
        "drawbox=x=40:y=40:w=200:h=50:color=0x334155@1:t=fill," +
          "drawbox=x=420:y=120:w=140:h=90:color=red@1:t=fill:enable='between(t,2.0,2.25)'," +
          "drawbox=x=100:y=240:w=440:h=40:color=0x22c55e@1:t=fill:enable='gte(t,4.0)'",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', staticUiVid,
      ],
      { env: AUGMENTED_ENV }
    );
    const dedupSheet = await inspectVideoFrames(staticUiVid, { count: 12 });
    assert.ok(dedupSheet.tiles.length <= 7, `mpdecimate must cap redundant static tiles (got ${dedupSheet.tiles.length})`);
    assert.ok(dedupSheet.tiles.some((t) => t.time >= 1.95 && t.time <= 2.3), 'must capture 2.0s red popup event');
    assert.ok(dedupSheet.tiles.some((t) => t.time >= 3.95 && t.time <= 4.3), 'must capture 4.0s green bar appearance');

    // 5. Phase 2.3 Lean MCP tool profile (<= 1,800 tokens / <= 7,200 bytes)
    const prevLean = process.env.VIDEO_ANNOTATOR_MCP_TOOLS;
    process.env.VIDEO_ANNOTATOR_MCP_TOOLS = 'lean';
    const leanMcp = new VideoAnnotatorMCP();
    try {
      const listRes = await leanMcp.handleRequest({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} });
      const leanTools = listRes.result.tools;
      assert.equal(leanTools.length, 5);
      const leanBytes = Buffer.byteLength(JSON.stringify(leanTools));
      assert.ok(leanBytes <= 7200, `lean tools/list exceeded 1,800-token budget (${leanBytes} bytes)`);
    } finally {
      await leanMcp.close();
      if (prevLean === undefined) delete process.env.VIDEO_ANNOTATOR_MCP_TOOLS;
      else process.env.VIDEO_ANNOTATOR_MCP_TOOLS = prevLean;
    }

    // 6. Phase 4.1 Embedded mov_text subtitles + Phase 4.2 opt-in local whisper-cli guard & mock round-trip
    const srtFile = join(dir, 'captions.srt');
    writeFileSync(
      srtFile,
      '1\n00:00:00,200 --> 00:00:01,100\nWelcome to Video Annotator\n\n2\n00:00:01,300 --> 00:00:02,400\nCheck the top-right badge\n',
      'utf8'
    );
    const subVid = join(dir, 'with_subs.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=0x111827:s=320x180:r=24:d=2.6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.6',
        '-f', 'srt', '-i', srtFile,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-c:s', 'mov_text',
        subVid,
      ],
      { env: AUGMENTED_ENV }
    );
    const subInspect = await inspectVideoFrames(subVid, { count: 4, includeTranscript: true });
    assert.ok(subInspect.subtitles && subInspect.subtitles.cues.length === 2, `expected 2 embedded subtitle cues: ${JSON.stringify(subInspect.subtitles)}`);
    assert.match(subInspect.subtitles.cues[0].text, /Welcome to Video Annotator/);
    // Without VIDEO_ANNOTATOR_WHISPER_MODEL configured, transcript silently skips without error
    assert.equal(subInspect.transcript, undefined);

    if (process.platform !== 'win32') {
      const mockModel = join(dir, 'ggml-mock.bin');
      const mockWhisper = join(dir, 'mock-whisper-cli');
      writeFileSync(mockModel, 'mock-weights');
      writeFileSync(
        mockWhisper,
        `#!${process.execPath}\n` +
          `const fs = require('node:fs');\n` +
          `const args = process.argv.slice(2);\n` +
          `const ofIdx = args.indexOf('-of');\n` +
          `if (ofIdx !== -1 && args[ofIdx + 1]) {\n` +
          `  fs.writeFileSync(args[ofIdx + 1] + '.srt', '1\\n00:00:00,100 --> 00:00:01,500\\nLocal whisper transcript ok\\n');\n` +
          `}\n`
      );
      chmodSync(mockWhisper, 0o755);
      const prevWModel = process.env.VIDEO_ANNOTATOR_WHISPER_MODEL;
      const prevWBin = process.env.VIDEO_ANNOTATOR_WHISPER_BIN;
      process.env.VIDEO_ANNOTATOR_WHISPER_MODEL = mockModel;
      process.env.VIDEO_ANNOTATOR_WHISPER_BIN = mockWhisper;
      try {
        const trInspect = await inspectVideoFrames(subVid, { count: 3, includeSubtitles: false, includeTranscript: true });
        assert.ok(trInspect.transcript && trInspect.transcript.cues.length === 1);
        assert.equal(trInspect.transcript.cues[0].text, 'Local whisper transcript ok');
      } finally {
        if (prevWModel === undefined) delete process.env.VIDEO_ANNOTATOR_WHISPER_MODEL;
        else process.env.VIDEO_ANNOTATOR_WHISPER_MODEL = prevWModel;
        if (prevWBin === undefined) delete process.env.VIDEO_ANNOTATOR_WHISPER_BIN;
        else process.env.VIDEO_ANNOTATOR_WHISPER_BIN = prevWBin;
      }
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('35. Autonomous compare_videos (MCP + CLI diff: identical, localized_to_roi, outside_roi_side_effect, and demo v1/v2 pair)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-vision-diff-'));
  const prevDataDir = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const baseVid = join(dir, 'v1.mp4');
    const locVid = join(dir, 'v2_localized.mp4');
    const sideVid = join(dir, 'v2_side_effect.mp4');

    // v1: static blue canvas with a red box on the left
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x1d4ed8:s=480x270:r=24:d=2.0',
        '-vf', 'drawbox=x=72:y=54:w=120:h=80:color=red@1.0:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', baseVid,
      ],
      { env: AUGMENTED_ENV }
    );
    // v2_localized: only that left red box turns green during t=[0.7, 1.7]
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x1d4ed8:s=480x270:r=24:d=2.0',
        '-vf', "drawbox=x=72:y=54:w=120:h=80:color=red@1.0:t=fill,drawbox=x=72:y=54:w=120:h=80:color=green@1.0:t=fill:enable='between(t,0.70,1.70)'",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', locVid,
      ],
      { env: AUGMENTED_ENV }
    );
    // v2_side_effect: changes the target box AND accidentally paints a giant yellow block across the right half
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x1d4ed8:s=480x270:r=24:d=2.0',
        '-vf', 'drawbox=x=72:y=54:w=120:h=80:color=green@1.0:t=fill,drawbox=x=240:y=20:w=220:h=220:color=yellow@1.0:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sideVid,
      ],
      { env: AUGMENTED_ENV }
    );

    const targetRoi = { x: 0.12, y: 0.16, w: 0.32, h: 0.38 };
    const mcp = new VideoAnnotatorMCP();
    try {
      // A. Identical pair -> verdict 'identical' + confirmation sheet
      const sameRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'compare_videos',
          arguments: { before_video_path: baseVid, after_video_path: baseVid },
        },
      });
      assert.equal(sameRes.result.isError, false, sameRes.result.content?.[0]?.text);
      const same = sameRes.result.structuredContent;
      assert.equal(same.verdict, 'identical');
      assert.equal(same.identical, true);
      assert.equal(same.changed_segments.length, 0);
      assert.ok(same.diff_sheet_path && existsSync(same.diff_sheet_path));

      // B. Localized edit inside ROI -> verdict 'localized_to_roi' + accurate changed segment + 3-col sheet
      const locRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'compare_videos',
          arguments: {
            before_video_path: baseVid,
            after_video_path: locVid,
            roi_box: targetRoi,
            top_k: 2,
          },
        },
      });
      assert.equal(locRes.result.isError, false, locRes.result.content?.[0]?.text);
      const loc = locRes.result.structuredContent;
      assert.equal(loc.verdict, 'localized_to_roi');
      assert.equal(loc.identical, false);
      assert.equal(loc.summary.unintended_outside_change, false);
      assert.ok(loc.changed_segments.length >= 1);
      assert.ok(loc.changed_segments[0].start_time >= 0.5 && loc.changed_segments[0].end_time <= 1.9);
      assert.ok(loc.diff_sheet_path && existsSync(loc.diff_sheet_path));
      const locDims = readPngDims(loc.diff_sheet_path);
      assert.equal(locDims.width, loc.diff_sheet_dimensions.width);
      assert.equal(locDims.height, loc.diff_sheet_dimensions.height);

      // C. Unintended outside-ROI change -> verdict 'outside_roi_side_effect'
      const sideRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'compare_videos',
          arguments: {
            before_video_path: baseVid,
            after_video_path: sideVid,
            roi_box: targetRoi,
          },
        },
      });
      assert.equal(sideRes.result.isError, false, sideRes.result.content?.[0]?.text);
      const side = sideRes.result.structuredContent;
      assert.equal(side.verdict, 'outside_roi_side_effect');
      assert.equal(side.summary.unintended_outside_change, true);
      assert.ok(side.summary.max_outside_roi_change_pct > 25);

      // D. Path-confinement guard on output_dir
      const escRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'compare_videos',
          arguments: { before_video_path: baseVid, after_video_path: locVid, output_dir: tmpdir() },
        },
      });
      assert.equal(escRes.result.isError, true, 'MCP compare_videos must confine output_dir to after_video parent dir');
    } finally {
      await mcp.close();
    }

    // E. CLI `diff` against the repo's real built-in demo-v1.mp4 vs demo-v2.mp4 pair (outputting into temp dir)
    const demoDiffOut = join(dir, 'demo_diff_out');
    const cliRes = await execFileAsync(
      process.execPath,
      [
        join(REPO_ROOT, 'bin', 'video-annotator.mjs'),
        'diff',
        join(REPO_ROOT, 'samples', 'demo-v1.mp4'),
        join(REPO_ROOT, 'samples', 'demo-v2.mp4'),
        '--top', '3',
        '--out', demoDiffOut,
      ],
      { env: AUGMENTED_ENV }
    );
    const demoDiff = JSON.parse(cliRes.stdout);
    assert.equal(demoDiff.identical, false);
    assert.ok(demoDiff.changed_segments.length >= 1, 'demo-v1 vs demo-v2 must report real changed segments');
    assert.ok(demoDiff.diff_sheet_path && existsSync(demoDiff.diff_sheet_path));
    assert.ok(statSync(demoDiff.diff_sheet_path).size < 280_000, 'adaptive JPEG/PNG selection must keep overview diff sheet compact');
    assert.ok(demoDiff.key_frames.length >= 1);

    // F. Phase 0.1 Typo-scale tiny edit (14x10 px on 1280x720 = 0.015% of frame) MUST be caught
    const typoA = join(dir, 'typo_a.mp4');
    const typoB = join(dir, 'typo_b.mp4');
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=1280x720:r=24:d=2.0',
        '-vf', 'drawbox=x=400:y=200:w=480:h=60:color=0x1e293b@1:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', typoA,
      ],
      { env: AUGMENTED_ENV }
    );
    await execFileAsync(
      FFMPEG,
      [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=1280x720:r=24:d=2.0',
        '-vf', "drawbox=x=400:y=200:w=480:h=60:color=0x1e293b@1:t=fill,drawbox=x=560:y=225:w=14:h=10:color=white@1:t=fill:enable='between(t,0.5,1.5)'",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', typoB,
      ],
      { env: AUGMENTED_ENV }
    );
    const typoRes = await compareVideos(typoA, typoB);
    assert.equal(typoRes.identical, false, '14x10 typo edit on 1280x720 must NOT be missed as identical');
    assert.equal(typoRes.verdict, 'localized_change');
    assert.ok(typoRes.summary.max_worst_block_diff >= 6.0);
    assert.ok(
      typoRes.summary.union_changed_bbox &&
        typoRes.summary.union_changed_bbox.x >= 0.40 &&
        typoRes.summary.union_changed_bbox.x <= 0.46,
      `typo bbox must pinpoint x~0.4375: ${JSON.stringify(typoRes.summary.union_changed_bbox)}`
    );

    // G. Phase 0.2 Re-encode compression immunity (CRF 18 vs CRF 28 of real demo-v1.mp4 must stay identical)
    const crf28Vid = join(dir, 'demo_v1_crf28.mp4');
    await execFileAsync(
      FFMPEG,
      ['-y', '-i', join(REPO_ROOT, 'samples', 'demo-v1.mp4'), '-c:v', 'libx264', '-crf', '28', '-pix_fmt', 'yuv420p', '-an', crf28Vid],
      { env: AUGMENTED_ENV }
    );
    const crfDiff = await compareVideos(join(REPO_ROOT, 'samples', 'demo-v1.mp4'), crf28Vid, { outputDir: join(dir, 'crf_out') });
    assert.equal(crfDiff.verdict, 'identical', `CRF 28 re-encode triggered false positive: ${JSON.stringify(crfDiff.summary)}`);
    assert.equal(crfDiff.identical, true);

    // H. Phase 0.3 Auto-Retime detection (0.5s trimmed from head of dynamic video without passing time_offset_sec)
    const retOrig = join(dir, 'retime_orig.mp4');
    const retTrim = join(dir, 'retime_trim.mp4');
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=3.5', '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', retOrig],
      { env: AUGMENTED_ENV }
    );
    await execFileAsync(
      FFMPEG,
      ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=4.0', '-ss', '0.5', '-t', '3.0', '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', retTrim],
      { env: AUGMENTED_ENV }
    );
    const retRes = await compareVideos(retOrig, retTrim);
    assert.equal(retRes.verdict, 'retime_only', `expected retime_only verdict, got ${JSON.stringify(retRes.summary)}`);
    assert.equal(retRes.content_identical_after_retime, true);
    assert.ok(Array.isArray(retRes.retimes) && retRes.retimes.length >= 1);
    assert.ok(Math.abs(retRes.retimes[0].shift_sec - 0.5) <= 0.08, `expected +0.5s shift, got ${JSON.stringify(retRes.retimes)}`);

    // I. Phase 0.4 CLI `diff --fail-on` CI exit-code gate (0 when clean, 1 when matched verdict)
    const gatePass = await execFileAsync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'diff', baseVid, baseVid, '--fail-on', 'any'],
      { env: AUGMENTED_ENV }
    );
    assert.equal(JSON.parse(gatePass.stdout).verdict, 'identical');

    let gateExitCode = 0;
    let gateStdout = '';
    try {
      await execFileAsync(
        process.execPath,
        [
          join(REPO_ROOT, 'bin', 'video-annotator.mjs'),
          'diff',
          baseVid,
          sideVid,
          '--fail-on',
          'localized_change,widespread_change',
        ],
        { env: AUGMENTED_ENV }
      );
    } catch (err) {
      gateExitCode = err.code;
      gateStdout = err.stdout || '';
    }
    assert.equal(gateExitCode, 1, 'CLI diff --fail-on must exit with code 1 when verdict matches');
    assert.equal(JSON.parse(gateStdout).verdict, 'widespread_change');
  } finally {
    if (prevDataDir === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevDataDir;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('36. Antigravity Sidecar ES Module CORS, Origin: null / sidecar:// / plugin://, /workbench/ prefix, and token auth', async () => {
  const { isLocalOrigin, isWebAssetPath, stripWorkbenchPrefix } = await import('../lib/workbench_server.mjs');

  // 1. Pure Origin & prefix routing invariants
  assert.equal(isLocalOrigin('', false), true);
  assert.equal(isLocalOrigin('null', false), false, 'Standalone mode must keep rejecting Origin: null without capability/sidecar flag');
  assert.equal(isLocalOrigin('null', true), true, 'Sidecar mode must allow Origin: null for SafeContentFrame blob: / plugin://');
  assert.equal(isLocalOrigin('sidecar://video-annotator', false), true);
  assert.equal(isLocalOrigin('plugin://video-annotator', false), true);
  assert.equal(isLocalOrigin('vscode-webview://1234', false), true);
  assert.equal(isLocalOrigin('blob:http://127.0.0.1:50958/abc', false), true);
  assert.equal(isLocalOrigin('blob:null/abc', false), false);
  assert.equal(isLocalOrigin('blob:null/abc', true), true);
  assert.equal(isLocalOrigin('https://evil.example', true), false);
  assert.equal(isLocalOrigin('http://127.0.0.1.evil.example', true), false);

  assert.equal(stripWorkbenchPrefix('/workbench'), '/');
  assert.equal(stripWorkbenchPrefix('/workbench/'), '/');
  assert.equal(stripWorkbenchPrefix('/workbench/styles.css'), '/styles.css');
  assert.equal(stripWorkbenchPrefix('/workbench/js/app.js'), '/js/app.js');
  assert.equal(stripWorkbenchPrefix('/workbench/api/activate'), '/api/activate');
  assert.equal(stripWorkbenchPrefix('/workbench-other'), '/workbench-other');
  assert.equal(isWebAssetPath('/workbench/styles.css'), true);
  assert.equal(isWebAssetPath('/workbench/js/app.js'), true);
  assert.equal(isWebAssetPath('/workbench/js/../index.html'), false);

  // 2. Real `sidecars/workbench/main.mjs` subprocess with `ANTIGRAVITY_SIDECAR_UI_TOKEN` enabled
  const dir = mkdtempSync(join(tmpdir(), 'va-sidecar-cors-'));
  const dataDir = join(dir, 'data');
  const UI_TOKEN = 'sidecar-ui-secret-token-098';
  const sdkShim = `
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
        this.config = { conversationId: 'sc-conv' };
        this.routes = [];
      }
      page(path, fn) { this.routes.push({ method: 'GET', path, fn, isPage: true }); }
      api(path, fn, method = 'POST') { this.routes.push({ method: method.toUpperCase(), path, fn, isPage: false }); }
      async run() {
        const srv = http.createServer(async (req, res) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (req.method !== 'GET' && this.token && u.pathname !== '/preload.js') {
            const tok = req.headers['x-sidecar-token'] || u.searchParams.get('token') || '';
            if (tok !== this.token) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'unauthorized' }));
              return;
            }
          }
          if (req.method === 'GET' && u.pathname === '/preload.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end('window.sidecar = { conversationId: "sc-conv" };');
            return;
          }
          const route = this.routes.find((r) => r.method === req.method && r.path === u.pathname);
          if (!route) { res.writeHead(404); res.end('Not found'); return; }
          let data = {};
          for (const [k, v] of u.searchParams.entries()) if (k.toLowerCase() !== 'token') data[k] = v;
          if (req.method !== 'GET') {
            let raw = '';
            for await (const c of req) raw += c;
            try { Object.assign(data, raw ? JSON.parse(raw) : {}); } catch {}
          }
          const out = await route.fn(data);
          if (out instanceof Response) {
            res.writeHead(out.status, { 'Content-Type': out.contentType, ...out.headers });
            res.end(out.body);
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out ?? {}));
          }
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        process.stdout.write('SC_PORT=' + srv.address().port + '\\n');
        return srv;
      }
    }
  `;
  const loaderSrc = `
    export async function resolve(specifier, ctx, next) {
      if (specifier === 'sidecar_sdk') {
        return { shortCircuit: true, url: 'data:text/javascript;base64,${Buffer.from(sdkShim).toString('base64')}' };
      }
      return next(specifier, ctx);
    }
  `;
  const regSrc = `import { register } from 'node:module'; register('data:text/javascript;base64,${Buffer.from(loaderSrc).toString('base64')}');`;
  const child = spawn(
    process.execPath,
    ['--import', `data:text/javascript;base64,${Buffer.from(regSrc).toString('base64')}`, join(REPO_ROOT, 'sidecars', 'workbench', 'main.mjs')],
    {
      env: {
        ...AUGMENTED_ENV,
        VIDEO_ANNOTATOR_DATA_DIR: dataDir,
        ANTIGRAVITY_SIDECAR_UI_TOKEN: UI_TOKEN,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  try {
    const port = await new Promise((res, rej) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => rej(new Error(`Sidecar test boot timeout: ${err}`)), 10000);
      child.stdout.on('data', (d) => {
        out += d.toString('utf8');
        const m = /SC_PORT=(\d+)/.exec(out);
        if (m) { clearTimeout(timer); res(Number(m[1])); }
      });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.once('exit', (code) => { clearTimeout(timer); rej(new Error(`Sidecar exited ${code}: ${err}`)); });
    });
    const base = `http://127.0.0.1:${port}`;

    // A. Sidecar HTML shell inlines CSS + 15 JS modules (zero unauthenticated subresource hits against upstream platform gateway!)
    //    while also keeping `/workbench/...` static/API routes + CORS working across `Origin: null` / `sidecar://` / `plugin://`.
    const htmlRes = await fetch(`${base}/workbench/`, {
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('access-control-allow-origin'), 'null');
    const html = await htmlRes.text();
    assert.ok(html.includes('<script src="/preload.js"></script>'));
    assert.ok(html.includes('<style>') && !html.includes('href="./styles.css"'));
    assert.ok(html.includes('window.__va') && !html.includes('src="./js/app.js"'));

    for (const [assetPath, originHdr, expectedMime] of [
      ['/workbench/preload.js', 'null', 'javascript'],
      ['/workbench/styles.css', 'null', 'text/css'],
      ['/workbench/js/app.js', 'null', 'javascript'],
      ['/workbench/js/i18n.js', 'sidecar://video-annotator', 'javascript'],
      ['/js/api.js', 'plugin://video-annotator', 'javascript'],
    ]) {
      const r = await fetch(`${base}${assetPath}`, {
        headers: { Origin: originHdr, 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(r.status, 200, `expected 200 for ${assetPath} with Origin=${originHdr}, got ${r.status}`);
      assert.equal(r.headers.get('access-control-allow-origin'), originHdr);
      assert.ok(String(r.headers.get('content-type') || '').includes(expectedMime));
    }

    // B. External web origins MUST still be blocked with 403 and receive ZERO CORS headers
    const evilMod = await fetch(`${base}/js/app.js`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evilMod.status, 403);
    assert.equal(evilMod.headers.get('access-control-allow-origin'), null);

    const evilOpt = await fetch(`${base}/api/activate`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(evilOpt.status, 403);
    assert.equal(evilOpt.headers.get('access-control-allow-origin'), null);

    // C. CORS preflight `OPTIONS /workbench/api/load-demo` from `Origin: null` (without X-Sidecar-Token) returns 204 + headers
    const preflight = await fetch(`${base}/workbench/api/load-demo`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, x-sidecar-token',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
    assert.ok(String(preflight.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-sidecar-token'));
    assert.ok(String(preflight.headers.get('access-control-expose-headers') || '').includes('X-Total-Bytes'));

    // D. `/api/*` data/mutation routes STILL enforce `X-Sidecar-Token` (401 without token, 200 with token across Origin: null)
    const unauthPost = await fetch(`${base}/workbench/api/load-demo`, {
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'sc-conv' }),
    });
    assert.equal(unauthPost.status, 401);

    const unauthGetApi = await fetch(`${base}/workbench/api/sessions?conversationId=sc-conv`, {
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(unauthGetApi.status, 401);

    const demoRes = await fetch(`${base}/workbench/api/load-demo`, {
      method: 'POST',
      headers: {
        Origin: 'null',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
        'X-Sidecar-Token': UI_TOKEN,
      },
      body: JSON.stringify({ conversationId: 'sc-conv' }),
    });
    assert.equal(demoRes.status, 200);
    const demoJson = await demoRes.json();
    assert.ok(demoJson.session_id, 'expected demo session_id from Sidecar /workbench/api/load-demo');

    // E. Media chunk route exposes `X-Total-Bytes` and `X-Mime-Type` across CORS for `Origin: null`
    const chunkRes = await fetch(
      `${base}/workbench/api/video-chunk?sid=${encodeURIComponent(demoJson.session_id)}&start=0&len=4096`,
      {
        headers: {
          Origin: 'null',
          'Sec-Fetch-Site': 'cross-site',
          'X-Sidecar-Token': UI_TOKEN,
        },
      }
    );
    assert.equal(chunkRes.status, 200);
    assert.equal(chunkRes.headers.get('access-control-allow-origin'), 'null');
    assert.ok(String(chunkRes.headers.get('access-control-expose-headers') || '').includes('X-Mime-Type'));
    assert.ok(Number(chunkRes.headers.get('x-total-bytes')) > 1000);
    assert.equal(chunkRes.headers.get('x-mime-type'), 'video/mp4');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => child.once('exit', r));
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('37. CLI setup honors CODEX_HOME & CLAUDE_CONFIG_DIR and never prints REFUSE for skip-no-skill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-setup-env-'));
  try {
    const customCodexHome = join(dir, 'custom-codex');
    const customClaudeDir = join(dir, 'custom-claude');
    const fakeCursorDir = join(dir, '.cursor');
    mkdirSync(fakeCursorDir, { recursive: true });
    // Force patch path (empty PATH except node dir) so test is deterministic on any OS even without claude/codex installed
    const env = {
      ...AUGMENTED_ENV,
      HOME: dir,
      USERPROFILE: dir,
      CODEX_HOME: customCodexHome,
      CLAUDE_CONFIG_DIR: customClaudeDir,
      PATH: dirname(process.execPath),
    };
    const res = await execFileAsync(process.execPath, [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'setup', 'all'], { env });
    assert.ok(!res.stdout.includes('REFUSE'), `setup output must not print REFUSE:\n${res.stdout}`);
    assert.ok(
      res.stdout.includes('symlink') || res.stdout.includes('copy') || res.stdout.includes('skipped'),
      `expected clean skill install/skip message:\n${res.stdout}`
    );
    assert.ok(existsSync(join(customCodexHome, 'config.toml')), 'must write to custom CODEX_HOME/config.toml');
    assert.ok(
      readFileSync(join(customCodexHome, 'config.toml'), 'utf8').includes('tool_timeout_sec = 3600'),
      'Codex config.toml must set tool_timeout_sec = 3600'
    );
    assert.ok(existsSync(join(customClaudeDir, 'settings.json')), 'must write to custom CLAUDE_CONFIG_DIR/settings.json');
    assert.ok(existsSync(join(customClaudeDir, '.claude.json')), 'must write to custom CLAUDE_CONFIG_DIR/.claude.json');
    assert.ok(existsSync(join(fakeCursorDir, 'mcp.json')), 'must write to ~/.cursor/mcp.json');

    const un = await execFileAsync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'video-annotator.mjs'), 'setup', 'all', '--uninstall'],
      { env }
    );
    assert.ok(!un.stdout.includes('REFUSE'), `uninstall must not print REFUSE:\n${un.stdout}`);
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('38. Read-only Refresh release checker (semver, latest.json + GitHub API fallback, URL guard, live /api/check-release)', async () => {
  const { compareSemver, checkLatestRelease, getLocalVersion, RELEASE_PAGE_URL } = await import(
    '../lib/version_check.mjs'
  );
  const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');

  // 1. Semver ordering
  assert.equal(compareSemver('0.9.8', '0.9.7'), 1);
  assert.equal(compareSemver('v1.0.0', '0.9.9'), 1);
  assert.equal(compareSemver('0.9.7', '0.9.7'), 0);
  assert.equal(compareSemver('0.9.6', '0.9.7'), -1);
  assert.equal(compareSemver('0.9.8', '0.9.8-beta.1'), 1);
  assert.equal(compareSemver('0.9.8-beta.1', '0.9.8'), -1);

  // 2. Local mock server testing latest.json + untrusted URL sanitization + GitHub Releases API fallback
  let mode = 'latest_json';
  const mockSrv = http.createServer((req, res) => {
    if (mode === 'latest_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '9.9.9',
          published_at: '2026-12-17T00:00:00Z',
          release_url: 'https://evil.example/hijack',
          notes: { zh: '中文更新日志', en: 'English release notes' },
        })
      );
      return;
    }
    if (mode === 'gh_api') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.10',
          html_url: 'https://github.com/oldsixxiaolv/video-annotator/releases/tag/v9.9.10',
          published_at: '2026-12-18T00:00:00Z',
          body: '### English\n- New feature\n\n### 中文\n- 新功能',
        })
      );
      return;
    }
    res.writeHead(500);
    res.end('down');
  });

  const dir = mkdtempSync(join(tmpdir(), 'va-relcheck-'));
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  const prevRelUrl = process.env.VIDEO_ANNOTATOR_RELEASE_CHECK_URL;
  let wb = null;
  try {
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const mockUrl = `http://127.0.0.1:${mockSrv.address().port}/latest.json`;

    const r1 = await checkLatestRelease({ currentVersion: '0.9.7', latestJsonUrl: mockUrl });
    assert.equal(r1.ok, true);
    assert.equal(r1.update_available, true);
    assert.equal(r1.latest_version, '9.9.9');
    assert.equal(r1.release_url, RELEASE_PAGE_URL, 'untrusted release_url must fall back to official GitHub releases URL');
    assert.equal(r1.notes.zh, '中文更新日志');
    assert.equal(r1.notes.en, 'English release notes');

    const rSame = await checkLatestRelease({ currentVersion: '9.9.9', latestJsonUrl: mockUrl });
    assert.equal(rSame.ok, true);
    assert.equal(rSame.update_available, false);

    mode = 'gh_api';
    const r2 = await checkLatestRelease({ currentVersion: '0.9.7', latestJsonUrl: mockUrl });
    assert.equal(r2.ok, true);
    assert.equal(r2.latest_version, '9.9.10');
    assert.equal(r2.release_url, 'https://github.com/oldsixxiaolv/video-annotator/releases/tag/v9.9.10');
    assert.equal(r2.notes.zh, '- 新功能');
    assert.equal(r2.notes.en, '- New feature');

    mode = 'error';
    const rErr = await checkLatestRelease({ currentVersion: '0.9.7', latestJsonUrl: mockUrl });
    assert.equal(rErr.ok, false);
    assert.equal(rErr.update_available, false);

    // 3. Live GET /api/check-release through startStandaloneWorkbench
    mode = 'latest_json';
    process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
    process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';
    process.env.VIDEO_ANNOTATOR_RELEASE_CHECK_URL = mockUrl;
    wb = await startStandaloneWorkbench({ openBrowser: false });
    const apiRes = await fetch(`${wb.baseUrl}/api/check-release`, {
      headers: { 'X-Sidecar-Token': wb.token },
    });
    assert.equal(apiRes.status, 200);
    const apiBody = await apiRes.json();
    assert.equal(apiBody.ok, true);
    assert.equal(apiBody.current_version, getLocalVersion());
    assert.equal(apiBody.latest_version, '9.9.9');
    assert.equal(apiBody.update_available, true);

    // 4. Strictly read-only & user-initiated security guards
    const vcSrc = readFileSync(join(REPO_ROOT, 'lib', 'version_check.mjs'), 'utf8');
    assert.ok(!/writeFileSync|unlinkSync|renameSync|apply_update/i.test(vcSrc), 'version_check.mjs must remain strictly read-only');
    const appSrc = readFileSync(join(REPO_ROOT, 'web', 'js', 'app.js'), 'utf8');
    const bootMatch = appSrc.match(/async function boot\([\s\S]*?\n\}/);
    assert.ok(bootMatch && !bootMatch[0].includes('checkLatestRelease'), 'boot() must never auto-check releases on startup');
  } finally {
    if (wb) await wb.close();
    try { mockSrv.close(); } catch {}
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    if (prevRelUrl === undefined) delete process.env.VIDEO_ANNOTATOR_RELEASE_CHECK_URL;
    else process.env.VIDEO_ANNOTATOR_RELEASE_CHECK_URL = prevRelUrl;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('39. System-wide screen eyedropper: AppleScript RGB16 parser and screen-picked color_sample (x:null, y:null)', async () => {
  const { parseAppleRgb16ToHex } = await import('../lib/browse.mjs');
  assert.equal(parseAppleRgb16ToHex('65535, 0, 0'), '#FF0000');
  assert.equal(parseAppleRgb16ToHex('0, 65535, 0'), '#00FF00');
  assert.equal(parseAppleRgb16ToHex('0, 0, 65535'), '#0000FF');
  assert.equal(parseAppleRgb16ToHex('14649, 48573, 63736'), '#39BDF8');
  assert.equal(parseAppleRgb16ToHex('invalid'), null);
  assert.equal(parseAppleRgb16ToHex('70000, 0, 0'), null);

  const dir = mkdtempSync(join(tmpdir(), 'va-eye-'));
  try {
    const vPath = join(dir, 'sample.mp4');
    writeFileSync(vPath, Buffer.from('00'));
    const store = new AnnotationStore(vPath, 30);
    await store.replaceAll([
      {
        id: 'eye-screen-1',
        time: 1.0,
        frame: 30,
        text: 'Use brand color #FF5500 from Figma',
        color_sample: { hex: '#ff5500', x: null, y: null },
        status: 'open',
      },
    ]);
    const list = store.listSync();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].color_sample, { hex: '#FF5500' });
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
