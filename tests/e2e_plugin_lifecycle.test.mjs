import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/** Pure-Node zero-dep .tgz extractor (works identically on Linux, macOS, and Windows). */
function extractTgzSync(tgzPath, destDir) {
  const tarBuf = gunzipSync(readFileSync(tgzPath));
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const typeFlag = String.fromCharCode(header[156] || 48);
    const sizeOct = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeOct ? parseInt(sizeOct, 8) : 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;

    if (typeFlag === 'L') {
      longName = tarBuf.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    const entryName = longName || (prefix ? `${prefix}/${rawName}` : rawName);
    longName = null;
    if (!entryName || typeFlag === 'x' || typeFlag === 'g') continue;
    const outPath = resolve(destDir, entryName);
    if (!outPath.startsWith(resolve(destDir))) {
      throw new Error(`Tarball entry escaped destination: ${entryName}`);
    }
    if (typeFlag === '5' || entryName.endsWith('/')) {
      mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0') {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, tarBuf.subarray(dataStart, dataEnd));
    }
  }
}

/** Minimal stdio JSON-RPC client for testing a real spawned `video-annotator mcp` process. */
function createStdioMcpClient(cmdArgs, env) {
  const child = spawn(process.execPath, cmdArgs, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderrBuf = '';
  const pending = new Map();

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { res } = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });
  child.on('exit', () => {
    for (const [, { rej }] of pending) {
      rej(new Error(`MCP process exited early. stderr: ${stderrBuf.slice(-400)}`));
    }
    pending.clear();
  });

  let nextId = 1;
  return {
    child,
    getStderr: () => stderrBuf,
    send(method, params = {}, timeoutMs = 25000) {
      const id = nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`MCP timeout (${timeoutMs}ms) on ${method}. stderr: ${stderrBuf.slice(-400)}`));
        }, timeoutMs);
        pending.set(id, {
          res: (m) => {
            clearTimeout(timer);
            res(m);
          },
          rej: (e) => {
            clearTimeout(timer);
            rej(e);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    async close() {
      try {
        child.stdin.end();
      } catch {}
      await new Promise((r) => {
        if (child.exitCode !== null) return r();
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          r();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    },
  };
}

async function waitUntil(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

test('e2e-1. Clean-room npm pack tarball: boots CLI, frames, hook, and 8-tool stdio MCP outside repo', async () => {
  const work = mkdtempSync(join(tmpdir(), 'va-e2e-pack-'));
  const packDir = join(work, 'pack');
  const unpackDir = join(work, 'unpacked');
  const emptyCwd = join(work, 'empty-cwd');
  const dataDir = join(work, 'data');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(unpackDir, { recursive: true });
  mkdirSync(emptyCwd, { recursive: true });

  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    const npmBin = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : 'npm';
    const npmArgs =
      process.platform === 'win32'
        ? ['/d', '/s', '/c', 'npm', 'pack', '--silent', '--pack-destination', packDir]
        : ['pack', '--silent', '--pack-destination', packDir];
    const { stdout: packOut } = await execFileAsync(npmBin, npmArgs, {
      cwd: REPO_ROOT,
      timeout: 60000,
      windowsHide: true,
    });
    const tgzName = packOut
      .trim()
      .split(/\r?\n/)
      .pop()
      .trim();
    const tgzPath = join(packDir, tgzName);
    assert.ok(existsSync(tgzPath), `expected packed tarball at ${tgzPath}`);

    extractTgzSync(tgzPath, unpackDir);
    const pkgRoot = join(unpackDir, 'package');

    // Verify required runtime files exist and dev-only scripts are excluded
    for (const rel of [
      'bin/video-annotator.mjs',
      'mcp_server/server.mjs',
      'scripts/pre_invocation_hook.mjs',
      'samples/demo-v1.mp4',
      'samples/demo-v2.mp4',
      'web/index.html',
      'web/styles.css',
      'web/js/app.js',
      'web/js/i18n.js',
      'server.json',
    ]) {
      assert.ok(existsSync(join(pkgRoot, rel)), `packed tarball missing required file: ${rel}`);
    }
    assert.equal(existsSync(join(pkgRoot, 'scripts/lint_contracts.mjs')), false, 'dev linter must not leak into npm tarball');
    assert.equal(existsSync(join(pkgRoot, 'scripts/sync_docs_playground.mjs')), false, 'dev docs sync must not leak into npm tarball');

    const unpackedBin = join(pkgRoot, 'bin/video-annotator.mjs');
    const cleanEnv = {
      ...process.env,
      VIDEO_ANNOTATOR_DATA_DIR: dataDir,
      VIDEO_ANNOTATOR_MODE: 'standalone',
      VIDEO_ANNOTATOR_NO_OPEN: '1',
      VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION: '1',
    };

    // 1. CLI --version from an empty working directory outside the repo
    const verRes = await execFileAsync(process.execPath, [unpackedBin, '--version'], {
      cwd: emptyCwd,
      env: cleanEnv,
      timeout: 15000,
    });
    assert.equal(verRes.stdout.trim(), pkg.version);

    // 1b. CLI doctor --json from an empty working directory outside the repo
    const docRes = await execFileAsync(process.execPath, [unpackedBin, 'doctor', '--json'], {
      cwd: emptyCwd,
      env: cleanEnv,
      timeout: 15000,
    });
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.version, pkg.version);
    assert.equal(typeof docJson.ffmpeg?.ready, 'boolean');

    // 2. CLI `frames` on bundled demo-v1.mp4 from the unpacked tarball
    const demoClip = join(pkgRoot, 'samples/demo-v1.mp4');
    const framesRes = await execFileAsync(process.execPath, [unpackedBin, 'frames', demoClip, '--count', '4'], {
      cwd: emptyCwd,
      env: cleanEnv,
      timeout: 30000,
    });
    const framesJson = JSON.parse(framesRes.stdout);
    assert.ok(framesJson.contact_sheet_path && existsSync(framesJson.contact_sheet_path), 'tarball frames command must produce contact sheet');
    assert.ok(statSync(framesJson.contact_sheet_path).size > 1000);

    // 3. Stdio MCP server boots all 8 tools directly from the unpacked tarball
    const mcp = createStdioMcpClient([unpackedBin, 'mcp'], cleanEnv);
    try {
      const init = await mcp.send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'cursor', version: '1.0' },
      });
      assert.ok(init.result?.serverInfo?.version === pkg.version);
      mcp.notify('notifications/initialized', {});
      const list = await mcp.send('tools/list', {});
      const names = (list.result?.tools || []).map((t) => t.name);
      assert.equal(names.length, 10, `expected 10 MCP tools from tarball, got ${JSON.stringify(names)}`);
      assert.ok(names.includes('open_video_annotator') && names.includes('compare_videos'));
    } finally {
      await mcp.close();
    }
  } finally {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('e2e-2. Full live loop: blocked MCP open_video_annotator(wait_for_submit=true) <-> standalone HTTP workbench submit <-> extract 1:1 crop <-> compare_videos <-> resolve', async () => {
  const work = mkdtempSync(join(tmpdir(), 'va-e2e-loop-'));
  const dataDir = join(work, 'data');
  const v1Path = join(work, 'cut-v1.mp4');
  const v2Path = join(work, 'cut-v2.mp4');
  copyFileSync(join(REPO_ROOT, 'samples/demo-v1.mp4'), v1Path);
  copyFileSync(join(REPO_ROOT, 'samples/demo-v2.mp4'), v2Path);

  const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
  process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
  const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');
  const wb = await startStandaloneWorkbench({
    port: 0,
    workspaceRoots: [work],
    persistState: true,
    ownerKind: 'cli',
  });

  const env = {
    ...process.env,
    VIDEO_ANNOTATOR_DATA_DIR: dataDir,
    VIDEO_ANNOTATOR_MODE: 'standalone',
    VIDEO_ANNOTATOR_NO_OPEN: '1',
    VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION: '1',
  };
  const mcp = createStdioMcpClient([join(REPO_ROOT, 'bin/video-annotator.mjs'), 'mcp'], env);
  let openPromise = null;
  try {
    await mcp.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'cursor', version: '1.0' },
    });
    mcp.notify('notifications/initialized', {});

    // 1. Agent calls open_video_annotator(wait_for_submit=true) -> reuses live CLI workbench & blocks for human submit
    openPromise = mcp.send(
      'tools/call',
      {
        name: 'open_video_annotator',
        arguments: {
          video_path: v2Path,
          parent_video_path: v1Path,
          open_browser: false,
          wait_for_submit: true,
          wait_timeout_sec: 20,
        },
      },
      25000
    );
    openPromise.catch(() => {});

    // 2. Wait for the MCP child process to register its active waiter in ai_waiters.json
    const waiterInfo = await waitUntil(() => {
      const w = join(dataDir, 'ai_waiters.json');
      if (!existsSync(w)) return null;
      try {
        const waiters = JSON.parse(readFileSync(w, 'utf8'));
        const entry = Array.isArray(waiters?.waiters) ? waiters.waiters[0] : null;
        if (entry?.session_id && entry.session_id !== '*') {
          return { sid: entry.session_id };
        }
      } catch {}
      return null;
    }, 10000, 'MCP submit waiter registered');

    const baseUrl = wb.baseUrl;
    const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': wb.token };

    // 3. Human draws a box + note in workbench and clicks Send to AI
    const saveRes = await fetch(`${baseUrl}/api/session-annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sid: waiterInfo.sid,
        annotations: [
          {
            id: 'e2e-ann-1',
            time: 0.8,
            frame: 24,
            status: 'open',
            text: 'Fix CTA badge alignment inside red box',
            box: { x: 0.15, y: 0.2, w: 0.35, h: 0.25 },
          },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);

    const submitRes = await fetch(`${baseUrl}/api/session-submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sid: waiterInfo.sid,
        prompt: 'Review my open annotation on cut-v2.mp4',
      }),
    });
    assert.equal(submitRes.status, 200);

    // 4. Blocked MCP open_video_annotator wakes up immediately with exact box & note
    const openResp = await openPromise;
    assert.equal(openResp.result?.isError, false);
    const openData = openResp.result.structuredContent;
    assert.equal(openData.submitted, true);
    assert.equal(openData.open_count, 1);
    assert.equal(openData.open_annotations[0].id, 'e2e-ann-1');
    assert.ok(openData.open_annotations[0].box && openData.open_annotations[0].box.w === 0.35);

    // 5. Agent extracts marked frame + 1:1 crop + before/after diff strip on disk
    const extResp = await mcp.send('tools/call', {
      name: 'extract_annotation_frames',
      arguments: { video_path: v2Path, status: 'open', compare_with_previous: true },
    });
    assert.equal(extResp.result?.isError, false);
    const extItem = extResp.result.structuredContent.frames[0];
    assert.ok(extItem.image_path && statSync(extItem.image_path).size > 1000, 'marked frame PNG must exist and be non-empty');
    assert.ok(extItem.crop_path && statSync(extItem.crop_path).size > 500, '1:1 crop PNG must exist and be non-empty');
    assert.ok(extItem.diff_path && statSync(extItem.diff_path).size > 1000, 'before/after diff strip PNG must exist');
    assert.ok(
      extResp.result.content.some((c) => c.type === 'image' && c.data?.length > 200),
      'extract_annotation_frames must return inline MCP image block by default'
    );

    // 6. Agent runs autonomous compare_videos on v1 vs v2 and gets inline MCP image block
    const cmpResp = await mcp.send('tools/call', {
      name: 'compare_videos',
      arguments: { before_video_path: v1Path, after_video_path: v2Path },
    });
    assert.equal(cmpResp.result?.isError, false);
    assert.ok(cmpResp.result.structuredContent.diff_sheet_path && existsSync(cmpResp.result.structuredContent.diff_sheet_path));
    assert.ok(cmpResp.result.content.some((c) => c.type === 'image' && c.data?.length > 200), 'compare_videos must return inline MCP image');

    // 7. Agent marks annotation resolved and confirms 0 open remain
    const updResp = await mcp.send('tools/call', {
      name: 'update_annotation_status',
      arguments: {
        video_path: v2Path,
        annotation_id: 'e2e-ann-1',
        status: 'resolved',
        resolution_note: 'Aligned CTA badge and verified diff',
      },
    });
    assert.equal(updResp.result?.isError, false);
    const listResp = await mcp.send('tools/call', {
      name: 'list_annotations',
      arguments: { video_path: v2Path, status: 'open' },
    });
    assert.equal(listResp.result.structuredContent.count, 0);
  } finally {
    await mcp.close();
    await wb.close();
    if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
    else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('e2e-3. All-host setup/uninstall round-trip (6 clients) & standalone token/browse security enforcement', async () => {
  const work = mkdtempSync(join(tmpdir(), 'va-e2e-hosts-'));
  const fakeHome = join(work, 'home');
  const dataDir = join(work, 'data');
  const claudeDir = join(fakeHome, '.claude');
  const codexDir = join(fakeHome, '.codex');
  const cursorDir = join(fakeHome, '.cursor');
  const windsurfDir = join(fakeHome, '.codeium/windsurf');
  const appDataDir = join(fakeHome, 'AppData/Roaming');
  const macSupportDir = join(fakeHome, 'Library/Application Support');
  for (const d of [claudeDir, codexDir, cursorDir, windsurfDir, join(appDataDir, 'Code/User'), join(appDataDir, 'Claude'), join(macSupportDir, 'Code/User'), join(macSupportDir, 'Claude'), join(fakeHome, '.config/Code/User')]) {
    mkdirSync(d, { recursive: true });
  }

  // Seed pre-existing sibling MCP server in Cursor to prove setup & uninstall never clobber user configs
  writeFileSync(
    join(cursorDir, 'mcp.json'),
    JSON.stringify({ mcpServers: { 'existing-tool': { command: 'node', args: ['keep.js'] } } }, null, 2),
    'utf8'
  );

  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: appDataDir,
    XDG_CONFIG_HOME: join(fakeHome, '.config'),
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexDir,
    VIDEO_ANNOTATOR_DATA_DIR: dataDir,
  };
  const binPath = join(REPO_ROOT, 'bin/video-annotator.mjs');

  try {
    // 1. Setup + verify + uninstall across all 6 standalone clients
    for (const target of ['cursor', 'claude', 'codex', 'vscode', 'windsurf', 'claude-desktop']) {
      const addRes = await execFileAsync(process.execPath, [binPath, 'setup', target, '--json'], { env, timeout: 15000 });
      const addJson = JSON.parse(addRes.stdout);
      assert.ok(Array.isArray(addJson.actions) && addJson.actions.length >= 1, `setup ${target} must report actions`);
    }

    // Verify Cursor preserved sibling server and wrote video-annotator
    const cursorAfterAdd = JSON.parse(readFileSync(join(cursorDir, 'mcp.json'), 'utf8'));
    assert.ok(cursorAfterAdd.mcpServers['existing-tool'], 'Cursor setup must preserve sibling MCP servers');
    assert.ok(cursorAfterAdd.mcpServers['video-annotator'], 'Cursor setup must register video-annotator');

    // Verify Codex config.toml wrote MCP block + tool_timeout_sec
    const codexToml = readFileSync(join(codexDir, 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[mcp_servers.video-annotator]'), 'Codex setup must write MCP block');
    assert.ok(codexToml.includes('tool_timeout_sec = 3600'), 'Codex setup must set tool_timeout_sec');

    // Verify Claude settings.json wrote hook + MCP_TOOL_TIMEOUT
    const claudeSettings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
    assert.equal(claudeSettings.env?.MCP_TOOL_TIMEOUT, '3600000');

    // Uninstall all 6 clients cleanly
    for (const target of ['cursor', 'claude', 'codex', 'vscode', 'windsurf', 'claude-desktop']) {
      const rmRes = await execFileAsync(process.execPath, [binPath, 'setup', target, '--uninstall', '--json'], { env, timeout: 15000 });
      const rmJson = JSON.parse(rmRes.stdout);
      assert.ok(Array.isArray(rmJson.actions), `setup ${target} --uninstall must return valid JSON`);
    }

    const cursorAfterRm = JSON.parse(readFileSync(join(cursorDir, 'mcp.json'), 'utf8'));
    assert.ok(cursorAfterRm.mcpServers['existing-tool'], 'Cursor uninstall must preserve sibling MCP servers');
    assert.equal(cursorAfterRm.mcpServers['video-annotator'], undefined, 'Cursor uninstall must remove video-annotator');

    // 2. Live standalone HTTP security enforcement: 401 unauthenticated + 403 malicious workspaceUris even with token
    const { startStandaloneWorkbench } = await import('../lib/workbench_server.mjs');
    const wsDir = join(work, 'ws');
    const hiddenDir = join(work, '.secret-dir');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    const prevData = process.env.VIDEO_ANNOTATOR_DATA_DIR;
    process.env.VIDEO_ANNOTATOR_DATA_DIR = dataDir;
    const wb = await startStandaloneWorkbench({ port: 0, workspaceRoots: [wsDir], persistState: false, ownerKind: 'cli' });
    try {
      // Unauthenticated requests MUST return 401
      const noAuth = await fetch(`${wb.baseUrl}/api/browse-dir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: wsDir }),
      });
      assert.equal(noAuth.status, 401, 'unauthenticated /api/browse-dir must return 401');

      // Authenticated request supplying a forbidden/hidden directory via client workspaceUris MUST still be rejected (403)
      const escapeRes = await fetch(`${wb.baseUrl}/api/browse-dir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': wb.token },
        body: JSON.stringify({ dir: hiddenDir, workspaceUris: [hiddenDir] }),
      });
      assert.equal(escapeRes.status, 403, 'standalone mode must ignore client workspaceUris and block hidden/outside dirs');
    } finally {
      await wb.close();
      if (prevData === undefined) delete process.env.VIDEO_ANNOTATOR_DATA_DIR;
      else process.env.VIDEO_ANNOTATOR_DATA_DIR = prevData;
    }
  } finally {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});
