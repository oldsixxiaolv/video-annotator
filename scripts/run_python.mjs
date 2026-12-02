#!/usr/bin/env node
/**
 * Cross-platform Python 3 launcher for Antigravity hooks and MCP servers.
 *
 * - Resolves a real working Python 3 interpreter across Windows, macOS, and Linux
 *   (skipping broken Windows Store `WindowsApps\python3.exe` stubs).
 * - Enforces UTF-8 stdio (`PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8`) so Unicode
 *   timecodes (`→`), CJK text, and emoji badges (`💬`) never trigger `cp1252`/`gbk` errors.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function buildEnv() {
  const base = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  if (!IS_WIN) {
    const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/miniconda3/bin'];
    const cur = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
    base.PATH = [...extra, cur].join(delimiter);
  }
  return base;
}

function isWorkingPython(cmd, prefixArgs, env) {
  try {
    execFileSync(cmd, [...prefixArgs, '-c', 'import sys; assert sys.version_info >= (3, 10)'], {
      env,
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function resolvePython(env) {
  const custom = (process.env.VIDEO_ANNOTATOR_PYTHON || '').trim();
  if (custom && isWorkingPython(custom, [], env)) {
    return { cmd: custom, prefixArgs: [] };
  }
  if (IS_WIN) {
    for (const [cmd, prefixArgs] of [
      ['python', []],
      ['py', ['-3']],
      ['python3', []],
    ]) {
      if (isWorkingPython(cmd, prefixArgs, env)) return { cmd, prefixArgs };
    }
    return { cmd: 'python', prefixArgs: [] };
  }
  for (const cand of [
    '/opt/miniconda3/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    'python3',
    'python',
  ]) {
    if ((cand.startsWith('/') ? existsSync(cand) : true) && isWorkingPython(cand, [], env)) {
      return { cmd: cand, prefixArgs: [] };
    }
  }
  return { cmd: 'python3', prefixArgs: [] };
}

const rawArgs = process.argv.slice(2);
if (rawArgs.length === 0) {
  process.stderr.write('Usage: node run_python.mjs <script.py> [args...]\n');
  process.exit(2);
}

const firstArg = rawArgs[0];
const resolvedFirst = firstArg.startsWith('-')
  ? firstArg
  : isAbsolute(firstArg)
    ? firstArg
    : resolve(REPO_ROOT, firstArg);
const env = buildEnv();
const { cmd, prefixArgs } = resolvePython(env);

const child = spawn(cmd, [...prefixArgs, resolvedFirst, ...rawArgs.slice(1)], {
  stdio: 'inherit',
  env,
});

child.on('error', (err) => {
  process.stderr.write(`Failed to launch Python (${cmd}): ${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
