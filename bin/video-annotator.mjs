#!/usr/bin/env node
/**
 * video-annotator — standalone workbench, stdio MCP server, and Claude/Codex setup.
 * Pure Node.js 20+ ESM. No external dependencies.
 */
import { spawn, spawnSync } from 'node:child_process';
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
import { atomicWriteText, canonicalRealpathSync, safeRegularFileStat } from '../lib/fs_atomic.mjs';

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
  video-annotator watch [dir] [--port <n>] [--no-open] [--host <name>]
  video-annotator wait [--host <name>] [--timeout <sec>]
  video-annotator list <video_path> [--status <open|needs_review|resolved>]
  video-annotator extract <video_path> [--status <open|needs_review|resolved|all>] [--compare]
  video-annotator qc <video_path> [--force]
  video-annotator status <video_path> <annotation_id> <open|needs_review|resolved> [note]
  video-annotator mcp
  video-annotator hook
  video-annotator setup <claude|claude-desktop|codex|cursor|vscode|windsurf|all> [--dry-run] [--uninstall] [--force] [--json]
  video-annotator --help
  video-annotator --version

Commands:
  open     Start or reuse the local workbench (default). With --ensure, returns JSON { url } without opening an external browser (ideal for Codex/Claude built-in browsers). With --wait, lights up 1-click Send and outputs submitted annotations as JSON.
  watch    Watch a render folder (e.g. Remotion ./out, Manim ./media/videos, Playwright ./test-results) and auto-open/hot-switch each completed render with automatic v1->v2 A/B linking.
  wait     Attach a live 1-click Send waiter to the running workbench and output submitted annotations as JSON.
  list     Print saved annotations for a video as JSON.
  extract  Extract annotated keyframe PNGs (+ 1:1 ROI crops, filmstrips, optional --compare BEFORE|AFTER|DIFF).
  qc       Run automated FFmpeg quality control (black frames, freezes, silence, LUFS loudness, scene cuts).
  status   Update an annotation's status (needs_review / resolved / open).
  mcp      Speak MCP over stdio. Sets VIDEO_ANNOTATOR_MODE=standalone when unset.
  hook     Run the PreInvocation / UserPromptSubmit annotation hook over stdio.
  setup    Install or remove the skill and user-scoped MCP server (CLI & Desktop/IDE apps).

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

Examples:
  video-annotator open ./cut.mp4
  video-annotator --port 8765 --no-open
  video-annotator mcp
  video-annotator setup all --dry-run
  video-annotator setup claude --uninstall
`;

function fail(message, code = 1) {
  process.stderr.write(`video-annotator: ${message}\n`);
  process.exit(code);
}

function findExecutable(name) {
  const pathEnv = process.env.PATH || '';
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, process.platform === 'win32' ? `${name}${ext}` : name);
      try {
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32' && (st.mode & 0o111) === 0) continue;
        return candidate;
      } catch {
        // keep searching
      }
    }
  }
  return null;
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
    process.stdout.write(`${PKG.version}\n`);
    process.exit(0);
  }

  const known = new Set(['open', 'watch', 'wait', 'list', 'extract', 'qc', 'status', 'mcp', 'hook', 'setup']);
  let cmd = 'open';
  let rest = argv;
  if (argv[0] && known.has(argv[0])) {
    cmd = argv[0];
    rest = argv.slice(1);
  }

  const spec =
    cmd === 'setup'
      ? { 'dry-run': 'boolean', uninstall: 'boolean', force: 'boolean', json: 'boolean' }
      : cmd === 'open'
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
              ? { status: 'string', compare: 'boolean' }
              : cmd === 'qc'
                ? { force: 'boolean' }
                : {};
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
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
        if (value == null || value.startsWith('-')) fail(`--${name} requires a value.`);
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

function skillDest(host) {
  const base = host === 'claude' ? '.claude' : host === 'cursor' ? '.cursor' : '.codex';
  return join(homedir(), base, 'skills', SKILL_NAME);
}

function samePath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function linkPointsAtSkill(dest) {
  let target;
  try {
    target = readlinkSync(dest);
  } catch {
    return false;
  }
  const abs = isAbsolute(target) ? target : resolve(dirname(dest), target);
  return samePath(abs, SKILL_SRC);
}

function readManagedMarker(dest) {
  try {
    const raw = JSON.parse(readFileSync(join(dest, MANAGED_MARKER), 'utf8'));
    if (!raw || raw.managedBy !== 'video-annotator' || typeof raw.source !== 'string') return null;
    return raw;
  } catch {
    return null;
  }
}

function quoteCmd(parts) {
  return parts
    .map((part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}

function planSkill(host, { uninstall }) {
  const dest = skillDest(host);
  let st = null;
  try {
    st = lstatSync(dest);
  } catch {
    st = null;
  }
  if (uninstall) {
    if (!st) {
      return { target: host, kind: 'skill', action: 'absent', path: dest, ok: true };
    }
    if (st.isSymbolicLink()) {
      if (!linkPointsAtSkill(dest)) {
        return {
          target: host,
          kind: 'skill',
          action: 'refuse',
          path: dest,
          ok: false,
          reason: `refusing to remove symlink that does not point at ${SKILL_SRC}`,
        };
      }
      return { target: host, kind: 'skill', action: 'unlink', path: dest, ok: true };
    }
    if (st.isDirectory()) {
      const marker = readManagedMarker(dest);
      if (!marker || !samePath(marker.source, SKILL_SRC)) {
        return {
          target: host,
          kind: 'skill',
          action: 'refuse',
          path: dest,
          ok: false,
          reason: 'refusing to delete an unrelated real directory (no managed-copy marker for this repo)',
        };
      }
      return { target: host, kind: 'skill', action: 'remove-copy', path: dest, ok: true };
    }
    return {
      target: host,
      kind: 'skill',
      action: 'refuse',
      path: dest,
      ok: false,
      reason: 'refusing to remove a non-directory file in the skill slot',
    };
  }

  if (!safeRegularFileStat(join(SKILL_SRC, 'SKILL.md'))) {
    return {
      target: host,
      kind: 'skill',
      action: 'skip-no-skill',
      path: dest,
      ok: true,
      note: 'no bundled SKILL.md (workflows are encoded directly in MCP tool schemas)',
    };
  }

  if (!st) {
    if (IS_NPX_CACHE) {
      return {
        target: host,
        kind: 'skill',
        action: 'copy',
        from: SKILL_SRC,
        path: dest,
        ok: true,
        note: 'copied instead of symlinking into ephemeral npx cache',
      };
    }
    return {
      target: host,
      kind: 'skill',
      action: 'symlink',
      from: SKILL_SRC,
      path: dest,
      ok: true,
      note: 'copy the skill directory if creating the symlink is not permitted',
    };
  }
  if (st.isSymbolicLink()) {
    if (linkPointsAtSkill(dest)) {
      return { target: host, kind: 'skill', action: 'already-linked', path: dest, from: SKILL_SRC, ok: true };
    }
    return {
      target: host,
      kind: 'skill',
      action: 'refuse',
      path: dest,
      ok: false,
      reason: `refusing to replace symlink that does not point at ${SKILL_SRC}`,
    };
  }
  if (st.isDirectory()) {
    const marker = readManagedMarker(dest);
    if (marker && samePath(marker.source, SKILL_SRC)) {
      return { target: host, kind: 'skill', action: 'refresh-copy', from: SKILL_SRC, path: dest, ok: true };
    }
    return {
      target: host,
      kind: 'skill',
      action: 'refuse',
      path: dest,
      ok: false,
      reason: 'refusing to overwrite an unrelated real directory in the skill slot',
    };
  }
  return {
    target: host,
    kind: 'skill',
    action: 'refuse',
    path: dest,
    ok: false,
    reason: 'skill slot is a file, not a directory or symlink',
  };
}

function applySkill(action) {
  if (action.action === 'absent' || action.action === 'already-linked' || action.action === 'skip-no-skill') return;
  if (action.action === 'unlink') {
    unlinkSync(action.path);
    return;
  }
  if (action.action === 'remove-copy') {
    rmSync(action.path, { recursive: true, force: false });
    return;
  }
  mkdirSync(dirname(action.path), { recursive: true });
  if (action.action === 'refresh-copy') {
    rmSync(action.path, { recursive: true, force: false });
  }
  if (action.action === 'symlink') {
    try {
      symlinkSync(SKILL_SRC, action.path, 'dir');
      return;
    } catch (err) {
      const soft = process.platform === 'win32' || err?.code === 'EPERM' || err?.code === 'EACCES';
      if (!soft) throw err;
      action.action = 'copy';
      action.fallback = err.message;
    }
  }
  cpSync(SKILL_SRC, action.path, { recursive: true, dereference: false });
  atomicWriteText(
    join(action.path, MANAGED_MARKER),
    `${JSON.stringify({ managedBy: 'video-annotator', source: SKILL_SRC, method: 'copy' }, null, 2)}\n`
  );
}

function resolveNodeBin() {
  // Prefer stable PATH symlink (e.g. /opt/homebrew/bin/node) over versioned Cellar execPath,
  // while still using an absolute path so macOS/Windows GUI Desktop apps (Claude.app, Codex.app)
  // with minimal PATH never fail with ENOENT.
  return findExecutable('node') || process.execPath;
}

function resolveMcpCommandSpec() {
  if (IS_NPX_CACHE) {
    const npxBin = findExecutable(process.platform === 'win32' ? 'npx.cmd' : 'npx') || 'npx';
    return { command: npxBin, args: ['-y', 'video-annotator', 'mcp'], hookCmd: `"${npxBin}" -y video-annotator hook` };
  }
  const nodeBin = resolveNodeBin();
  return { command: nodeBin, args: [SERVER_MJS], hookCmd: `"${nodeBin}" "${HOOK_MJS}"` };
}

function claudeDesktopConfigPath() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Claude', 'claude_desktop_config.json');
}

function cursorMcpConfigPath() {
  return join(homedir(), '.cursor', 'mcp.json');
}

function vscodeMcpConfigPath() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Code', 'User', 'mcp.json');
}

function windsurfMcpConfigPath() {
  return join(homedir(), '.codeium', 'windsurf', 'mcp_config.json');
}

const DESKTOP_MCP_TARGETS = {
  'claude-desktop': { label: 'Claude Desktop', configPath: claudeDesktopConfigPath, rootKey: 'mcpServers', includeType: false },
  cursor: { label: 'Cursor', configPath: cursorMcpConfigPath, rootKey: 'mcpServers', includeType: false },
  vscode: { label: 'VS Code', configPath: vscodeMcpConfigPath, rootKey: 'servers', includeType: true },
  windsurf: { label: 'Windsurf', configPath: windsurfMcpConfigPath, rootKey: 'mcpServers', includeType: false },
};

function mcpCliPlan(host, { uninstall }) {
  const mcpSpec = resolveMcpCommandSpec();
  const desktop = DESKTOP_MCP_TARGETS[host];
  if (desktop) {
    const file = desktop.configPath();
    return {
      target: host,
      kind: 'mcp',
      action: uninstall ? 'patch-remove' : 'patch-add',
      file,
      mcpCommand: mcpSpec.command,
      mcpArgs: mcpSpec.args,
      ok: true,
      reason: `${uninstall ? 'remove' : 'write'} the MCP entry in ${desktop.label} config (${file})`,
    };
  }
  const binName = host === 'claude' ? 'claude' : 'codex';
  const bin = findExecutable(binName);
  if (bin) {
    const args = uninstall
      ? host === 'claude'
        ? ['mcp', 'remove', '--scope', 'user', MCP_NAME]
        : ['mcp', 'remove', MCP_NAME]
      : host === 'claude'
        ? ['mcp', 'add', '--scope', 'user', MCP_NAME, '-e', 'VIDEO_ANNOTATOR_MODE=standalone', '--', mcpSpec.command, ...mcpSpec.args]
        : ['mcp', 'add', MCP_NAME, '--env', 'VIDEO_ANNOTATOR_MODE=standalone', '--', mcpSpec.command, ...mcpSpec.args];
    return {
      target: host,
      kind: 'mcp',
      action: uninstall ? 'cli-remove' : 'cli-add',
      bin,
      args,
      mcpCommand: mcpSpec.command,
      mcpArgs: mcpSpec.args,
      command: quoteCmd([bin, ...args]),
      ok: true,
    };
  }
  const file = host === 'claude' ? join(homedir(), '.claude.json') : join(homedir(), '.codex', 'config.toml');
  return {
    target: host,
    kind: 'mcp',
    action: uninstall ? 'patch-remove' : 'patch-add',
    file,
    mcpCommand: mcpSpec.command,
    mcpArgs: mcpSpec.args,
    ok: true,
    reason: `${binName} binary not found on PATH; ${uninstall ? 'remove' : 'write'} the MCP entry in ${file}`,
  };
}

function preserveMode(file) {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return 0o600;
  }
}

function writeTextPreservingMode(file, text) {
  const mode = preserveMode(file);
  atomicWriteText(file, text);
  // atomicWriteText creates the file as 0o600. Put the previous mode back when one existed.
  if (mode !== 0o600) {
    try {
      chmodSync(file, mode);
    } catch {
      // The content write already succeeded.
    }
  }
}

function patchMcpJson(
  file,
  { uninstall, includeType = true, rootKey = 'mcpServers', command = resolveNodeBin(), args = [SERVER_MJS] }
) {
  let doc = {};
  if (statExists(file)) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Refusing to patch invalid JSON at ${file}: ${err.message}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error(`Refusing to patch ${file}: root is not an object`);
    }
  }
  const servers = doc[rootKey];
  if (servers != null && (typeof servers !== 'object' || Array.isArray(servers))) {
    throw new Error(`Refusing to patch ${file}: ${rootKey} is not an object`);
  }
  if (uninstall) {
    if (!servers || !Object.prototype.hasOwnProperty.call(servers, MCP_NAME)) {
      return { changed: false };
    }
    delete servers[MCP_NAME];
  } else {
    doc[rootKey] = servers || {};
    const entry = {
      command,
      args,
      env: { VIDEO_ANNOTATOR_MODE: 'standalone' },
    };
    if (includeType) entry.type = 'stdio';
    doc[rootKey][MCP_NAME] = entry;
  }
  writeTextPreservingMode(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { changed: true };
}

function statExists(file) {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

function tomlEscape(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isOurTomlHeader(header) {
  if (!header) return false;
  const name = header.replace(/\s+/g, '');
  return (
    name === 'mcp_servers.video-annotator' ||
    name === 'mcp_servers."video-annotator"' ||
    name === "mcp_servers.'video-annotator'" ||
    name === 'mcp_servers.video-annotator.env' ||
    name === 'mcp_servers."video-annotator".env' ||
    name === "mcp_servers.'video-annotator'.env"
  );
}

function stripCodexServer(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      skipping = isOurTomlHeader(header[1].trim());
      if (skipping) continue;
    }
    if (skipping) continue;
    if (/^\s*mcp_servers\.(?:"video-annotator"|'video-annotator'|video-annotator)(?:\.|\s*=)/.test(line)) {
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return { eol, body: out.join(eol) };
}

function patchCodexToml(file, { uninstall, command = resolveNodeBin(), args = [SERVER_MJS] }) {
  const existed = statExists(file);
  const existing = existed ? readFileSync(file, 'utf8') : '';
  const { eol, body } = stripCodexServer(existing);
  const removed = body.replace(/\s+$/, '') !== existing.replace(/\s+$/, '');
  if (uninstall) {
    if (!existed || !removed) return { changed: false };
    writeTextPreservingMode(file, body ? `${body}${eol}` : '');
    return { changed: true };
  }
  const argsToml = args.map((a) => `"${tomlEscape(a)}"`).join(', ');
  const block = [
    '[mcp_servers.video-annotator]',
    `command = "${tomlEscape(command)}"`,
    `args = [${argsToml}]`,
    'tool_timeout_sec = 3600',
    '',
    '[mcp_servers.video-annotator.env]',
    'VIDEO_ANNOTATOR_MODE = "standalone"',
    '',
  ].join(eol);
  const next = body ? `${body}${eol}${eol}${block}` : block;
  writeTextPreservingMode(file, next);
  return { changed: true };
}

function spawnCli(bin, args) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (isWinBatch) {
    const q = (s) => (/[ \t"&()^<>|]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : String(s));
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${q(bin)} ${args.map(q).join(' ')}"`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function ensureCodexToolTimeout(file = join(homedir(), '.codex', 'config.toml'), timeoutSec = 3600) {
  if (!statExists(file)) return;
  try {
    const existing = readFileSync(file, 'utf8');
    const eol = existing.includes('\r\n') ? '\r\n' : '\n';
    const lines = existing.split(/\r?\n/);
    let inSection = false;
    let insertAt = -1;
    let hasTimeout = false;
    for (let i = 0; i < lines.length; i++) {
      const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(lines[i]);
      if (header) {
        const name = header[1].trim().replace(/\s+/g, '');
        if (
          name === 'mcp_servers.video-annotator' ||
          name === 'mcp_servers."video-annotator"' ||
          name === "mcp_servers.'video-annotator'"
        ) {
          inSection = true;
          insertAt = i + 1;
          continue;
        }
        if (inSection) break;
      } else if (inSection) {
        if (/^\s*tool_timeout_sec\s*=/.test(lines[i])) {
          hasTimeout = true;
          break;
        }
        if (lines[i].trim() !== '') insertAt = i + 1;
      }
    }
    if (inSection && !hasTimeout && insertAt !== -1) {
      lines.splice(insertAt, 0, `tool_timeout_sec = ${timeoutSec}`);
      writeTextPreservingMode(file, lines.join(eol));
    }
  } catch {}
}

function applyMcp(action) {
  if (action.action === 'cli-add' || action.action === 'cli-remove') {
    const first = spawnCli(action.bin, action.args);
    const combined = `${first.stdout || ''}\n${first.stderr || ''}\n${first.error?.message || ''}`;
    if (first.status === 0) {
      if (action.target === 'codex' && action.action === 'cli-add') ensureCodexToolTimeout();
      return { ok: true, detail: (first.stdout || first.stderr || 'ok').trim() };
    }
    const missing = /not found|does not exist|no such|unknown mcp|isn't configured|is not configured/i.test(combined);
    if (action.action === 'cli-remove' && missing) return { ok: true, detail: 'already absent' };
    const exists = /already exists|already configured|already added|already registered/i.test(combined);
    if (action.action === 'cli-add' && exists) {
      const removeArgs =
        action.target === 'claude' ? ['mcp', 'remove', '--scope', 'user', MCP_NAME] : ['mcp', 'remove', MCP_NAME];
      const removed = spawnCli(action.bin, removeArgs);
      if (removed.status !== 0 && !/not found|does not exist/i.test(`${removed.stdout || ''}\n${removed.stderr || ''}`)) {
        return { ok: false, detail: (removed.stderr || removed.stdout || 'remove failed').trim() };
      }
      const second = spawnCli(action.bin, action.args);
      if (second.status === 0) {
        if (action.target === 'codex') ensureCodexToolTimeout();
        return { ok: true, detail: 'replaced existing registration' };
      }
      return { ok: false, detail: (second.stderr || second.stdout || 'add failed').trim() };
    }
    return { ok: false, detail: combined.trim() || `exit ${first.status}` };
  }
  try {
    const uninstall = action.action === 'patch-remove';
    const command = action.mcpCommand || resolveNodeBin();
    const args = action.mcpArgs || [SERVER_MJS];
    const desktop = DESKTOP_MCP_TARGETS[action.target];
    const result =
      action.target === 'claude'
        ? patchMcpJson(action.file, { uninstall, includeType: true, rootKey: 'mcpServers', command, args })
        : desktop
          ? patchMcpJson(action.file, { uninstall, includeType: desktop.includeType, rootKey: desktop.rootKey, command, args })
          : patchCodexToml(action.file, { uninstall, command, args });
    return { ok: true, detail: result.changed ? `updated ${action.file}` : `no change in ${action.file}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

function claudeSettingsPath() {
  return join(homedir(), '.claude', 'settings.json');
}

function isOurClaudeHookGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(
    (h) =>
      h &&
      typeof h === 'object' &&
      typeof h.command === 'string' &&
      (h.command.includes('pre_invocation_hook.mjs') || h.command.includes('video-annotator hook'))
  );
}

function planClaudeSettings({ uninstall }) {
  const file = claudeSettingsPath();
  const mcpSpec = resolveMcpCommandSpec();
  return {
    target: 'claude',
    kind: 'settings',
    action: uninstall ? 'settings-remove' : 'settings-add',
    file,
    hookCmd: mcpSpec.hookCmd,
    ok: true,
    reason: uninstall
      ? `remove Video Annotator UserPromptSubmit hook from ${file}`
      : `register UserPromptSubmit hook and MCP_TOOL_TIMEOUT=3600000 in ${file}`,
  };
}

function patchClaudeSettings(file, { uninstall, hookCmd = resolveMcpCommandSpec().hookCmd }) {
  let doc = {};
  if (statExists(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Refusing to patch invalid JSON at ${file}: ${err.message}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error(`Refusing to patch ${file}: root is not an object`);
    }
  }
  if (uninstall) {
    const groups = doc.hooks?.UserPromptSubmit;
    if (!Array.isArray(groups)) return { changed: false };
    const next = groups.filter((g) => !isOurClaudeHookGroup(g));
    if (next.length === groups.length) return { changed: false };
    if (next.length === 0) {
      delete doc.hooks.UserPromptSubmit;
      if (Object.keys(doc.hooks).length === 0) delete doc.hooks;
    } else {
      doc.hooks.UserPromptSubmit = next;
    }
    writeTextPreservingMode(file, `${JSON.stringify(doc, null, 2)}\n`);
    return { changed: true };
  }

  let changed = false;
  if (!doc.env || typeof doc.env !== 'object' || Array.isArray(doc.env)) {
    doc.env = {};
  }
  const curTimeout = Number(doc.env.MCP_TOOL_TIMEOUT);
  if (!Number.isFinite(curTimeout) || curTimeout < 3_600_000) {
    doc.env.MCP_TOOL_TIMEOUT = '3600000';
    changed = true;
  }

  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) {
    doc.hooks = {};
  }
  if (!Array.isArray(doc.hooks.UserPromptSubmit)) {
    doc.hooks.UserPromptSubmit = [];
  }
  const desiredEntry = {
    hooks: [
      {
        type: 'command',
        command: hookCmd,
        timeout: 8,
      },
    ],
  };
  const existingIdx = doc.hooks.UserPromptSubmit.findIndex(isOurClaudeHookGroup);
  if (existingIdx === -1) {
    doc.hooks.UserPromptSubmit.push(desiredEntry);
    changed = true;
  } else {
    const prevCmd = doc.hooks.UserPromptSubmit[existingIdx]?.hooks?.[0]?.command;
    if (prevCmd !== hookCmd) {
      doc.hooks.UserPromptSubmit[existingIdx] = desiredEntry;
      changed = true;
    }
  }
  if (!changed) return { changed: false };
  writeTextPreservingMode(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { changed: true };
}

function detectInstalledNativePlugin(host) {
  if (host === 'claude') {
    const installedPath = join(homedir(), '.claude', 'plugins', 'installed_plugins.json');
    if (!statExists(installedPath)) return null;
    try {
      const doc = JSON.parse(readFileSync(installedPath, 'utf8'));
      const plugins = doc?.plugins && typeof doc.plugins === 'object' ? doc.plugins : null;
      if (!plugins) return null;
      let settingsEnabled = null;
      const settingsPath = claudeSettingsPath();
      if (statExists(settingsPath)) {
        try {
          const sdoc = JSON.parse(readFileSync(settingsPath, 'utf8'));
          if (sdoc?.enabledPlugins && typeof sdoc.enabledPlugins === 'object') {
            settingsEnabled = sdoc.enabledPlugins;
          }
        } catch {}
      }
      for (const [pluginKey, entries] of Object.entries(plugins)) {
        if (pluginKey !== MCP_NAME && !pluginKey.startsWith(`${MCP_NAME}@`)) continue;
        if (Array.isArray(entries) && entries.length === 0) continue;
        if (settingsEnabled && settingsEnabled[pluginKey] === false) continue;
        return { pluginKey, source: installedPath };
      }
    } catch {}
    return null;
  }
  if (host === 'codex') {
    const codexHome = (process.env.CODEX_HOME || '').trim() || join(homedir(), '.codex');
    const cacheDir = join(codexHome, 'plugins', 'cache');
    if (!statExists(cacheDir)) return null;
    try {
      for (const market of readdirSync(cacheDir)) {
        const pluginDir = join(cacheDir, market, MCP_NAME);
        if (statExists(pluginDir)) {
          return { pluginKey: `${MCP_NAME}@${market}`, source: pluginDir };
        }
      }
    } catch {}
    return null;
  }
  return null;
}

function describe(action) {
  if (action.kind === 'conflict') {
    return `${action.target}: SKIP — ${action.reason}`;
  }
  if (action.kind === 'skill') {
    if (action.action === 'symlink' || action.action === 'copy' || action.action === 'refresh-copy') {
      const note = action.note ? ` (${action.note})` : '';
      return `${action.target} skill: ${action.action} ${action.path} <- ${action.from}${note}`;
    }
    if (action.action === 'unlink' || action.action === 'remove-copy') {
      return `${action.target} skill: ${action.action} ${action.path}`;
    }
    if (action.action === 'already-linked' || action.action === 'absent') {
      return `${action.target} skill: ${action.action} (${action.path})`;
    }
    return `${action.target} skill: REFUSE ${action.path} — ${action.reason}`;
  }
  if (action.kind === 'settings') {
    return `${action.target} settings: ${action.reason}`;
  }
  if (action.command) return `${action.target} mcp: ${action.command}`;
  return `${action.target} mcp: ${action.reason}`;
}

async function cmdSetup(flags, positionals) {
  const target = positionals[0];
  if (!target || !['claude', 'claude-desktop', 'codex', 'cursor', 'vscode', 'windsurf', 'all'].includes(target)) {
    fail('setup requires <claude|claude-desktop|codex|cursor|vscode|windsurf|all>. Run video-annotator --help.');
  }
  if (positionals.length > 1) fail(`Unexpected argument: ${positionals[1]}`);
  const hosts =
    target === 'all'
      ? [
          'claude',
          ...(statExists(dirname(claudeDesktopConfigPath())) ? ['claude-desktop'] : []),
          'codex',
          ...(statExists(dirname(cursorMcpConfigPath())) ? ['cursor'] : []),
          ...(statExists(dirname(vscodeMcpConfigPath())) ? ['vscode'] : []),
          ...(statExists(dirname(windsurfMcpConfigPath())) ? ['windsurf'] : []),
        ]
      : [target];
  const dryRun = Boolean(flags['dry-run']);
  const uninstall = Boolean(flags.uninstall);
  const force = Boolean(flags.force);
  const actions = [];
  for (const host of hosts) {
    if (!uninstall && !force && (host === 'claude' || host === 'codex')) {
      const nativePlugin = detectInstalledNativePlugin(host);
      if (nativePlugin) {
        actions.push({
          target: host,
          kind: 'conflict',
          action: 'skip-plugin-installed',
          pluginKey: nativePlugin.pluginKey,
          source: nativePlugin.source,
          ok: true,
          reason:
            `native ${host} plugin '${nativePlugin.pluginKey}' is already installed (${nativePlugin.source}). ` +
            `Use either the native plugin OR 'setup ${host}' (not both) to avoid duplicate MCP/skill registrations. ` +
            `Pass --force to override, or run 'setup ${host} --uninstall' to clean up manual config.`,
        });
        continue;
      }
    }
    if (host === 'claude' || host === 'codex' || host === 'cursor') {
      actions.push(planSkill(host, { uninstall }));
    }
    actions.push(mcpCliPlan(host, { uninstall }));
    if (host === 'claude') {
      actions.push(planClaudeSettings({ uninstall }));
    }
  }
  for (const action of actions) process.stdout.write(`${describe(action)}\n`);
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ dryRun, uninstall, force, targets: hosts, actions }, null, 2)}\n`
    );
  }
  if (dryRun) {
    process.exit(actions.every((action) => action.ok) ? 0 : 1);
  }
  let failed = false;
  for (const action of actions) {
    if (action.kind === 'conflict') {
      continue;
    }
    if (!action.ok) {
      failed = true;
      process.stderr.write(`skipped: ${describe(action)}\n`);
      continue;
    }
    try {
      if (action.kind === 'skill') {
        applySkill(action);
        process.stdout.write(`done: ${describe(action)}\n`);
      } else if (action.kind === 'settings') {
        const result = patchClaudeSettings(action.file, {
          uninstall: action.action === 'settings-remove',
          hookCmd: action.hookCmd,
        });
        process.stdout.write(
          `done: ${describe(action)} (${result.changed ? `updated ${action.file}` : `no change in ${action.file}`})\n`
        );
      } else {
        const result = applyMcp(action);
        if (!result.ok) {
          failed = true;
          process.stderr.write(`failed: ${describe(action)}\n${result.detail}\n`);
        } else {
          process.stdout.write(`done: ${describe(action)}${result.detail ? ` (${result.detail})` : ''}\n`);
        }
      }
    } catch (err) {
      failed = true;
      process.stderr.write(`failed: ${describe(action)}\n${err.message}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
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
  const extracted = await extractAnnotationFrames(meta, items, { referenceVideoPath: refVideo });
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

async function cmdQc(flags, positionals) {
  if (positionals.length !== 1) fail('qc requires <video_path>.');
  const { analyzeVideoQC } = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'qc.mjs')).href);
  const report = await analyzeVideoQC(resolve(positionals[0]), { forceRefresh: Boolean(flags.force) });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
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

const parsed = parseArgs(process.argv.slice(2));
if (parsed.cmd === 'setup') {
  await cmdSetup(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'mcp') {
  if (parsed.positionals.length || Object.keys(parsed.flags).length) {
    fail('mcp takes no arguments. Run video-annotator --help.');
  }
  await cmdMcp();
} else if (parsed.cmd === 'hook') {
  await cmdHook();
} else if (parsed.cmd === 'watch') {
  await cmdWatch(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'wait') {
  await cmdWait(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'list') {
  await cmdList(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'extract') {
  await cmdExtract(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'qc') {
  await cmdQc(parsed.flags, parsed.positionals);
} else if (parsed.cmd === 'status') {
  await cmdStatus(parsed.positionals);
} else {
  await cmdOpen(parsed.flags, parsed.positionals);
}
