/**
 * v1.1.0 Behavioral Regression Suite for Video Annotator.
 * Covers security confinement, cross-platform host delivery, CLI parsing & watch,
 * multi-host setup, MCP lean/null-coercion contracts, transcript parsing, and
 * browser playground shim invariants — pure Node.js 20+ ESM, zero dependencies.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { resolveAllowedRoots } from '../lib/browse.mjs';
import { findExecutable } from '../lib/cli_setup.mjs';
import { confineToParent, exportAnnotations } from '../lib/exporter.mjs';
import { AUGMENTED_ENV, canonicalRealpathSync, getInprocLockQueueSize, whichBin, withFileLock } from '../lib/fs_atomic.mjs';
import { renderHtmlReport } from '../lib/html_report.mjs';
import {
  deliverPromptToClaudeComposer,
  deliverPromptToCursorComposer,
  openCodexDeepLink,
  openSystemBrowser,
  resolveClaudeMacBundleIds,
  triggerCodexComposerReturn,
} from '../lib/host_delivery.mjs';
import { probeVideo } from '../lib/probe.mjs';
import { AnnotationStore } from '../lib/store.mjs';
import { extractLocalWhisperTranscript, parseSrtCues } from '../lib/transcript.mjs';
import { createWorkbenchCore } from '../lib/workbench_server.mjs';
import { resolveExposedTools, TOOLS, VideoAnnotatorMCP } from '../mcp_server/server.mjs';
import { COMMENT_MARKER, upsertPrComment } from '../scripts/github_action_diff.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const BIN_PATH = join(REPO_ROOT, 'bin', 'video-annotator.mjs');
const FFMPEG = whichBin('ffmpeg');

async function makeTinyMp4(outPath, { color = 'navy', duration = 1.2, withAudio = false } = {}) {
  assert.ok(FFMPEG, 'ffmpeg must be available for media regression tests');
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=${color}:size=320x180:rate=24:duration=${duration}`];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`);
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
  if (withAudio) args.push('-c:a', 'aac');
  args.push(outPath);
  await execFileAsync(FFMPEG, args, { env: AUGMENTED_ENV, timeout: 30000 });
  return outPath;
}

test('v1.1-1. host_delivery: PowerShell $fgPid safety, URL/host guards, IDE terminal isTerminal, and honest macOS untrusted status', () => {
  const deliverySrc = readFileSync(join(REPO_ROOT, 'lib', 'host_delivery.mjs'), 'utf8');

  // PowerShell automatic read-only $pid must NOT be assigned in triggerCodexComposerReturn
  assert.ok(!/\[uint32\]\$pid\b/i.test(deliverySrc), 'PowerShell script must use $fgPid instead of read-only $pid');
  assert.ok(deliverySrc.includes('$fgPid'), 'PowerShell script must assign foreground PID to $fgPid');

  // IDE integrated terminal delivery passes explicit isTerminal (!isDesktop)
  assert.match(deliverySrc, /isTerminal\s*:\s*!isDesktop/, 'deliverPromptToClaudeComposer must pass explicit isTerminal: !isDesktop');

  // macOS without Accessibility permission must report delivered: false honestly (not delivered: true)
  const untrustedBlock = deliverySrc.match(/if\s*\(!checkMacAccessibilityTrusted\(\)\)\s*\{[\s\S]*?\}/);
  assert.ok(untrustedBlock, 'expected checkMacAccessibilityTrusted guard in host_delivery.mjs');
  assert.match(untrustedBlock[0], /delivered\s*:\s*false/, 'untrusted macOS delivery must report delivered: false');

  // resolveClaudeMacBundleIds desktop vs terminal priority + custom bundle ID validation
  assert.equal(resolveClaudeMacBundleIds({ isDesktop: true, terminalApp: 'vscode' })[0], 'com.anthropic.claudefordesktop');
  assert.equal(resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: 'vscode' })[0], 'com.microsoft.VSCode');
  assert.equal(resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: 'cursor' })[0], 'com.todesktop.230313mzl4w4u92');
  assert.equal(resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: 'com.example.TermApp' })[0], 'com.example.TermApp');
  assert.ok(!resolveClaudeMacBundleIds({ isDesktop: false, terminalApp: 'bad;rm -rf /' }).includes('bad;rm -rf /'));

  // openCodexDeepLink & openSystemBrowser strict URL/loopback/injection guards
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  const prevDisableOs = process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION;
  delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
  process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION = '1';
  try {
    assert.equal(openCodexDeepLink(''), false);
    assert.equal(openCodexDeepLink('https://example.com/threads/1'), false);
    assert.equal(openCodexDeepLink('codex://evil-host/123'), false);
    assert.equal(openCodexDeepLink('codex://threads/abc\nrm -rf /'), false);

    assert.equal(openSystemBrowser('https://127.0.0.1:8080/'), false);
    assert.equal(openSystemBrowser('http://example.com:8080/'), false);
    assert.equal(openSystemBrowser('http://127.0.0.1:8080/?a=$(id)'), false);
    assert.equal(openSystemBrowser('javascript:alert(1)'), false);

    // Disabled OS automation skips cleanly across delivery helpers
    assert.equal(triggerCodexComposerReturn().skipped, true);
    const claudeSkipped = deliverPromptToClaudeComposer('Fix frame 12', { isDesktop: false, terminalApp: 'vscode' });
    assert.equal(claudeSkipped.delivered, false);
    assert.equal(claudeSkipped.skipped, true);
    const cursorEmpty = deliverPromptToCursorComposer('   ');
    assert.equal(cursorEmpty.delivered, false);
  } finally {
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    if (prevDisableOs === undefined) delete process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION;
    else process.env.VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION = prevDisableOs;
  }
});

test('v1.1-2. cli_setup: PATHEXT suffix guard, --json pure stdout, Claude hook surgical uninstall & native plugin timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-setup-'));
  const prevPath = process.env.PATH;
  const prevPathext = process.env.PATHEXT;
  try {
    // 1. findExecutable must not double-append PATHEXT when name already ends with extension (cross-platform!)
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const cmdFile = join(binDir, 'npx.cmd');
    writeFileSync(cmdFile, '@echo ok\r\n', 'utf8');
    assert.equal(
      findExecutable('npx.cmd', { platform: 'win32', pathEnv: binDir, pathExt: '.exe;.cmd;.bat' }),
      cmdFile,
      'findExecutable("npx.cmd") on win32 must match npx.cmd directly without appending .cmd again'
    );
    assert.equal(
      findExecutable('npx', { platform: 'win32', pathEnv: binDir, pathExt: '.exe;.cmd;.bat' }),
      cmdFile,
      'findExecutable("npx") on win32 must resolve npx.cmd via PATHEXT'
    );

    // Restore PATH before spawning node subprocesses
    process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;

    // 2. `setup claude --json` emits pure parseable JSON on stdout
    const claudeDir = join(dir, 'claude-cfg');
    mkdirSync(claudeDir, { recursive: true });
    const settingsFile = join(claudeDir, 'settings.json');
    // Pre-seed a co-located user hook inside the same UserPromptSubmit group
    writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  { type: 'command', command: 'echo user-own-hook' },
                  { type: 'command', command: 'node "/tmp/pre_invocation_hook.mjs"' },
                ],
              },
            ],
          },
          env: { USER_CUSTOM_VAR: 'keep-me' },
        },
        null,
        2
      ),
      'utf8'
    );

    const env = {
      ...AUGMENTED_ENV,
      HOME: dir,
      USERPROFILE: dir,
      CLAUDE_CONFIG_DIR: claudeDir,
      PATH: dirname(process.execPath),
    };

    const installRes = await execFileAsync(process.execPath, [BIN_PATH, 'setup', 'claude', '--json'], { env });
    const installJson = JSON.parse(installRes.stdout);
    assert.equal(installJson.ok, true, `setup claude --json must succeed: ${installRes.stdout}`);

    const afterInstall = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(afterInstall.env?.MCP_TOOL_TIMEOUT, '3600000');
    assert.equal(afterInstall.env?.USER_CUSTOM_VAR, 'keep-me');

    // 3. Uninstall removes ONLY Video Annotator hook entry + MCP_TOOL_TIMEOUT=3600000 while keeping user hook & env
    const uninstallRes = await execFileAsync(process.execPath, [BIN_PATH, 'setup', 'claude', '--uninstall', '--json'], { env });
    const uninstallJson = JSON.parse(uninstallRes.stdout);
    assert.equal(uninstallJson.ok, true);

    const afterUninstall = JSON.parse(readFileSync(settingsFile, 'utf8'));
    const allHookCmds = (afterUninstall.hooks?.UserPromptSubmit || []).flatMap((g) =>
      (g.hooks || []).map((h) => h.command)
    );
    assert.ok(allHookCmds.includes('echo user-own-hook'), `co-located user hook must survive uninstall: ${JSON.stringify(allHookCmds)}`);
    assert.ok(!allHookCmds.some((c) => c.includes('pre_invocation_hook.mjs') || c.includes('video-annotator hook')));
    assert.equal(afterUninstall.env?.MCP_TOOL_TIMEOUT, undefined, 'uninstall must clean default MCP_TOOL_TIMEOUT=3600000');
    assert.equal(afterUninstall.env?.USER_CUSTOM_VAR, 'keep-me');

    // 4. Even when native Claude plugin is registered, `setup claude` still ensures MCP_TOOL_TIMEOUT=3600000
    const pluginsDir = join(claudeDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(pluginsDir, 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'video-annotator@video-annotator': [{ version: '1.0.0' }] } }),
      'utf8'
    );
    const nativeRes = await execFileAsync(process.execPath, [BIN_PATH, 'setup', 'claude', '--json'], { env });
    assert.equal(JSON.parse(nativeRes.stdout).ok, true);
    const afterNative = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(afterNative.env?.MCP_TOOL_TIMEOUT, '3600000', 'native Claude plugin path must still set MCP_TOOL_TIMEOUT');
  } finally {
    process.env.PATH = prevPath;
    if (prevPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevPathext;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-3. CLI: negative --offset, status note with -v/-h, and watch exclusions/debounce/in-place reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-cli-'));
  const dataDir = join(dir, 'data');
  let watchChild = null;
  try {
    const v1 = await makeTinyMp4(join(dir, 'v1.mp4'), { color: 'navy', duration: 1.8 });
    const v2 = await makeTinyMp4(join(dir, 'v2.mp4'), { color: 'navy', duration: 1.8 });
    const env = { ...AUGMENTED_ENV, VIDEO_ANNOTATOR_DATA_DIR: dataDir, VIDEO_ANNOTATOR_NO_OPEN: '1' };

    // 1. Negative --offset -0.25 must parse as a number, not an unknown flag
    const diffRes = await execFileAsync(
      process.execPath,
      [BIN_PATH, 'diff', v1, v2, '--offset', '-0.25', '--no-auto-retime'],
      { env, timeout: 30000 }
    );
    const diffJson = JSON.parse(diffRes.stdout);
    assert.ok(diffJson.verdict, `diff --offset -0.25 must return valid JSON report: ${diffRes.stdout}`);

    // 2. `status` note containing `-v` and `-h` must NOT trigger global --version / --help
    const store = new AnnotationStore(v1, 24);
    await store.replaceAll([{ id: 'note-flag-test', time: 0.5, frame: 12, text: 'check flags', status: 'open' }]);
    const statusRes = await execFileAsync(
      process.execPath,
      [BIN_PATH, 'status', v1, 'note-flag-test', 'needs_review', 'Fixed', '-v', 'and', '-h', 'layout'],
      { env, timeout: 15000 }
    );
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.annotation.status, 'needs_review');
    assert.equal(statusJson.annotation.resolution_note, 'Fixed -v and -h layout');

    // 3. `watch`: ignores dotfiles, _annotated.mp4, <512B, skipped dirs; handles in-place same-file re-render without self-parenting
    const watchDir = join(dir, 'watch-out');
    mkdirSync(join(watchDir, 'node_modules'), { recursive: true });
    watchChild = spawn(process.execPath, [BIN_PATH, 'watch', watchDir, '--no-open', '--host', 'Claude'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let watchOut = '';
    watchChild.stdout.on('data', (d) => { watchOut += d.toString('utf8'); });
    for (let i = 0; i < 40 && !watchOut.includes('URL:'); i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(watchOut.includes('URL:'), `watch failed to boot: ${watchOut}`);

    // Drop excluded files first
    copyFileSync(v1, join(watchDir, '.hidden.mp4'));
    copyFileSync(v1, join(watchDir, 'clip_annotated.mp4'));
    copyFileSync(v1, join(watchDir, 'node_modules', 'ignored.mp4'));
    writeFileSync(join(watchDir, 'tiny.mp4'), Buffer.alloc(128));

    // Drop real render cut.mp4
    const cutPath = join(watchDir, 'cut.mp4');
    copyFileSync(v1, cutPath);
    for (let i = 0; i < 40 && !watchOut.includes('loaded cut.mp4'); i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(watchOut.includes('loaded cut.mp4'), `watch did not load cut.mp4: ${watchOut}`);
    assert.ok(!watchOut.includes('.hidden.mp4'), 'watch must ignore dotfiles');
    assert.ok(!watchOut.includes('clip_annotated.mp4'), 'watch must ignore _annotated.mp4 exports');
    assert.ok(!watchOut.includes('ignored.mp4'), 'watch must ignore node_modules/');
    assert.ok(!watchOut.includes('tiny.mp4'), 'watch must ignore <512B stub files');

    // Re-render cut.mp4 in-place with a different size -> must reload WITHOUT self-parenting!
    const v3 = await makeTinyMp4(join(dir, 'v3_diffsize.mp4'), { color: 'crimson', duration: 2.2 });
    const countBefore = (watchOut.match(/loaded cut\.mp4/g) || []).length;
    copyFileSync(v3, cutPath);
    for (let i = 0; i < 40 && (watchOut.match(/loaded cut\.mp4/g) || []).length <= countBefore; i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok((watchOut.match(/loaded cut\.mp4/g) || []).length > countBefore, `in-place re-render did not reload: ${watchOut}`);
    assert.ok(!watchOut.includes('A/B parent: cut.mp4'), `in-place re-render must NEVER self-parent: ${watchOut}`);

    // Graceful shutdown on SIGTERM (POSIX)
    const exitCode = await new Promise((resolveExit) => {
      watchChild.once('close', (code) => resolveExit(code));
      watchChild.kill(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM');
    });
    watchChild = null;
    if (process.platform !== 'win32') {
      assert.equal(exitCode, 0, `watch must exit 0 on SIGTERM, got ${exitCode}`);
    }
  } finally {
    if (watchChild) {
      try { watchChild.kill('SIGKILL'); } catch {}
    }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-4. browse & exporter: workspaceUris forbidden-segment check and confineToParent symlink-escape & nested subdir guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-sec-'));
  try {
    // 1. workspaceUris containing forbidden segments (.ssh / node_modules) must be excluded by resolveAllowedRoots
    const okWs = join(dir, 'my-project');
    const sshWs = join(dir, '.ssh');
    const nmWs = join(dir, 'proj', 'node_modules');
    mkdirSync(okWs, { recursive: true });
    mkdirSync(sshWs, { recursive: true });
    mkdirSync(nmWs, { recursive: true });

    const roots = resolveAllowedRoots([
      pathToFileURL(okWs).href,
      pathToFileURL(sshWs).href,
      pathToFileURL(nmWs).href,
    ]);
    const rootPaths = new Set(roots.map((r) => r.path));
    assert.ok(rootPaths.has(canonicalRealpathSync(okWs)), 'valid workspace must be allowed');
    assert.ok(!rootPaths.has(canonicalRealpathSync(sshWs)), 'forbidden .ssh workspaceUri must be rejected');
    assert.ok(!rootPaths.has(canonicalRealpathSync(nmWs)), 'forbidden node_modules workspaceUri must be rejected');

    // 2. confineToParent allows nested non-existent subdirs inside baseDir (including via symlinked base like macOS /tmp)
    const baseDir = join(dir, 'exports');
    const outsideDir = join(dir, 'outside');
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const nestedOk = confineToParent(join(baseDir, 'new-sub', 'deep', 'notes.md'), baseDir);
    assert.equal(nestedOk, join(canonicalRealpathSync(baseDir), 'new-sub', 'deep', 'notes.md'));

    // Reject ../ traversal
    assert.throws(() => confineToParent(join(baseDir, '..', 'outside', 'escape.md'), baseDir), /confined|escap|outside/i);

    // Reject symlinked intermediate directory escaping baseDir (skip only if OS denies symlink creation)
    const linkOut = join(baseDir, 'link_out');
    let linked = false;
    try {
      symlinkSync(outsideDir, linkOut, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {}
    if (linked) {
      assert.throws(
        () => confineToParent(join(linkOut, 'nonexistent_sub', 'escape.md'), baseDir),
        /symbolic link|symlink|confined|escap|outside/i
      );
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-5. fs_atomic withFileLock queue cleanup & transcript SRT/VTT/Whisper edge cases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-lock-tr-'));
  try {
    // 1. withFileLock: verifies INPROC_QUEUES tail identity cleanup + serialization + error recovery
    const fsAtomicSrc = readFileSync(join(REPO_ROOT, 'lib', 'fs_atomic.mjs'), 'utf8');
    assert.match(fsAtomicSrc, /INPROC_QUEUES\.get\(absLock\)\s*===\s*tail/, 'withFileLock must compare INPROC_QUEUES entry against tail');

    const order = [];
    const lockPath = join(dir, 'serial.lock');
    await Promise.all([
      withFileLock(lockPath, async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 25));
        order.push('a-end');
      }),
      withFileLock(lockPath, async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
    assert.equal(existsSync(lockPath), false, 'lockfile must be unlinked after release');

    // Throwing inside lock must still release lock for next caller and leave zero leaked queue entries
    await assert.rejects(() => withFileLock(lockPath, async () => { throw new Error('boom'); }), /boom/);
    const afterErr = await withFileLock(lockPath, async () => 'recovered');
    assert.equal(afterErr, 'recovered');
    assert.equal(getInprocLockQueueSize(), 0, 'INPROC_QUEUES must clean up all completed lock keys');

    // 2. parseSrtCues: CRLF, WebVTT settings, ASS/HTML tag stripping, time window, maxCues
    const rawVtt =
      'WEBVTT\r\n\r\n' +
      '00:00.500 --> 00:01.500 align:start position:10%\r\n' +
      '{\\an8}<i>Hello</i> <b>world</b>\r\n\r\n' +
      'not-a-valid-cue-block\r\n\r\n' +
      '2\r\n00:00:02,000 --> 00:00:03,250\r\nSecond cue\r\n\r\n' +
      '3\r\n00:00:05,000 --> 00:00:06,000\r\nThird cue\r\n';
    const allCues = parseSrtCues(rawVtt);
    assert.equal(allCues.length, 3);
    assert.deepEqual(allCues[0], { start: 0.5, end: 1.5, text: 'Hello world' });
    const windowed = parseSrtCues(rawVtt, { startSec: 1.8, endSec: 4.0, maxCues: 1 });
    assert.deepEqual(windowed, [{ start: 2, end: 3.25, text: 'Second cue' }]);

    // 3. extractLocalWhisperTranscript deterministic guards & startSec offset shift
    const vid = await makeTinyMp4(join(dir, 'aud.mp4'), { color: 'navy', duration: 2.0, withAudio: true });
    assert.equal((await extractLocalWhisperTranscript(vid, { hasAudio: false })).reason, 'no_audio_stream');

    const prevModel = process.env.VIDEO_ANNOTATOR_WHISPER_MODEL;
    const prevBin = process.env.VIDEO_ANNOTATOR_WHISPER_BIN;
    delete process.env.VIDEO_ANNOTATOR_WHISPER_MODEL;
    delete process.env.VIDEO_ANNOTATOR_WHISPER_BIN;
    try {
      assert.equal((await extractLocalWhisperTranscript(vid, { hasAudio: true })).reason, 'model_not_configured');
      assert.equal(
        (await extractLocalWhisperTranscript(vid, { hasAudio: true, whisperModelPath: join(dir, 'missing.bin') })).reason,
        'model_file_not_found'
      );

      const mockModel = join(dir, 'ggml-tiny.bin');
      writeFileSync(mockModel, 'weights');
      assert.equal(
        (
          await extractLocalWhisperTranscript(vid, {
            hasAudio: true,
            whisperModelPath: mockModel,
            whisperBinPath: join(dir, 'definitely-missing-whisper-bin'),
          })
        ).reason,
        'whisper_cli_not_found'
      );

      // Cross-platform mock whisper-cli verifying offsetSec timestamp shifting
      const mockJs = join(dir, 'mock_whisper.mjs');
      writeFileSync(
        mockJs,
        `import { writeFileSync } from 'node:fs';\n` +
          `const args = process.argv.slice(2);\n` +
          `const ofIdx = args.indexOf('-of');\n` +
          `if (ofIdx !== -1 && args[ofIdx + 1]) {\n` +
          `  writeFileSync(args[ofIdx + 1] + '.srt', '1\\n00:00:00,250 --> 00:00:00,750\\nShifted cue\\n');\n` +
          `}\n`,
        'utf8'
      );
      let mockBin;
      if (process.platform === 'win32') {
        mockBin = join(dir, 'mock-whisper.cmd');
        writeFileSync(mockBin, `@"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
      } else {
        mockBin = join(dir, 'mock-whisper');
        writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, 'utf8');
        chmodSync(mockBin, 0o755);
      }
      const tr = await extractLocalWhisperTranscript(vid, {
        hasAudio: true,
        startSec: 1.0,
        endSec: 1.9,
        whisperModelPath: mockModel,
        whisperBinPath: mockBin,
      });
      assert.equal(tr.available, true, `mock whisper failed: ${JSON.stringify(tr)}`);
      assert.deepEqual(tr.cues, [{ start: 1.25, end: 1.75, text: 'Shifted cue' }]);
    } finally {
      if (prevModel === undefined) delete process.env.VIDEO_ANNOTATOR_WHISPER_MODEL;
      else process.env.VIDEO_ANNOTATOR_WHISPER_MODEL = prevModel;
      if (prevBin === undefined) delete process.env.VIDEO_ANNOTATOR_WHISPER_BIN;
      else process.env.VIDEO_ANNOTATOR_WHISPER_BIN = prevBin;
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-6. MCP server: lean next_action, env typo fallback, null optional args, and updates: []', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-mcp-'));
  const dataDir = join(dir, 'data');
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  const prevTools = process.env.VIDEO_ANNOTATOR_MCP_TOOLS;
  const prevMode = process.env.VIDEO_ANNOTATOR_MODE;
  const prevNoOpen = process.env.VIDEO_ANNOTATOR_NO_OPEN;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  process.env.VIDEO_ANNOTATOR_MODE = 'standalone';
  process.env.VIDEO_ANNOTATOR_NO_OPEN = '1';

  const mcp = new VideoAnnotatorMCP();
  try {
    // 1. Typo in VIDEO_ANNOTATOR_MCP_TOOLS must fallback to full TOOLS (never expose 0 tools)
    const fallbackTools = resolveExposedTools('not_a_real_tool_typo');
    assert.equal(fallbackTools.length, TOOLS.length, 'typo in VIDEO_ANNOTATOR_MCP_TOOLS must fall back to full TOOLS');

    const leanTools = resolveExposedTools('lean');
    assert.equal(leanTools.length, 5);
    assert.ok(!leanTools.some((t) => t.name === 'extract_annotation_frames'));

    // 2. Lean mode next_action must NOT instruct calling unexposed extract_annotation_frames
    const vid = await makeTinyMp4(join(dir, 'mcp_clip.mp4'), { color: 'navy', duration: 1.5 });
    const store = new AnnotationStore(vid, 24);
    await store.replaceAll([{ id: 'm1', time: 0.5, frame: 12, text: 'Adjust badge', status: 'open' }]);

    process.env.VIDEO_ANNOTATOR_MCP_TOOLS = 'lean';
    const openLean = await mcp.callTool('open_video_annotator', {
      video_path: vid,
      open_browser: false,
      wait_for_submit: false,
    });
    if (typeof openLean.next_action === 'string') {
      assert.ok(
        !openLean.next_action.includes('extract_annotation_frames'),
        `lean mode open_video_annotator next_action must not reference hidden extract_annotation_frames: ${openLean.next_action}`
      );
    }

    // 3. null optional numeric args must NOT coerce to Number(null) === 0
    process.env.VIDEO_ANNOTATOR_MCP_TOOLS = 'all';
    const inspected = await mcp.callTool('inspect_video_frames', {
      video_path: vid,
      count: null,
      start_sec: null,
      end_sec: null,
      max_width: null,
    });
    assert.ok(
      Array.isArray(inspected.tiles) && inspected.tiles.length >= 2 && inspected.window?.end_sec > 0.5,
      `null optional args must fall back to defaults instead of collapsing to 0: ${JSON.stringify(inspected)}`
    );
    assert.ok(inspected.contact_sheet_path && existsSync(inspected.contact_sheet_path));

    // 4. update_annotation_status with updates: [] + annotation_id returns single-item shape (not batch shape)
    const updRes = await mcp.callTool('update_annotation_status', {
      video_path: vid,
      annotation_id: 'm1',
      status: 'needs_review',
      resolution_note: 'Updated badge',
      updates: [],
    });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.annotation?.id, 'm1', `empty updates: [] with annotation_id must return single annotation shape: ${JSON.stringify(updRes)}`);
  } finally {
    await mcp.close();
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    if (prevTools === undefined) delete process.env.VIDEO_ANNOTATOR_MCP_TOOLS;
    else process.env.VIDEO_ANNOTATOR_MCP_TOOLS = prevTools;
    if (prevMode === undefined) delete process.env.VIDEO_ANNOTATOR_MODE;
    else process.env.VIDEO_ANNOTATOR_MODE = prevMode;
    if (prevNoOpen === undefined) delete process.env.VIDEO_ANNOTATOR_NO_OPEN;
    else process.env.VIDEO_ANNOTATOR_NO_OPEN = prevNoOpen;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-7. docs/playground/playground-shim.js: fmtTc/fmtSrt rollover, no fake silent LUFS, unique pasted ref filenames', async () => {
  const shimSrc = readFileSync(join(REPO_ROOT, 'docs', 'playground', 'playground-shim.js'), 'utf8');
  const downloads = [];
  const blobUrls = new Map();
  let blobSeq = 0;

  const FakeURL = class extends URL {};
  FakeURL.createObjectURL = (obj) => {
    blobSeq += 1;
    const u = `blob:playground-test/${blobSeq}`;
    blobUrls.set(u, obj);
    return u;
  };
  FakeURL.revokeObjectURL = (u) => {
    blobUrls.delete(u);
  };

  const sandboxWindow = {
    location: { href: 'https://example.test/video-annotator/playground/index.html', search: '' },
    parent: null,
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener: () => {},
    fetch: async () => new Response('not-mocked', { status: 404 }),
  };
  sandboxWindow.parent = sandboxWindow;

  const sandboxDocument = {
    body: { appendChild: () => {} },
    createElement(tag) {
      if (tag === 'video') {
        const v = {
          muted: false,
          playsInline: false,
          preload: '',
          videoWidth: 1280,
          videoHeight: 720,
          duration: 3.0,
          // Simulate Chromium on a silent MP4: property exists as number 0!
          webkitAudioDecodedByteCount: 0,
          audioTracks: [],
          onloadedmetadata: null,
          onloadeddata: null,
          onerror: null,
          pause() {},
          load() {},
          removeAttribute() {},
        };
        Object.defineProperty(v, 'src', {
          set() {
            queueMicrotask(() => {
              if (v.preload === 'metadata') v.onloadedmetadata?.();
              else v.onerror?.();
            });
          },
          get() { return ''; },
        });
        return v;
      }
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(160 * 90 * 4) }),
          }),
        };
      }
      if (tag === 'a') {
        const a = { href: '', download: '', remove() {} };
        a.click = () => {
          downloads.push({ filename: a.download, blob: blobUrls.get(a.href) });
        };
        return a;
      }
      return { style: {}, remove() {} };
    },
  };

  const ctx = vm.createContext({
    window: sandboxWindow,
    document: sandboxDocument,
    navigator: sandboxWindow.navigator,
    localStorage: { setItem() {}, getItem: () => null },
    URL: FakeURL,
    URLSearchParams,
    Response,
    Request,
    Blob,
    Uint8Array,
    Uint8ClampedArray,
    structuredClone,
    atob,
    btoa,
    setTimeout: (fn, ms) => (ms > 1000 ? 0 : setTimeout(fn, ms)),
    clearTimeout,
  });
  vm.runInContext(shimSrc, ctx, { filename: 'docs/playground/playground-shim.js' });

  // 1. GET /api/session-annotations must expose top-level `annotations`
  const saveRes = await sandboxWindow.fetch('/api/session-annotations', {
    method: 'POST',
    body: JSON.stringify({
      sid: 'demo-v2',
      annotations: [{ id: 'rollover-1', time: 1.9999, frame: 60, text: 'Boundary frame', status: 'open' }],
    }),
  });
  assert.equal(saveRes.status, 200);

  const getRes = await sandboxWindow.fetch('/api/session-annotations?sid=demo-v2');
  const getJson = await getRes.json();
  assert.ok(Array.isArray(getJson.annotations) && getJson.annotations.length === 1, 'GET /api/session-annotations must return top-level annotations');

  // 2. fmtTc / fmtSrt rollover: 1.9999s must format as 00:02.000 / 00:00:02,000 (never .1000 or ,1000)
  for (const format of ['markdown', 'srt', 'html']) {
    const expRes = await sandboxWindow.fetch('/api/export', {
      method: 'POST',
      body: JSON.stringify({ sid: 'demo-v2', format }),
    });
    assert.equal(expRes.status, 200, `playground /api/export format=${format} must return 200`);
  }
  assert.equal(downloads.length, 3);
  const mdText = await downloads[0].blob.text();
  const srtText = await downloads[1].blob.text();
  const htmlDownload = downloads[2];
  const htmlText = await htmlDownload.blob.text();
  assert.ok(mdText.includes('00:02.000') && !mdText.includes('.1000'), `markdown rollover failed: ${mdText}`);
  assert.ok(srtText.includes('00:00:02,000') && !srtText.includes(',1000'), `srt rollover failed: ${srtText}`);
  assert.ok(htmlDownload.filename.endsWith('.review.html'), `expected .review.html filename, got ${htmlDownload.filename}`);
  assert.ok(htmlText.startsWith('<!DOCTYPE html>'), 'playground HTML report must start with <!DOCTYPE html>');
  assert.ok(htmlText.includes('Content-Security-Policy') && htmlText.includes('Boundary frame'), 'playground HTML report must include CSP and note text');
  const pgInlineScript = htmlText.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(pgInlineScript, 'playground HTML report must contain inline script');
  new vm.Script(pgInlineScript[1], { filename: 'playground.review.html#inline' });

  // 3. Silent local video upload must NOT fabricate -16.0 LUFS in Auto-QC
  const silentFile = { name: 'silent_clip.mp4', size: 4096, lastModified: Date.now(), arrayBuffer: async () => new ArrayBuffer(0) };
  const virtualPath = await sandboxWindow.__VA_HANDLE_BROWSER_DROP__(silentFile);
  const actRes = await sandboxWindow.fetch('/api/activate', {
    method: 'POST',
    body: JSON.stringify({ video_path: virtualPath }),
  });
  const actJson = await actRes.json();
  const qcRes = await sandboxWindow.fetch('/api/qc', {
    method: 'POST',
    body: JSON.stringify({ sid: actJson.session_id }),
  });
  const qcJson = await qcRes.json();
  assert.notEqual(qcJson.summary?.loudness_lufs, -16.0, `silent local video must not fabricate -16.0 LUFS: ${JSON.stringify(qcJson.summary)}`);

  // 4. Two pasted screenshots named `image.png` must get unique filenames and not overwrite each other
  const png1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const png2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const up1 = await (
    await sandboxWindow.fetch('/api/upload-ref-image', {
      method: 'POST',
      body: JSON.stringify({ sid: 'demo-v2', filename: 'image.png', data_url: png1 }),
    })
  ).json();
  const up2 = await (
    await sandboxWindow.fetch('/api/upload-ref-image', {
      method: 'POST',
      body: JSON.stringify({ sid: 'demo-v2', filename: 'image.png', data_url: png2 }),
    })
  ).json();
  assert.notEqual(up1.ref_image, up2.ref_image, 'two pasted image.png ref images must receive unique filenames');
  const fetch1 = await sandboxWindow.fetch(`/api/ref-image?sid=demo-v2&file=${encodeURIComponent(up1.ref_image)}`);
  const fetch2 = await sandboxWindow.fetch(`/api/ref-image?sid=demo-v2&file=${encodeURIComponent(up2.ref_image)}`);
  assert.equal(fetch1.status, 200);
  assert.equal(fetch2.status, 200);
  assert.notDeepEqual(
    Buffer.from(await fetch1.arrayBuffer()),
    Buffer.from(await fetch2.arrayBuffer()),
    'second pasted image.png must not overwrite first ref image bytes'
  );
});

test('v1.1-8. HTML review report: XSS escaping, CSP, vm.Script compile, exporter & CLI export --format html', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-html-'));
  const dataDir = join(dir, 'data');
  try {
    const xssNote = '<script>alert(1)</script><img src=x onerror=alert(2)>\u2028\u2029"quoted"';
    const html = renderHtmlReport(
      { path: '/tmp/</script><script>x.mp4', name: 'evil"name<script>.mp4', width: 1280, height: 720, fps: 30, duration: 3, total_frames: 90 },
      [
        {
          id: 'xss-1',
          time: 1.0,
          frame: 30,
          status: 'open',
          tag: '<b>tag</b>',
          text: xssNote,
          resolution_note: '<svg onload=alert(3)>',
          box: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
          target_box: { x: 0.2, y: 0.2, w: 0.3, h: 0.2 },
          arrow: { x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5 },
          color_sample: { hex: 'red;background:url(javascript:alert(1))' },
          ref_image: 'javascript:alert(1)',
        },
        {
          id: 'valid-1',
          time: 1.5,
          frame: 45,
          status: 'resolved',
          text: 'Valid color',
          color_sample: { hex: '#38bdf8' },
        },
      ],
      {
        generatedAt: '2026-01-01T00:00:00Z',
        extractedFrames: [
          {
            annotation_id: 'xss-1',
            image_data_uri: 'javascript:alert(1)',
            crop_data_uri: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            filmstrip_data_uri: 'data:text/html;base64,PHNjcmlwdD4=',
            diff_data_uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          },
        ],
      }
    );

    // CSP + strict XSS escaping
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*img-src data:/i);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'raw <script> must be escaped');
    assert.ok(!html.includes('<img src=x onerror=alert(2)>'), 'raw onerror <img> must be escaped');
    assert.ok(!html.includes('<svg onload=alert(3)>'), 'raw <svg onload> must be escaped');
    assert.ok(!html.includes('src="javascript:'), 'javascript: image URI must be dropped');
    assert.ok(!html.includes('data:image/svg+xml'), 'SVG data URI must be rejected');
    assert.ok(!html.includes('data:text/html'), 'HTML data URI must be rejected');
    assert.ok(!html.includes('background:red;background:url'), 'invalid hex color must be rejected');
    assert.ok(html.includes('background:#38BDF8'), 'valid #RRGGBB hex swatch must render');
    assert.ok(html.includes('data:image/png;base64,'), 'valid raster PNG data URI must be kept');

    // Embedded JSON payload escapes U+2028/U+2029 and </script> and parses cleanly
    const dataMatch = html.match(/<script type="application\/json" id="va-report-data">([\s\S]*?)<\/script>/);
    assert.ok(dataMatch, 'expected embedded va-report-data JSON script');
    assert.ok(!dataMatch[1].includes('\u2028') && !dataMatch[1].includes('\u2029'), 'JSON payload must escape U+2028 and U+2029');
    assert.ok(!dataMatch[1].includes('</script'), 'JSON payload must escape </script');
    const parsedData = JSON.parse(dataMatch[1]);
    assert.equal(parsedData.items.length, 2);

    // Inline script compiles cleanly in vm.Script
    const jsMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(jsMatch, 'expected inline JS script');
    new vm.Script(jsMatch[1], { filename: 'report.review.html#inline' });

    // exportAnnotations(..., 'html') produces valid .review.html with embedded frames on demo-v2.mp4
    const demoCopy = join(dir, 'demo-v2.mp4');
    copyFileSync(join(REPO_ROOT, 'samples', 'demo-v2.mp4'), demoCopy);
    const meta = await probeVideo(demoCopy);
    const anns = [
      { id: 'r1', time: 1.0, frame: 30, text: 'Check badge alignment', status: 'open', box: { x: 0.1, y: 0.1, w: 0.3, h: 0.12 } },
    ];
    const expRes = await exportAnnotations(meta, anns, 'html', { outputPath: join(dir, 'out.review.html') });
    assert.equal(expRes.format, 'html');
    assert.ok(existsSync(expRes.output_path));
    if (FFMPEG) assert.ok(expRes.embedded_frames >= 1, `expected embedded frame(s), got ${JSON.stringify(expRes)}`);
    const expHtml = readFileSync(expRes.output_path, 'utf8');
    assert.ok(expHtml.startsWith('<!DOCTYPE html>') && expHtml.includes('Check badge alignment'));

    // CLI `export --format html` succeeds
    const env = { ...AUGMENTED_ENV, VIDEO_ANNOTATOR_DATA_DIR: dataDir, VIDEO_ANNOTATOR_NO_OPEN: '1' };
    const store = new AnnotationStore(demoCopy, meta.fps || 30);
    await store.replaceAll(anns);
    const cliOut = join(dir, 'cli.review.html');
    const cliRes = await execFileAsync(process.execPath, [BIN_PATH, 'export', demoCopy, '--format', 'html', '--out', cliOut], {
      env,
      timeout: 30000,
    });
    const cliJson = JSON.parse(cliRes.stdout);
    assert.equal(cliJson.format, 'html');
    assert.equal(cliJson.output_path, cliOut);
    assert.ok(existsSync(cliOut));
    assert.ok(readFileSync(cliOut, 'utf8').includes('data:image/'));
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-9. GitHub Action diff runner: demo-v1 vs demo-v2 verdict, fail-on exit codes, outputs & PR comment dedupe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-gha-'));
  try {
    const v1 = join(REPO_ROOT, 'samples', 'demo-v1.mp4');
    const v2 = join(REPO_ROOT, 'samples', 'demo-v2.mp4');
    const actionScript = join(REPO_ROOT, 'scripts', 'github_action_diff.mjs');

    // 1. Default fail-on matches `localized_change` -> non-zero exit + summary + outputs + marker
    const summary1 = join(dir, 'summary1.md');
    const output1 = join(dir, 'output1.txt');
    const outDir1 = join(dir, 'out1');
    let exit1 = 0;
    try {
      await execFileAsync(
        process.execPath,
        [actionScript, '--before', v1, '--after', v2, '--out', outDir1, '--comment-pr', 'false'],
        { env: { ...AUGMENTED_ENV, GITHUB_STEP_SUMMARY: summary1, GITHUB_OUTPUT: output1 }, timeout: 30000 }
      );
    } catch (err) {
      exit1 = err.code ?? 1;
    }
    assert.notEqual(exit1, 0, 'fail-on matching localized_change must exit non-zero');
    const out1Text = readFileSync(output1, 'utf8');
    const sum1Text = readFileSync(summary1, 'utf8');
    assert.match(out1Text, /^verdict=localized_change$/m, `expected verdict=localized_change in GITHUB_OUTPUT:\n${out1Text}`);
    assert.ok(sum1Text.includes(COMMENT_MARKER), 'summary must contain deduplicated PR comment marker');
    assert.equal(COMMENT_MARKER, '<!-- video-annotator-diff-comment -->');

    // 2. fail-on=none -> zero exit
    const summary2 = join(dir, 'summary2.md');
    const output2 = join(dir, 'output2.txt');
    const outDir2 = join(dir, 'out2');
    await execFileAsync(
      process.execPath,
      [actionScript, '--before', v1, '--after', v2, '--fail-on', 'none', '--out', outDir2, '--comment-pr', 'false'],
      { env: { ...AUGMENTED_ENV, GITHUB_STEP_SUMMARY: summary2, GITHUB_OUTPUT: output2 }, timeout: 30000 }
    );
    assert.match(readFileSync(output2, 'utf8'), /^verdict=localized_change$/m);

    // 3. upsertPrComment creates when marker absent, PATCH-updates when marker already present
    const calls = [];
    const created = await upsertPrComment({
      token: 'tok',
      repo: 'o/r',
      prNumber: 7,
      body: `${COMMENT_MARKER}\nrun 1`,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, method: init.method || 'GET', body: init.body });
        if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify([{ id: 1, body: 'other' }]), { status: 200 });
        return new Response(JSON.stringify({ id: 42, html_url: 'https://example.test/c/42' }), { status: 201 });
      },
    });
    assert.equal(created.action, 'created');
    assert.equal(calls.at(-1).method, 'POST');

    const updated = await upsertPrComment({
      token: 'tok',
      repo: 'o/r',
      prNumber: 7,
      body: `${COMMENT_MARKER}\nrun 2`,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, method: init.method || 'GET', body: init.body });
        if ((init.method || 'GET') === 'GET') {
          return new Response(JSON.stringify([{ id: 42, body: `${COMMENT_MARKER}\nrun 1` }]), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 42, html_url: 'https://example.test/c/42' }), { status: 200 });
      },
    });
    assert.equal(updated.action, 'updated');
    assert.equal(calls.at(-1).method, 'PATCH');
    assert.match(calls.at(-1).url, /\/issues\/comments\/42$/);
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('v1.1-10. workbench_server: /api/export handler accepts format="html"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-v11-wb-html-'));
  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = join(dir, 'data');
  try {
    const vid = join(dir, 'wb_demo.mp4');
    copyFileSync(join(REPO_ROOT, 'samples', 'demo-v2.mp4'), vid);
    const meta = await probeVideo(vid);
    const store = new AnnotationStore(vid, meta.fps || 30);
    await store.replaceAll([{ id: 'wb1', time: 0.5, frame: 15, text: 'Workbench HTML export', status: 'open' }]);

    const core = createWorkbenchCore({ standaloneMode: true });
    const activated = await core.handlers.activate({ video_path: vid });
    assert.equal(activated.ok, true);
    const res = await core.handlers.exportAnnotations({ sid: activated.session_id, format: 'html' });
    assert.equal(res.ok, true, `workbench exportAnnotations(html) must succeed: ${JSON.stringify(res)}`);
    assert.equal(res.format, 'html');
    assert.ok(res.output_path.endsWith('.review.html') && existsSync(res.output_path));
    assert.ok(readFileSync(res.output_path, 'utf8').includes('Workbench HTML export'));
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
