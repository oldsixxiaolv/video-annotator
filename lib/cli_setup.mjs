/**
 * Client setup & uninstall planner/applier for Claude Code, Claude Desktop, Codex,
 * Cursor, VS Code, and Windsurf.
 */
import { spawnSync } from 'node:child_process';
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
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteText, canonicalRealpathSync, safeRegularFileStat } from './fs_atomic.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SERVER_MJS = join(REPO_ROOT, 'mcp_server', 'server.mjs');
const HOOK_MJS = join(REPO_ROOT, 'scripts', 'pre_invocation_hook.mjs');
const SKILL_SRC = join(REPO_ROOT, 'skills', 'video-annotator');
const SKILL_NAME = 'video-annotator';
const MCP_NAME = 'video-annotator';
const MANAGED_MARKER = '.video-annotator-managed.json';
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const IS_NPX_CACHE = /[\\/]_npx[\\/]/.test(REPO_ROOT) || process.env.VIDEO_ANNOTATOR_FORCE_NPX === '1';

export function fail(message, code = 1) {
  process.stderr.write(`video-annotator: ${message}\n`);
  process.exit(code);
}

export function findExecutable(
  name,
  {
    platform = process.platform,
    pathEnv = process.env.PATH || '',
    pathExt = process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM',
  } = {}
) {
  const sep = platform === 'win32' ? ';' : delimiter;
  const exts = platform === 'win32' ? String(pathExt).split(';').filter(Boolean) : [''];
  const lowerName = String(name || '').toLowerCase();
  const hasKnownExt = platform === 'win32' && exts.some((ext) => lowerName.endsWith(ext.toLowerCase()));
  const candidates = hasKnownExt ? [''] : exts;
  for (const dir of String(pathEnv).split(sep).filter(Boolean)) {
    for (const ext of candidates) {
      const candidate = join(dir, platform === 'win32' ? `${name}${ext}` : name);
      try {
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (platform !== 'win32' && (st.mode & 0o111) === 0) continue;
        return candidate;
      } catch {
        // keep searching
      }
    }
  }
  return null;
}

function resolveCodexHome() {
  return (process.env.CODEX_HOME || '').trim() || join(homedir(), '.codex');
}

function resolveClaudeConfigDir() {
  return (process.env.CLAUDE_CONFIG_DIR || '').trim() || join(homedir(), '.claude');
}

function skillDest(host) {
  if (host === 'claude') return join(resolveClaudeConfigDir(), 'skills', SKILL_NAME);
  if (host === 'codex') return join(resolveCodexHome(), 'skills', SKILL_NAME);
  return join(homedir(), '.cursor', 'skills', SKILL_NAME);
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
  const file =
    host === 'claude'
      ? (process.env.CLAUDE_CONFIG_DIR || '').trim()
        ? join(resolveClaudeConfigDir(), '.claude.json')
        : join(homedir(), '.claude.json')
      : join(resolveCodexHome(), 'config.toml');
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

export function ensureCodexToolTimeout(file = join(resolveCodexHome(), 'config.toml'), timeoutSec = 3600) {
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
    if (action.target === 'codex' && action.action === 'cli-add') {
      try {
        mkdirSync(resolveCodexHome(), { recursive: true });
      } catch {}
    }
    const first = spawnCli(action.bin, action.args);
    const combined = `${first.stdout || ''}\n${first.stderr || ''}\n${first.error?.message || ''}`;
    if (first.status === 0) {
      if (action.target === 'codex' && action.action === 'cli-add') {
        ensureCodexToolTimeout(join(resolveCodexHome(), 'config.toml'));
      }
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
        if (action.target === 'codex') ensureCodexToolTimeout(join(resolveCodexHome(), 'config.toml'));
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
  return join(resolveClaudeConfigDir(), 'settings.json');
}

function isOurClaudeHookEntry(h) {
  return Boolean(
    h &&
      typeof h === 'object' &&
      typeof h.command === 'string' &&
      (h.command.includes('pre_invocation_hook.mjs') || h.command.includes('video-annotator hook'))
  );
}

function isOurClaudeHookGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(isOurClaudeHookEntry);
}

function planClaudeSettings({ uninstall, timeoutOnly = false }) {
  const file = claudeSettingsPath();
  const mcpSpec = resolveMcpCommandSpec();
  return {
    target: 'claude',
    kind: 'settings',
    action: uninstall ? 'settings-remove' : timeoutOnly ? 'settings-timeout-only' : 'settings-add',
    file,
    hookCmd: mcpSpec.hookCmd,
    ok: true,
    reason: uninstall
      ? `remove Video Annotator UserPromptSubmit hook and managed MCP_TOOL_TIMEOUT from ${file}`
      : timeoutOnly
        ? `ensure MCP_TOOL_TIMEOUT=3600000 in ${file} for native Claude plugin wait_for_submit`
        : `register UserPromptSubmit hook and MCP_TOOL_TIMEOUT=3600000 in ${file}`,
  };
}

function patchClaudeSettings(file, { uninstall, timeoutOnly = false, hookCmd = resolveMcpCommandSpec().hookCmd }) {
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
    let changed = false;
    const groups = doc.hooks?.UserPromptSubmit;
    if (Array.isArray(groups)) {
      const nextGroups = [];
      for (const g of groups) {
        if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) {
          nextGroups.push(g);
          continue;
        }
        const keptHooks = g.hooks.filter((h) => !isOurClaudeHookEntry(h));
        if (keptHooks.length !== g.hooks.length) changed = true;
        if (keptHooks.length > 0) {
          nextGroups.push(keptHooks.length === g.hooks.length ? g : { ...g, hooks: keptHooks });
        }
      }
      if (changed) {
        if (nextGroups.length === 0) {
          delete doc.hooks.UserPromptSubmit;
          if (Object.keys(doc.hooks).length === 0) delete doc.hooks;
        } else {
          doc.hooks.UserPromptSubmit = nextGroups;
        }
      }
    }
    if (
      doc.env &&
      typeof doc.env === 'object' &&
      !Array.isArray(doc.env) &&
      String(doc.env.MCP_TOOL_TIMEOUT) === '3600000'
    ) {
      delete doc.env.MCP_TOOL_TIMEOUT;
      if (Object.keys(doc.env).length === 0) delete doc.env;
      changed = true;
    }
    if (!changed) return { changed: false };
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

  if (timeoutOnly) {
    if (!changed) return { changed: false };
    writeTextPreservingMode(file, `${JSON.stringify(doc, null, 2)}\n`);
    return { changed: true };
  }

  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) {
    doc.hooks = {};
  }
  if (!Array.isArray(doc.hooks.UserPromptSubmit)) {
    doc.hooks.UserPromptSubmit = [];
  }
  const desiredHook = {
    type: 'command',
    command: hookCmd,
    timeout: 8,
  };
  const desiredEntry = {
    hooks: [desiredHook],
  };
  const existingIdx = doc.hooks.UserPromptSubmit.findIndex(isOurClaudeHookGroup);
  if (existingIdx === -1) {
    doc.hooks.UserPromptSubmit.push(desiredEntry);
    changed = true;
  } else {
    const existingGroup = doc.hooks.UserPromptSubmit[existingIdx];
    const hookIdx = existingGroup.hooks.findIndex(isOurClaudeHookEntry);
    if (hookIdx !== -1 && existingGroup.hooks[hookIdx]?.command !== hookCmd) {
      existingGroup.hooks[hookIdx] = desiredHook;
      changed = true;
    }
  }
  if (!changed) return { changed: false };
  writeTextPreservingMode(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { changed: true };
}

function detectInstalledNativePlugin(host) {
  if (host === 'claude') {
    const installedPath = join(resolveClaudeConfigDir(), 'plugins', 'installed_plugins.json');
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
    const codexHome = resolveCodexHome();
    const cacheDir = join(codexHome, 'plugins', 'cache');
    if (!statExists(cacheDir)) return null;
    const hasCodexPluginManifest = (pluginDir) => {
      if (
        statExists(join(pluginDir, '.codex-plugin', 'plugin.json')) ||
        statExists(join(pluginDir, 'mcp_server', 'server.mjs'))
      ) {
        return true;
      }
      try {
        for (const ver of readdirSync(pluginDir)) {
          const verDir = join(pluginDir, ver);
          if (
            statExists(join(verDir, '.codex-plugin', 'plugin.json')) ||
            statExists(join(verDir, 'mcp_server', 'server.mjs'))
          ) {
            return true;
          }
        }
      } catch {}
      return false;
    };
    try {
      for (const market of readdirSync(cacheDir)) {
        const pluginDir = join(cacheDir, market, MCP_NAME);
        if (statExists(pluginDir) && hasCodexPluginManifest(pluginDir)) {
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
    if (action.action === 'skip-no-skill') {
      return `${action.target} skill: skipped (${action.note || 'no bundled SKILL.md'})`;
    }
    return `${action.target} skill: REFUSE ${action.path} — ${action.reason}`;
  }
  if (action.kind === 'settings') {
    return `${action.target} settings: ${action.reason}`;
  }
  if (action.command) return `${action.target} mcp: ${action.command}`;
  return `${action.target} mcp: ${action.reason}`;
}

export async function cmdSetup(flags, positionals) {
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
        if (host === 'claude') {
          actions.push(planClaudeSettings({ uninstall: false, timeoutOnly: true }));
        }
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
  const jsonOut = Boolean(flags.json);
  const logOut = jsonOut ? process.stderr : process.stdout;
  for (const action of actions) logOut.write(`${describe(action)}\n`);
  if (dryRun) {
    if (jsonOut) {
      process.stdout.write(
        `${JSON.stringify({ dryRun, uninstall, force, targets: hosts, actions }, null, 2)}\n`
      );
    }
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
        action.applied = true;
        logOut.write(`done: ${describe(action)}\n`);
      } else if (action.kind === 'settings') {
        const result = patchClaudeSettings(action.file, {
          uninstall: action.action === 'settings-remove',
          timeoutOnly: action.action === 'settings-timeout-only',
          hookCmd: action.hookCmd,
        });
        action.applied = true;
        action.changed = result.changed;
        logOut.write(
          `done: ${describe(action)} (${result.changed ? `updated ${action.file}` : `no change in ${action.file}`})\n`
        );
      } else {
        const result = applyMcp(action);
        if (!result.ok) {
          failed = true;
          action.applied = false;
          action.detail = result.detail;
          process.stderr.write(`failed: ${describe(action)}\n${result.detail}\n`);
        } else {
          action.applied = true;
          action.detail = result.detail;
          logOut.write(`done: ${describe(action)}${result.detail ? ` (${result.detail})` : ''}\n`);
        }
      }
    } catch (err) {
      failed = true;
      action.applied = false;
      action.detail = err.message;
      process.stderr.write(`failed: ${describe(action)}\n${err.message}\n`);
    }
  }
  if (jsonOut) {
    process.stdout.write(
      `${JSON.stringify({ dryRun, uninstall, force, ok: !failed, targets: hosts, actions }, null, 2)}\n`
    );
  }
  process.exit(failed ? 1 : 0);
}
