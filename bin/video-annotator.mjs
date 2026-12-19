#!/usr/bin/env node
/**
 * video-annotator — standalone workbench, stdio MCP server, and Claude/Codex setup.
 * Pure Node.js 20+ ESM. No external dependencies.
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  watch as fsWatch,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cmdSetup, fail } from '../lib/cli_setup.mjs';
import { canonicalRealpathSync, safeRegularFileStat } from '../lib/fs_atomic.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER_MJS = join(REPO_ROOT, 'mcp_server', 'server.mjs');
const HOOK_MJS = join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs');
const SKILL_SRC = join(REPO_ROOT, 'skills', 'video-annotator');
const SKILL_NAME = 'video-annotator';
const MCP_NAME = 'video-annotator';
const MANAGED_MARKER = '.video-annotator-managed.json';
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const IS_NPX_CACHE = /[\\/]_npx[\\/]/.test(REPO_ROOT) || process.env.VIDEO_ANNOTATOR_FORCE_NPX === '1';

const HELP = `video-annotator ${PKG.version}

Standalone frame-accurate video annotation workbench, plus Claude / Codex / Cursor / VS Code / Windsurf setup.

Usage:
  video-annotator [open] [video_path] [--port <n>] [--no-open] [--cwd <dir>] [--parent <v1>] [--ensure] [--wait] [--host <name>] [--timeout <sec>]
  video-annotator demo [--port <n>] [--no-open] [--ensure] [--wait] [--host <name>]
  video-annotator watch [dir] [--port <n>] [--no-open] [--host <name>]
  video-annotator wait [--host <name>] [--timeout <sec>]
  video-annotator list <video_path> [--status <open|needs_review|resolved>]
  video-annotator extract <video_path> [--status <open|needs_review|resolved|all>] [--compare] [--max-width <px>]
  video-annotator frames <video_path> [--count <n>] [--strategy <auto|uniform|scene>] [--start <sec>] [--end <sec>] [--timestamps <t1,t2>] [--frames <f1,f2>] [--mode <contact_sheet|frames>] [--crop <x,y,w,h>] [--max-width <px>] [--no-subtitles] [--transcript] [--out <dir>]
  video-annotator diff <before_video> <after_video> [--top <n>] [--offset <sec>] [--no-auto-retime] [--start <sec>] [--end <sec>] [--timestamps <t1,t2>] [--roi <x,y,w,h>] [--threshold <n>] [--max-width <px>] [--out <dir>] [--fail-on <verdicts>]
  video-annotator defects <video_path> [--trace <trace.zip>] [--max-frames <n>] [--out <dir>] [--no-strips] [--fail-on <kinds>]
  video-annotator check <video_path> [--against <prev>] [--trace <trace.zip>] [--events <events.json>] [--qc] [--no-strips] [--out <dir>] [--max-frames <n>] [--fail-on <list>]
  video-annotator qc <video_path> [--force]
  video-annotator export <video_path> [--format markdown|srt|edl|fcpxml|html|burned_mp4] [--out <path>] [--status <s>] [--compare] [--qc] [--no-frames]
  video-annotator status <video_path> <annotation_id> <open|needs_review|resolved> [note]
  video-annotator mcp
  video-annotator hook
  video-annotator setup <claude|claude-desktop|codex|cursor|vscode|windsurf|all> [--dry-run] [--uninstall] [--force] [--json]
  video-annotator doctor [--json]
  video-annotator install-ffmpeg [--json]
  video-annotator --help
  video-annotator --version

Commands:
  open     Start or reuse the local workbench (default). Works with no arguments to pick any local video.
  demo     Open the workbench immediately with a built-in v1/v2 sample clip so you can try drawing & A/B compare with zero setup.
  watch    Watch a render folder and auto-open/hot-switch each completed render with automatic v1->v2 A/B linking.
  wait     Attach a live 1-click Send waiter to the running workbench and output submitted annotations as JSON.
  list     Print saved annotations for a video as JSON.
  extract  Extract annotated keyframe PNGs (+ 1:1 ROI crops, filmstrips, optional --compare BEFORE|AFTER|DIFF).
  frames   Zero-annotation visual overview (1 low-token contact-sheet PNG + detected change peaks) or exact timestamp/crop extraction.
  diff     Autonomously compare two videos (v1 vs v2) and emit changed segments, verdict, and a stacked BEFORE|AFTER|4x-DIFF sheet PNG.
  defects  Deterministically detect temporal UI defects (aba_flicker, motion_stall, instant_jump), render t-1|t|t+1 proof strips, and optionally correlate with a Playwright trace.zip.
  check    Run unified visual check (probe + temporal defects + optional --against diff / --trace / --events / --qc) and exit 1 on --fail-on matches.
  qc       Run automated FFmpeg quality control (black frames, freezes, silence, LUFS loudness, scene cuts).
  export   Export saved annotations (default --format markdown). --format html writes ONE shareable,
           offline <stem>.review.html (embedded keyframes, status filters, 1-click Copy Agent Prompt).
  status   Update an annotation's status (needs_review / resolved / open).
  mcp      Speak MCP over stdio. Sets VIDEO_ANNOTATOR_MODE=standalone when unset.
  hook     Run the PreInvocation / UserPromptSubmit annotation hook over stdio.
  setup           Install or remove the skill and user-scoped MCP server (CLI & Desktop/IDE apps).
  doctor          Check Node.js, FFmpeg/FFprobe availability, and local paths.
  install-ffmpeg  Explicitly download integrity-verified portable FFmpeg + FFprobe into local plugin data dir.

open options:
  video_path       Optional local video. Relative paths resolve against --cwd.
  --port <n>       Loopback port. 0 (default) picks a free port.
  --no-open        Print the URL but do not open a browser.
  --cwd <dir>      Workspace root passed to the workbench. Default: process cwd.
  --parent <v1>    Link a previous video version (v1) for A/B split compare.
  --ensure         Start/reuse persistent background workbench silently, print JSON { url, tab_already_open }, and exit 0 (for opening inside Codex/Claude built-in browser).
  --wait           Keep a persistent workbench running, light up 1-click "Send to <host>", and return JSON on click.
  --host <name>    Host label shown on the Send button when --wait is active (e.g. Codex, Claude, AI).
  --timeout <sec>  Max wait seconds with --wait (default: 600, max: 3500).

setup options:
  claude|claude-desktop|codex|cursor|vscode|windsurf|all   Which host to configure (all includes detected desktop/IDE apps).
  --dry-run          Print the exact plan. Does not write files or run claude/codex.
  --uninstall        Remove the skill link and the video-annotator MCP server.
  --force            Register even if a native Claude/Codex plugin is already installed.
  --json             Also print the action list as JSON.

export options:
  --format <f>       markdown (default) | srt | edl | fcpxml | html | burned_mp4.
  --out <path>       Output file (default: next to the video, e.g. <stem>.review.html for html).
  --status <s>       Only export open | needs_review | resolved notes (default: all).
  --compare          html: embed BEFORE|AFTER|DIFF strips against the linked v1 / last snapshot.
  --qc               html: run Auto-QC and show QC pills in the report header.
  --no-frames        html: skip FFmpeg keyframe embedding (text/metadata-only cards).

Examples:
  video-annotator demo
  video-annotator
  video-annotator open ./cut.mp4
  video-annotator export ./cut.mp4 --format html
  video-annotator --port 8765 --no-open
  video-annotator mcp
  video-annotator setup all --dry-run
  video-annotator setup claude --uninstall
`;

function parseArgs(argv) {
  if (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (argv[0] === 'version' || argv[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`${PKG.version}\n`);
    process.exit(0);
  }

  const known = new Set([
    'open', 'demo', 'watch', 'wait', 'list', 'extract', 'frames', 'diff', 'defects', 'check', 'qc', 'export', 'status', 'mcp', 'hook', 'setup', 'doctor', 'install-ffmpeg',
  ]);
  let cmd = 'open';
  let rest = argv;
  if (argv[0] && known.has(argv[0])) {
    cmd = argv[0];
    rest = argv.slice(1);
  }

  const spec =
    cmd === 'setup'
      ? { 'dry-run': 'boolean', uninstall: 'boolean', force: 'boolean', json: 'boolean' }
      : cmd === 'doctor' || cmd === 'install-ffmpeg'
        ? { json: 'boolean' }
        : cmd === 'open' || cmd === 'demo'
        ? {
            port: 'string',
            'no-open': 'boolean',
            cwd: 'string',
            parent: 'string',
            ensure: 'boolean',
            wait: 'boolean',
            host: 'string',
            timeout: 'string',
          }
        : cmd === 'watch'
          ? { port: 'string', 'no-open': 'boolean', host: 'string' }
          : cmd === 'wait'
            ? { host: 'string', timeout: 'string' }
            : cmd === 'list'
              ? { status: 'string' }
              : cmd === 'extract'
                ? { status: 'string', compare: 'boolean', 'max-width': 'string' }
                : cmd === 'frames'
                  ? {
                      count: 'string',
                      strategy: 'string',
                      start: 'string',
                      end: 'string',
                      timestamps: 'string',
                      frames: 'string',
                      mode: 'string',
                      crop: 'string',
                      'max-width': 'string',
                      'no-subtitles': 'boolean',
                      transcript: 'boolean',
                      out: 'string',
                    }
                  : cmd === 'diff'
                    ? {
                        top: 'string',
                        offset: 'string',
                        'no-auto-retime': 'boolean',
                        start: 'string',
                        end: 'string',
                        timestamps: 'string',
                        roi: 'string',
                        threshold: 'string',
                        'max-width': 'string',
                        out: 'string',
                        'fail-on': 'string',
                      }
                    : cmd === 'defects'
                      ? {
                          trace: 'string',
                          'max-frames': 'string',
                          out: 'string',
                          'no-strips': 'boolean',
                          'fail-on': 'string',
                        }
                    : cmd === 'check'
                      ? {
                          against: 'string',
                          trace: 'string',
                          events: 'string',
                          qc: 'boolean',
                          'no-strips': 'boolean',
                          out: 'string',
                          'max-frames': 'string',
                          'fail-on': 'string',
                        }
                      : cmd === 'qc'
                        ? { force: 'boolean' }
                      : cmd === 'export'
                        ? {
                            format: 'string',
                            out: 'string',
                            status: 'string',
                            compare: 'boolean',
                            qc: 'boolean',
                            'no-frames': 'boolean',
                          }
                        : {};
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (cmd === 'status' && positionals.length >= 3) {
      positionals.push(...rest.slice(i));
      break;
    }
    if (arg === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    }
    if (arg === '--version' || arg === '-v') {
      process.stdout.write(`${PKG.version}\n`);
      process.exit(0);
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? null : arg.slice(eq + 1);
      if (!Object.prototype.hasOwnProperty.call(spec, name)) {
        fail(`Unknown option --${name}. Run video-annotator --help.`);
      }
      if (spec[name] === 'boolean') {
        if (inline != null) fail(`--${name} does not take a value.`);
        flags[name] = true;
      } else {
        const value = inline != null ? inline : rest[++i];
        const isNegNum = typeof value === 'string' && /^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(value);
        if (value == null || (inline == null && value.startsWith('-') && !isNegNum)) {
          fail(`--${name} requires a value.`);
        }
        flags[name] = value;
      }
    } else if (arg.startsWith('-') && arg !== '-') {
      fail(`Unknown option ${arg}. Run video-annotator --help.`);
    } else {
      positionals.push(arg);
    }
  }
  return { cmd, flags, positionals };
}

async function cmdMcp() {
  if (!process.env.VIDEO_ANNOTATOR_MODE) {
    process.env.VIDEO_ANNOTATOR_MODE = 'standalone';
  }
  const { startStdioServer } = await import(pathToFileURL(join(REPO_ROOT, 'mcp_server', 'server.mjs')).href);
  startStdioServer();
}

async function cmdHook() {
  await import(pathToFileURL(HOOK_MJS).href);
}

async function spawnDetachedWorkbench({ port, cwd }) {
  const childArgs = [fileURLToPath(import.meta.url), 'open', '--no-open', '--cwd', cwd];
  if (port) childArgs.push('--port', String(port));
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
}

async function awaitCliSubmit({ host = 'AI', timeoutSec = 600, workbenchUrl = null }) {
  const { waitForSubmit } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'submit_bridge.mjs')).href);
  const { probeVideo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'probe.mjs')).href);
  const { AnnotationStore } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href);
  const ctrl = new AbortController();
  const onSig = () => ctrl.abort();
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);
  const waited = await waitForSubmit({
    sid: '*',
    host,
    timeoutMs: Math.max(1, Math.min(3500, Number(timeoutSec) || 600)) * 1000,
    signal: ctrl.signal,
  });
  process.off('SIGINT', onSig);
  process.off('SIGTERM', onSig);
  if (!waited.submitted) {
    process.stdout.write(
      `${JSON.stringify({ submitted: false, timed_out: Boolean(waited.timed_out), cancelled: Boolean(waited.cancelled), workbench_url: workbenchUrl }, null, 2)}\n`
    );
    return;
  }
  const submittedVideo = waited.video_path || null;
  let openAnnotations = [];
  let annotationsPath = null;
  if (submittedVideo) {
    try {
      const meta = await probeVideo(submittedVideo);
      const store = new AnnotationStore(meta.path, meta.fps || 30);
      annotationsPath = store.path;
      openAnnotations = store.listSync('open');
    } catch {}
  }
  const payload = {
    submitted: true,
    approved: openAnnotations.length === 0,
    session_id: waited.sid || null,
    video_path: submittedVideo,
    annotations_path: annotationsPath,
    workbench_url: workbenchUrl,
    submitted_at: waited.submitted_at,
    open_count: openAnnotations.length,
    open_annotations: openAnnotations,
    next_action:
      openAnnotations.length > 0
        ? `User clicked Send to ${host} with ${openAnnotations.length} open annotation(s) on \`${submittedVideo}\`. Inspect frames via \`extract_annotation_frames\` (or \`video-annotator extract\`), apply the edits, self-verify with \`--compare\`, mark items \`needs_review\`, and reopen with \`--wait\`.`
        : `User finished/approved review on \`${submittedVideo}\` with 0 open annotations.`,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function syncHostContextFromCli(hostFlag = '') {
  const bridge = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'submit_bridge.mjs')).href);
  const rawHost = String(hostFlag || '').trim();
  const claudeEnv = bridge.detectClaudeEnv();
  const cursorEnv = bridge.detectCursorEnv();
  const ideEnv = bridge.detectIdeEnv();
  const codexEnv =
    rawHost && rawHost !== 'Codex' && rawHost !== 'AI'
      ? { isCodex: false, isCodexDesktop: false, threadId: '', originator: '', host: '' }
      : bridge.detectCodexEnv();
  const cleanHost =
    rawHost ||
    (!codexEnv.threadId && claudeEnv.isClaude
      ? 'Claude'
      : !codexEnv.threadId && cursorEnv.isCursor
        ? 'Cursor'
        : !codexEnv.threadId && ideEnv.isIde
          ? ideEnv.host
          : codexEnv.isCodex
            ? 'Codex'
            : '');
  const isNonCodex = Boolean(cleanHost && cleanHost !== 'Codex' && cleanHost !== 'AI');
  if (cleanHost === 'Claude') {
    await bridge
      .saveHostContext({
        host: 'Claude',
        threadId: '',
        isDesktop: claudeEnv.isClaudeDesktop || !claudeEnv.isClaudeCode,
        terminalApp: claudeEnv.terminalApp,
      })
      .catch(() => {});
  } else if (cleanHost === 'Cursor' || cleanHost === 'VS Code' || cleanHost === 'Windsurf') {
    await bridge
      .saveHostContext({
        host: cleanHost,
        threadId: '',
        isDesktop: true,
        terminalApp: '',
      })
      .catch(() => {});
  } else if (isNonCodex) {
    await bridge.saveHostContext({ host: cleanHost, threadId: '', isDesktop: false }).catch(() => {});
  } else if (codexEnv.threadId) {
    await bridge
      .saveHostContext({ host: 'Codex', threadId: codexEnv.threadId, isDesktop: codexEnv.isCodexDesktop })
      .catch(() => {});
  }
  return { bridge, codexEnv, claudeEnv, cursorEnv, cleanHost, isNonCodex };
}

async function cmdOpen(flags, positionals) {
  if (positionals.length > 1) fail(`Unexpected argument: ${positionals[1]}`);
  let port = 0;
  if (flags.port != null) {
    if (!/^\d+$/.test(flags.port)) fail(`--port must be an integer, got ${flags.port}`);
    port = Number(flags.port);
    if (port > 65535) fail('--port must be between 0 and 65535.');
  }
  const cwd = resolve(flags.cwd || process.cwd());
  let cwdStat;
  try {
    cwdStat = statSync(cwd);
  } catch {
    fail(`Workspace directory not found: ${cwd}`);
  }
  if (!cwdStat.isDirectory()) fail(`--cwd is not a directory: ${cwd}`);
  const videoPath = positionals[0] ? resolve(cwd, positionals[0]) : null;
  const parentVideoPath = flags.parent ? resolve(cwd, flags.parent) : null;

  const { startStandaloneWorkbench, ensureStandaloneWorkbench, findLiveStandaloneWorkbench, openSystemBrowser } =
    await import(pathToFileURL(join(REPO_ROOT, 'lib', 'workbench_server.mjs')).href);
  const { bridge, codexEnv, claudeEnv, cleanHost, isNonCodex } = await syncHostContextFromCli(flags.host);
  const preferCodexBrowser = isNonCodex ? false : codexEnv.isCodexDesktop || Boolean(codexEnv.threadId) ? true : null;
  const hostIsDesktop = cleanHost === 'Claude' ? claudeEnv.isClaudeDesktop || !claudeEnv.isClaudeCode : null;
  const hostTerminalApp = cleanHost === 'Claude' ? claudeEnv.terminalApp : '';

  // In --ensure or --wait mode, ensure a persistent detached workbench is alive.
  // --ensure prints JSON { url, tab_already_open } and exits 0 so Desktop hosts (Codex iab / Claude Preview)
  // can open the URL in their built-in browser instead of jumping out to an external browser.
  if (flags.ensure || flags.wait) {
    let live = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
    if (!live) {
      await spawnDetachedWorkbench({ port, cwd });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 100));
        live = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
        if (live) break;
      }
      if (!live) fail('Timed out starting background standalone workbench.');
    }
    const wb = await ensureStandaloneWorkbench({
      videoPath,
      parentVideoPath,
      workspaceRoots: [cwd],
      openBrowser: flags.ensure ? false : !flags['no-open'],
      ownerKind: 'cli',
      persistState: true,
      codexThreadId: codexEnv.threadId,
      preferCodexBrowser,
      hostHint: cleanHost,
      hostIsDesktop,
      hostTerminalApp,
    });
    if (flags.ensure && !flags.wait) {
      const codexBrowserUrl =
        !isNonCodex && (codexEnv.isCodexDesktop || codexEnv.threadId)
          ? bridge.buildCodexBrowserUrl(wb.url, { threadId: codexEnv.threadId })
          : '';
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            url: wb.url,
            base_url: wb.baseUrl,
            port: wb.port,
            session_id: wb.sessionId || null,
            tab_already_open: Boolean(wb.tabAlreadyOpen),
            ...(codexEnv.threadId ? { codex_thread_id: codexEnv.threadId } : {}),
            ...(codexBrowserUrl ? { codex_browser_url: codexBrowserUrl } : {}),
          },
          null,
          2
        )}\n`
      );
      process.exit(0);
    }
    const host = cleanHost || 'AI';
    const timeoutSec = flags.timeout != null ? Number(flags.timeout) : 600;
    process.stderr.write(`Video Annotator workbench ready: ${wb.url} (waiting for 1-click Send to ${host}...)\n`);
    await awaitCliSubmit({ host, timeoutSec, workbenchUrl: wb.url });
    process.exit(0);
  }

  let started;
  try {
    started = await startStandaloneWorkbench({
      port,
      host: '127.0.0.1',
      workspaceRoots: [cwd],
      videoPath,
      parentVideoPath,
      persistState: true,
      ownerKind: 'cli',
      hostHint: cleanHost,
      hostIsDesktop,
      hostTerminalApp,
    });
  } catch (err) {
    fail(err?.message || String(err));
  }

  process.stdout.write('Video Annotator workbench\n');
  process.stdout.write(`  URL: ${started.url}\n`);
  if (started.sessionId) process.stdout.write(`  Session: ${started.sessionId}\n`);
  process.stdout.write('Press Ctrl+C to stop.\n');

  if (!flags['no-open']) {
    const opened = openSystemBrowser(started.url, {
      codexThreadId: codexEnv.threadId,
      preferCodexBrowser,
    });
    if (!opened) {
      process.stderr.write(`Could not open a browser. Open this URL manually: ${started.url}\n`);
    }
  }

  let closing = false;
  const shutdown = () => {
    if (closing) {
      process.exit(1);
      return;
    }
    closing = true;
    Promise.resolve(started.close()).then(
      () => process.exit(0),
      (err) => {
        process.stderr.write(`${err?.message || err}\n`);
        process.exit(1);
      }
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdWait(flags, positionals) {
  if (positionals.length) fail(`Unexpected argument: ${positionals[0]}`);
  const { cleanHost } = await syncHostContextFromCli(flags.host);
  const host = cleanHost || 'AI';
  const timeoutSec = flags.timeout != null ? Number(flags.timeout) : 600;
  const { findLiveStandaloneWorkbench } = await import(
    pathToFileURL(join(REPO_ROOT, 'lib', 'workbench_server.mjs')).href
  );
  const live = await findLiveStandaloneWorkbench({ allowMcpOwned: false });
  process.stderr.write(
    `Waiting for 1-click Send to ${host}${live ? ` on ${live.baseUrl}` : ''}...\n`
  );
  await awaitCliSubmit({ host, timeoutSec, workbenchUrl: live ? `${live.baseUrl}/` : null });
  process.exit(0);
}

async function cmdList(flags, positionals) {
  if (positionals.length !== 1) fail('list requires <video_path>.');
  const { probeVideo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'probe.mjs')).href);
  const { AnnotationStore } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href);
  const meta = await probeVideo(resolve(positionals[0]));
  const store = new AnnotationStore(meta.path, meta.fps);
  const items = store.listSync(flags.status || null);
  process.stdout.write(`${JSON.stringify({ video: meta, annotations_path: store.path, count: items.length, annotations: items }, null, 2)}\n`);
}

async function cmdExtract(flags, positionals) {
  if (positionals.length !== 1) fail('extract requires <video_path>.');
  const { probeVideo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'probe.mjs')).href);
  const { AnnotationStore } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href);
  const { capturePreRenderSnapshot } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'registry.mjs')).href);
  const { extractAnnotationFrames } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'exporter.mjs')).href);
  const meta = await probeVideo(resolve(positionals[0]));
  const store = new AnnotationStore(meta.path, meta.fps);
  await capturePreRenderSnapshot(meta.path, store, { forceRefresh: false });
  const doc = store.loadDocumentSync();
  const status = flags.status || 'open';
  const items = status === 'all' ? doc.annotations : doc.annotations.filter((a) => a.status === status);
  let refVideo = null;
  if (flags.compare) {
    const cand = doc.parent_video || doc.last_snapshot?.path || null;
    if (cand && safeRegularFileStat(cand)) refVideo = cand;
  }
  const maxWidth = flags['max-width'] !== undefined ? Number(flags['max-width']) : undefined;
  const extracted = await extractAnnotationFrames(meta, items, {
    referenceVideoPath: refVideo,
    ...(maxWidth !== undefined && Number.isFinite(maxWidth) ? { maxWidth } : {}),
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        video: meta,
        extracted_count: extracted.length,
        ...(refVideo ? { compared_against: refVideo } : {}),
        frames: extracted,
      },
      null,
      2
    )}\n`
  );
}

function parseCsvNumbers(raw, label) {
  if (!raw) return null;
  const vals = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (!vals.length || vals.some((n) => !Number.isFinite(n) || n < 0)) {
    fail(`Invalid --${label} list: ${raw}`);
  }
  return vals;
}

function parseBoxCsv(raw, label) {
  if (!raw) return null;
  const vals = String(raw)
    .split(',')
    .map((s) => Number(s.trim()));
  if (vals.length !== 4 || vals.some((n) => !Number.isFinite(n))) {
    fail(`Invalid --${label} box (expected x,y,w,h in [0..1]): ${raw}`);
  }
  return { x: vals[0], y: vals[1], w: vals[2], h: vals[3] };
}

async function cmdFrames(flags, positionals) {
  if (positionals.length !== 1) fail('frames requires <video_path>.');
  const { inspectVideoFrames } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'vision_core.mjs')).href);
  const result = await inspectVideoFrames(resolve(positionals[0]), {
    ...(flags.count !== undefined ? { count: Number(flags.count) } : {}),
    ...(flags.strategy ? { strategy: flags.strategy } : {}),
    ...(flags.start !== undefined ? { startSec: Number(flags.start) } : {}),
    ...(flags.end !== undefined ? { endSec: Number(flags.end) } : {}),
    timestamps: parseCsvNumbers(flags.timestamps, 'timestamps'),
    frames: parseCsvNumbers(flags.frames, 'frames'),
    ...(flags.mode ? { mode: flags.mode } : {}),
    cropBox: parseBoxCsv(flags.crop, 'crop'),
    ...(flags['max-width'] !== undefined ? { maxWidth: Number(flags['max-width']) } : {}),
    ...(flags['no-subtitles'] ? { includeSubtitles: false } : {}),
    ...(flags.transcript ? { includeTranscript: true } : {}),
    outputDir: flags.out ? resolve(flags.out) : null,
    allowExternalOutput: Boolean(flags.out),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function cmdDiff(flags, positionals) {
  if (positionals.length !== 2) fail('diff requires <before_video> <after_video>.');
  const { compareVideos } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'vision_core.mjs')).href);
  const result = await compareVideos(resolve(positionals[0]), resolve(positionals[1]), {
    ...(flags.top !== undefined ? { topK: Number(flags.top) } : {}),
    ...(flags.offset !== undefined ? { timeOffsetSec: Number(flags.offset) } : {}),
    ...(flags['no-auto-retime'] ? { autoRetime: false } : {}),
    ...(flags.start !== undefined ? { startSec: Number(flags.start) } : {}),
    ...(flags.end !== undefined ? { endSec: Number(flags.end) } : {}),
    timestamps: parseCsvNumbers(flags.timestamps, 'timestamps'),
    roiBox: parseBoxCsv(flags.roi, 'roi'),
    ...(flags.threshold !== undefined ? { pixelThreshold: Number(flags.threshold) } : {}),
    ...(flags['max-width'] !== undefined ? { maxWidth: Number(flags['max-width']) } : {}),
    outputDir: flags.out ? resolve(flags.out) : null,
    allowExternalOutput: Boolean(flags.out),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (flags['fail-on']) {
    const rules = new Set(
      String(flags['fail-on'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const hit =
      rules.has(result.verdict) ||
      (rules.has('any_change') && !result.identical && !result.content_identical_after_retime);
    if (hit) {
      process.exitCode = 1;
    }
  }
}

async function cmdDefects(flags, positionals) {
  if (positionals.length !== 1) fail('defects requires <video_path>.');
  const { detectTemporalDefects } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'temporal_defects.mjs')).href);
  const result = await detectTemporalDefects(resolve(positionals[0]), {
    ...(flags['max-frames'] !== undefined ? { maxFrames: Number(flags['max-frames']) } : {}),
    outputDir: flags.out ? resolve(flags.out) : null,
    allowExternalOutput: Boolean(flags.out),
    renderStrips: !flags['no-strips'],
    tracePath: flags.trace ? resolve(flags.trace) : null,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (flags['fail-on']) {
    const targetKinds = new Set(
      String(flags['fail-on'])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const hit = result.defects.some((d) => targetKinds.has(d.kind));
    if (hit) {
      process.exitCode = 1;
    }
  }
}

async function cmdCheck(flags, positionals) {
  if (positionals.length !== 1) fail('check requires <video_path>.');
  const { runVisualCheck } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'visual_check.mjs')).href);
  const result = await runVisualCheck(resolve(positionals[0]), {
    againstPath: flags.against ? resolve(flags.against) : null,
    tracePath: flags.trace ? resolve(flags.trace) : null,
    eventsPath: flags.events ? resolve(flags.events) : null,
    includeQc: Boolean(flags.qc),
    renderStrips: !flags['no-strips'],
    outputDir: flags.out ? resolve(flags.out) : null,
    allowExternalOutput: Boolean(flags.out),
    ...(flags['max-frames'] !== undefined ? { maxFrames: Number(flags['max-frames']) } : {}),
    failOn: flags['fail-on'] ? String(flags['fail-on']).split(',').map((s) => s.trim()).filter(Boolean) : [],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === 'fail') {
    process.exitCode = 1;
  }
}

async function cmdQc(flags, positionals) {
  if (positionals.length !== 1) fail('qc requires <video_path>.');
  const { analyzeVideoQC } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'qc.mjs')).href);
  const report = await analyzeVideoQC(resolve(positionals[0]), { forceRefresh: Boolean(flags.force) });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function cmdExport(flags, positionals) {
  if (positionals.length !== 1) fail('export requires <video_path>.');
  const { EXPORT_FORMATS, exportAnnotations } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'exporter.mjs')).href);
  const aliases = { md: 'markdown', htm: 'html', mp4: 'burned_mp4' };
  const rawFmt = String(flags.format || 'markdown').trim().toLowerCase();
  const format = aliases[rawFmt] || rawFmt;
  if (!EXPORT_FORMATS.includes(format)) {
    fail(`Unsupported --format ${flags.format}. Expected: ${EXPORT_FORMATS.join(', ')}.`);
  }
  const statuses = ['open', 'needs_review', 'resolved'];
  if (flags.status && flags.status !== 'all' && !statuses.includes(flags.status)) {
    fail(`Invalid --status ${flags.status}. Expected: ${statuses.join(', ')}, all.`);
  }
  if (format !== 'html' && (flags.compare || flags.qc || flags['no-frames'])) {
    fail('--compare, --qc and --no-frames only apply to --format html.');
  }
  const { probeVideo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'probe.mjs')).href);
  const { AnnotationStore } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href);
  const meta = await probeVideo(resolve(positionals[0]));
  const store = new AnnotationStore(meta.path, meta.fps);
  const doc = store.loadDocumentSync();
  const items =
    flags.status && flags.status !== 'all' ? doc.annotations.filter((a) => a.status === flags.status) : doc.annotations;
  const extra = {};
  if (format === 'html') {
    if (flags['no-frames']) extra.embedFrames = false;
    if (flags.compare) {
      const cand = doc.parent_video || doc.last_snapshot?.path || null;
      if (cand && safeRegularFileStat(cand)) extra.referenceVideoPath = cand;
      else process.stderr.write('video-annotator: --compare: no linked v1 / snapshot found; exporting without diff strips.\n');
    }
    if (flags.qc) {
      try {
        const { analyzeVideoQC } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'qc.mjs')).href);
        extra.qcReport = await analyzeVideoQC(meta.path, { forceRefresh: false });
      } catch (err) {
        process.stderr.write(`video-annotator: --qc skipped: ${err?.message || err}\n`);
      }
    }
  }
  let result;
  try {
    result = await exportAnnotations(meta, items, format, {
      outputPath: flags.out ? resolve(flags.out) : null,
      allowExternalOutput: Boolean(flags.out),
      ...extra,
    });
  } catch (err) {
    fail(err?.message || String(err));
  }
  process.stdout.write(`${JSON.stringify({ ok: true, video: meta.path, ...result }, null, 2)}\n`);
}

async function cmdStatus(positionals) {
  if (positionals.length < 3) fail('status requires <video_path> <annotation_id> <open|needs_review|resolved> [note].');
  const [videoArg, annId, nextStatus, ...noteParts] = positionals;
  const { probeVideo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'probe.mjs')).href);
  const { AnnotationStore } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href);
  const meta = await probeVideo(resolve(videoArg));
  const store = new AnnotationStore(meta.path, meta.fps);
  const updated = await store.updateStatus(annId, nextStatus, noteParts.join(' '));
  process.stdout.write(`${JSON.stringify({ ok: true, annotations_path: store.path, annotation: updated }, null, 2)}\n`);
}

async function cmdWatch(flags, positionals) {
  if (positionals.length > 1) fail(`Unexpected argument: ${positionals[1]}`);
  let port = 0;
  if (flags.port != null) {
    if (!/^\d+$/.test(flags.port)) fail(`--port must be an integer, got ${flags.port}`);
    port = Number(flags.port);
    if (port > 65535) fail('--port must be between 0 and 65535.');
  }
  let watchDir = resolve(positionals[0] || process.cwd());
  let dirStat;
  try {
    dirStat = statSync(watchDir);
    watchDir = canonicalRealpathSync(watchDir);
  } catch {
    fail(`Watch directory not found: ${watchDir}`);
  }
  if (!dirStat.isDirectory()) fail(`Watch target is not a directory: ${watchDir}`);

  const { VIDEO_EXTS, isSkippedDirName } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'browse.mjs')).href);
  const { startStandaloneWorkbench, ensureStandaloneWorkbench, openSystemBrowser } = await import(
    pathToFileURL(join(REPO_ROOT, 'lib', 'workbench_server.mjs')).href
  );
  const { codexEnv, claudeEnv, cleanHost, isNonCodex } = await syncHostContextFromCli(flags.host);
  const preferCodexBrowser = isNonCodex ? false : codexEnv.isCodexDesktop || Boolean(codexEnv.threadId) ? true : null;
  const hostIsDesktop = cleanHost === 'Claude' ? claudeEnv.isClaudeDesktop || !claudeEnv.isClaudeCode : null;
  const hostTerminalApp = cleanHost === 'Claude' ? claudeEnv.terminalApp : '';

  const started = await startStandaloneWorkbench({
    port,
    host: '127.0.0.1',
    workspaceRoots: [watchDir],
    persistState: true,
    ownerKind: 'cli',
    hostHint: cleanHost,
    hostIsDesktop,
    hostTerminalApp,
  });

  process.stdout.write(`Video Annotator watch\n`);
  process.stdout.write(`  Watching: ${watchDir}\n`);
  process.stdout.write(`  URL:      ${started.url}\n`);
  process.stdout.write(`  New or re-rendered videos will hot-load automatically (Ctrl+C to stop).\n`);

  let browserLaunched = false;
  if (!flags['no-open']) {
    browserLaunched = openSystemBrowser(started.url, {
      codexThreadId: codexEnv.threadId,
      preferCodexBrowser,
    });
  }

  let lastVideoPath = null;
  const seenStamps = new Map();
  const pendingTimers = new Map();

  const isWatchCandidate = (filePath) => {
    const base = basename(filePath);
    if (!base || base.startsWith('.') || base.endsWith('_annotated.mp4')) return false;
    const ext = extname(base).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) return false;
    const rel = filePath.slice(watchDir.length).replace(/^[\\/]+/, '');
    const segs = rel.split(/[\\/]/).filter(Boolean);
    if (segs.slice(0, -1).some((s) => isSkippedDirName(s))) return false;
    return true;
  };

  const handleStableVideo = async (filePath) => {
    const st = safeRegularFileStat(filePath);
    if (!st || st.size < 512) return;
    const stamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
    if (seenStamps.get(filePath) === stamp) return;
    seenStamps.set(filePath, stamp);
    const parentVideoPath = lastVideoPath && lastVideoPath !== filePath ? lastVideoPath : null;
    try {
      const wb = await ensureStandaloneWorkbench({
        videoPath: filePath,
        parentVideoPath,
        workspaceRoots: [watchDir],
        openBrowser: !flags['no-open'] && !browserLaunched,
        ownerKind: 'cli',
        persistState: true,
        ownedWorkbench: started,
        codexThreadId: codexEnv.threadId,
        preferCodexBrowser,
        hostHint: cleanHost,
        hostIsDesktop,
        hostTerminalApp,
      });
      if (wb.browserOpened) browserLaunched = true;
      lastVideoPath = filePath;
      process.stdout.write(
        `  [watch] loaded ${basename(filePath)}${parentVideoPath ? ` (A/B parent: ${basename(parentVideoPath)})` : ''} -> ${wb.url}\n`
      );
    } catch (err) {
      process.stderr.write(`  [watch] skipped ${basename(filePath)}: ${err?.message || err}\n`);
    }
  };

  const scheduleCheck = (filePath, prevSize = -1) => {
    if (!isWatchCandidate(filePath)) return;
    const prev = pendingTimers.get(filePath);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      pendingTimers.delete(filePath);
      const st = safeRegularFileStat(filePath);
      if (!st || st.size < 512) return;
      if (prevSize !== st.size) {
        scheduleCheck(filePath, st.size);
        return;
      }
      handleStableVideo(filePath);
    }, 300);
    pendingTimers.set(filePath, timer);
  };

  // Seed existing files so only new/updated renders trigger auto-loads
  const walkWatchDir = (dir, onVideo, depth = 0) => {
    if (depth > 4) return;
    let dirents;
    try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of dirents) {
      if (!d.name || d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        if (!isSkippedDirName(d.name)) walkWatchDir(full, onVideo, depth + 1);
      } else if (d.isFile() && isWatchCandidate(full)) {
        const st = safeRegularFileStat(full);
        if (st && st.size >= 512) onVideo(full, st);
      }
    }
  };
  walkWatchDir(watchDir, (full, st) => {
    seenStamps.set(full, `${st.size}:${Math.trunc(st.mtimeMs)}`);
  });

  let watcher = null;
  try {
    watcher = fsWatch(watchDir, { recursive: true }, (_ev, relName) => {
      if (!relName) return;
      scheduleCheck(resolve(watchDir, String(relName)));
    });
    watcher.on('error', () => {});
  } catch {}
  // Lightweight safety poll catches atomic renames & platforms where recursive fs.watch misses events
  const pollTimer = setInterval(() => {
    walkWatchDir(watchDir, (full, st) => {
      if (seenStamps.get(full) !== `${st.size}:${Math.trunc(st.mtimeMs)}` && !pendingTimers.has(full)) {
        scheduleCheck(full, st.size);
      }
    });
  }, 750);
  pollTimer.unref?.();

  let closing = false;
  const shutdown = () => {
    if (closing) {
      process.exit(1);
      return;
    }
    closing = true;
    for (const t of pendingTimers.values()) clearTimeout(t);
    pendingTimers.clear();
    if (watcher) { try { watcher.close(); } catch {} }
    if (pollTimer) clearInterval(pollTimer);
    Promise.resolve(started.close()).then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdDoctor(flags, positionals) {
  if (positionals.length) fail(`doctor does not take positional arguments (got: ${positionals[0]}).`);
  const { getFfmpegStatusSync } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'ffmpeg_installer.mjs')).href);
  const { resolveDataDir } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'registry.mjs')).href);
  const { resolveManagedBinDir } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'fs_atomic.mjs')).href);
  const ff = getFfmpegStatusSync();
  const nodeMajor = Number.parseInt(process.versions.node, 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 20;
  const report = {
    ok: Boolean(ff.ready && nodeOk),
    version: PKG.version,
    node: process.version,
    node_ok: nodeOk,
    platform: `${process.platform}-${process.arch}`,
    data_dir: resolveDataDir(),
    managed_bin_dir: resolveManagedBinDir(),
    ffmpeg: ff,
  };
  if (!report.ok) {
    process.exitCode = 1;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Video Annotator ${PKG.version} doctor\n`);
  process.stdout.write(`  Node.js:  ${report.node}${nodeOk ? '' : ' (requires Node >=20)'} (${report.platform})\n`);
  process.stdout.write(`  Data dir: ${report.data_dir}\n`);
  process.stdout.write(`  FFmpeg:   ${ff.ready ? `ready (${ff.ffmpeg_path || 'PATH'})` : `MISSING — run 'video-annotator install-ffmpeg' or '${ff.manual_hint || 'install ffmpeg'}'`}\n`);
  process.stdout.write(`  FFprobe:  ${ff.ffprobe_path || (ff.ready ? 'PATH' : 'missing')}\n`);
}

async function cmdInstallFfmpeg(flags, positionals) {
  if (positionals.length) fail(`install-ffmpeg does not take positional arguments (got: ${positionals[0]}).`);
  const { ensureFfmpegBinaries, getFfmpegStatusSync } = await import(
    pathToFileURL(join(REPO_ROOT, 'lib', 'ffmpeg_installer.mjs')).href
  );
  const before = getFfmpegStatusSync();
  if (before.ready) {
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, already_ready: true, ...before }, null, 2)}\n`);
    else process.stdout.write(`FFmpeg is already ready: ${before.ffmpeg_path}\n`);
    return;
  }
  if (!flags.json) {
    process.stderr.write('Downloading integrity-verified portable FFmpeg + FFprobe...\n');
  }
  const after = await ensureFfmpegBinaries({ userConfirmed: true });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ ok: Boolean(after.ready), ...after }, null, 2)}\n`);
  } else {
    process.stdout.write(`FFmpeg ready: ${after.ffmpeg_path}\n`);
  }
}

async function cmdDemo(flags, positionals) {
  if (positionals.length) fail(`demo does not take positional arguments (got: ${positionals[0]}).`);
  const { prepareBuiltInDemo } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'demo_seed.mjs')).href);
  let seeded;
  try {
    seeded = await prepareBuiltInDemo();
  } catch (err) {
    fail(err?.message || String(err));
  }
  await cmdOpen({ ...flags, cwd: seeded.demoDir, parent: seeded.v1Path }, [seeded.v2Path]);
}

const parsed = parseArgs(process.argv.slice(2));
try {
  if (parsed.cmd === 'setup') {
    await cmdSetup(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'doctor') {
    await cmdDoctor(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'install-ffmpeg') {
    await cmdInstallFfmpeg(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'demo') {
    await cmdDemo(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'mcp') {
    if (parsed.positionals.length || Object.keys(parsed.flags).length) {
      fail('mcp takes no arguments. Run video-annotator --help.');
    }
    await cmdMcp();
  } else if (parsed.cmd === 'hook') {
    if (parsed.positionals.length) {
      fail('hook takes no arguments.');
    }
    await cmdHook();
  } else if (parsed.cmd === 'watch') {
    await cmdWatch(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'wait') {
    await cmdWait(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'list') {
    await cmdList(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'extract') {
    await cmdExtract(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'frames') {
    await cmdFrames(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'diff') {
    await cmdDiff(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'defects') {
    await cmdDefects(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'check') {
    await cmdCheck(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'qc') {
    await cmdQc(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'export') {
    await cmdExport(parsed.flags, parsed.positionals);
  } else if (parsed.cmd === 'status') {
    await cmdStatus(parsed.positionals);
  } else {
    await cmdOpen(parsed.flags, parsed.positionals);
  }
} catch (err) {
  fail(err?.message || String(err));
}
