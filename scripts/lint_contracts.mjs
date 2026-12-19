#!/usr/bin/env node
/**
 * Executable repo contract linter for Video Annotator.
 * Replaces unstructured prose rules with hard, zero-dependency checks run in CI.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const errors = [];

function check(cond, msg) {
  if (!cond) errors.push(msg);
}

function readJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
}

// 1. ESM syntax check for all entrypoints + lib/*.mjs + modular web/ assets
const entrypoints = [
  'sidecars/workbench/main.mjs',
  'mcp_server/server.mjs',
  'lib/html_report.mjs',
  'scripts/pre_invocation_hook.mjs',
  'scripts/lint_contracts.mjs',
  'scripts/sync_docs_playground.mjs',
  'scripts/github_action_diff.mjs',
  'benchmarks/run_benchmark.mjs',
  'docs/playground/playground-shim.js',
  'bin/video-annotator.mjs',
];
for (const rel of entrypoints) {
  try {
    execFileSync(process.execPath, ['--check', join(REPO_ROOT, rel)], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Syntax check failed for ${rel}: ${String(err?.stderr || err?.message || err).trim()}`);
  }
}
for (const f of readdirSync(join(REPO_ROOT, 'lib'))) {
  if (!f.endsWith('.mjs')) continue;
  try {
    await import(pathToFileURL(join(REPO_ROOT, 'lib', f)).href);
  } catch (err) {
    errors.push(`Failed to import lib/${f}: ${err?.message || err}`);
  }
}
try {
  const html = readFileSync(join(REPO_ROOT, 'web/index.html'), 'utf8');
  check(html.includes('href="./styles.css"'), 'web/index.html must link ./styles.css');
  check(html.includes('src="./js/app.js"'), 'web/index.html must load ./js/app.js as ES module');
  check(existsSync(join(REPO_ROOT, 'web/styles.css')), 'web/styles.css is missing');
  const webJsFiles = readdirSync(join(REPO_ROOT, 'web/js')).filter((f) => f.endsWith('.js'));
  check(webJsFiles.length >= 5, `expected modular ES files under web/js/ (got ${webJsFiles.length})`);
    for (const f of webJsFiles) {
    try {
      execFileSync(process.execPath, ['--check', join(REPO_ROOT, 'web/js', f)], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`Syntax check failed for web/js/${f}: ${String(err?.stderr || err?.message || err).trim()}`);
    }
  }
  const { assembleSidecarInlineJs, createWorkbenchCore } = await import(
    pathToFileURL(join(REPO_ROOT, 'lib/workbench_server.mjs')).href
  );
  const inlineJs = assembleSidecarInlineJs();
  new vm.Script(inlineJs, { filename: 'sidecar-inline-bundle.js' });
  const sidecarHtml = createWorkbenchCore({ injectPreload: true, standaloneMode: false }).renderHtml();
  check(sidecarHtml.includes('<script src="/preload.js"></script>'), 'Sidecar HTML must load /preload.js');
  check(!sidecarHtml.includes('href="./styles.css"'), 'Sidecar HTML must inline styles.css for gateway compatibility');
  check(!sidecarHtml.includes('src="./js/app.js"'), 'Sidecar HTML must inline web/js/*.js for gateway compatibility');

  // Verify docs/playground/ stays 100% synced with web/ (run `node scripts/sync_docs_playground.mjs` after editing web/)
  const { renderPlaygroundHtml } = await import(
    pathToFileURL(join(REPO_ROOT, 'scripts/sync_docs_playground.mjs')).href
  );
  const pgDir = join(REPO_ROOT, 'docs/playground');
  check(existsSync(join(pgDir, 'index.html')), 'docs/playground/index.html missing (run node scripts/sync_docs_playground.mjs)');
  if (existsSync(join(pgDir, 'index.html'))) {
    const normNl = (s) => s.replace(/\r\n/g, '\n');
    check(
      normNl(readFileSync(join(pgDir, 'index.html'), 'utf8')) === normNl(renderPlaygroundHtml(html)),
      'docs/playground/index.html is out of sync with web/index.html — run: node scripts/sync_docs_playground.mjs'
    );
    check(
      normNl(readFileSync(join(pgDir, 'styles.css'), 'utf8')) === normNl(readFileSync(join(REPO_ROOT, 'web/styles.css'), 'utf8')),
      'docs/playground/styles.css is out of sync with web/styles.css — run: node scripts/sync_docs_playground.mjs'
    );
    for (const f of webJsFiles) {
      const dst = join(pgDir, 'js', f);
      check(
        existsSync(dst) && normNl(readFileSync(dst, 'utf8')) === normNl(readFileSync(join(REPO_ROOT, 'web/js', f), 'utf8')),
        `docs/playground/js/${f} is out of sync with web/js/${f} — run: node scripts/sync_docs_playground.mjs`
      );
    }
    const sha256File = (absPath) => createHash('sha256').update(readFileSync(absPath)).digest('hex');
    for (const sample of ['demo-v1.mp4', 'demo-v2.mp4']) {
      const srcSample = join(REPO_ROOT, 'samples', sample);
      const dstSample = join(pgDir, 'samples', sample);
      check(
        existsSync(srcSample) && existsSync(dstSample) && sha256File(dstSample) === sha256File(srcSample),
        `docs/playground/samples/${sample} SHA-256 is out of sync with samples/${sample} — run: node scripts/sync_docs_playground.mjs`
      );
    }
  }
} catch (err) {
  errors.push(`Web asset contract check failed: ${err?.message || err}`);
}

// 2. Zero external runtime dependencies & shipped package files
const pkg = readJson('package.json');
check(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'package.json must have zero runtime dependencies');
check(Array.isArray(pkg.files) && pkg.files.includes('skills/'), 'package.json "files" must include "skills/" so SKILL.md ships on npm');

// 2b. GitHub Action manifest contract
const actionYmlPath = join(REPO_ROOT, 'action.yml');
check(existsSync(actionYmlPath), 'action.yml must exist at repository root');
if (existsSync(actionYmlPath)) {
  const actionYml = readFileSync(actionYmlPath, 'utf8');
  const scriptRef = 'scripts/github_action_diff.mjs';
  check(actionYml.includes(scriptRef), `action.yml must reference ${scriptRef}`);
  check(existsSync(join(REPO_ROOT, scriptRef)), `action.yml referenced entrypoint ${scriptRef} is missing`);
}

// 3. Manifest & MCP Registry version/description parity
const manifests = [
  ['package.json', pkg.version],
  ['plugin.json', readJson('plugin.json').version],
  ['.claude-plugin/plugin.json', readJson('.claude-plugin/plugin.json').version],
  ['.claude-plugin/marketplace.json', readJson('.claude-plugin/marketplace.json').plugins?.[0]?.version],
  ['.codex-plugin/plugin.json', readJson('.codex-plugin/plugin.json').version],
  ['server.json', readJson('server.json').version],
  ['server.json#packages[0]', readJson('server.json').packages?.[0]?.version],
];
for (const [label, ver] of manifests) {
  check(ver === pkg.version, `Version drift: ${label} has '${ver}', expected '${pkg.version}'`);
}
if (existsSync(join(REPO_ROOT, 'docs/index.html'))) {
  const docsIdx = readFileSync(join(REPO_ROOT, 'docs/index.html'), 'utf8');
  const pillMatch = docsIdx.match(/class="ver-pill">v([^<]+)</);
  check(
    pillMatch?.[1] === pkg.version,
    `Version drift: docs/index.html ver-pill has '${pillMatch?.[1] || 'missing'}', expected '${pkg.version}'`
  );
}
if (existsSync(join(REPO_ROOT, 'docs/playground/playground-shim.js'))) {
  const shimSrc = readFileSync(join(REPO_ROOT, 'docs/playground/playground-shim.js'), 'utf8');
  const curMatch = shimSrc.match(/current_version:\s*'([^']+)'/);
  const latMatch = shimSrc.match(/latest_version:\s*'([^']+)'/);
  check(
    curMatch?.[1] === pkg.version,
    `Version drift: docs/playground/playground-shim.js current_version has '${curMatch?.[1] || 'missing'}', expected '${pkg.version}'`
  );
  check(
    latMatch?.[1] === pkg.version,
    `Version drift: docs/playground/playground-shim.js latest_version has '${latMatch?.[1] || 'missing'}', expected '${pkg.version}'`
  );
}
for (const docHtmlRel of ['docs/index.html', 'docs/install.html']) {
  const docAbs = join(REPO_ROOT, docHtmlRel);
  if (!existsSync(docAbs)) continue;
  const docHtml = readFileSync(docAbs, 'utf8');
  let scriptIdx = 0;
  for (const m of docHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
    if (typeMatch && !/^(?:text|application)\/(?:javascript|ecmascript)$/i.test(typeMatch[1].trim())) continue;
    if (!body.trim()) continue;
    scriptIdx += 1;
    try {
      new vm.Script(body, { filename: `${docHtmlRel}#script-${scriptIdx}` });
    } catch (err) {
      errors.push(`Inline script syntax error in ${docHtmlRel}#script-${scriptIdx}: ${err?.message || err}`);
    }
  }
}
const serverJson = readJson('server.json');
check(pkg.mcpName === serverJson.name, `mcpName mismatch: package.json='${pkg.mcpName}' vs server.json='${serverJson.name}'`);
check(
  typeof serverJson.description === 'string' && serverJson.description.length > 0 && serverJson.description.length <= 100,
  `server.json description must be 1..100 chars (got ${String(serverJson.description || '').length})`
);

// 4. MCP JSON Schema <-> Runtime Constants single-source-of-truth parity
const { TOOLS } = await import(pathToFileURL(join(REPO_ROOT, 'mcp_server/server.mjs')).href);
const { QC_DEFAULTS } = await import(pathToFileURL(join(REPO_ROOT, 'lib/qc.mjs')).href);
const { EXPORT_FORMATS } = await import(pathToFileURL(join(REPO_ROOT, 'lib/exporter.mjs')).href);
const { ANNOTATION_STATUSES } = await import(pathToFileURL(join(REPO_ROOT, 'lib/store.mjs')).href);
const { SAMPLE_STRATEGIES, VISION_DEFAULTS } = await import(pathToFileURL(join(REPO_ROOT, 'lib/vision_core.mjs')).href);

const toolByName = new Map(TOOLS.map((t) => [t.name, t]));
for (const tool of TOOLS) {
  check(tool.inputSchema?.additionalProperties === false, `MCP tool '${tool.name}' must set additionalProperties: false`);
}
const qcProps = toolByName.get('inspect_video_qc')?.inputSchema?.properties || {};
check(qcProps.scene_threshold?.default === QC_DEFAULTS.sceneThreshold, `inspect_video_qc.scene_threshold default drift`);
check(qcProps.black_min_sec?.default === QC_DEFAULTS.blackMinSec, `inspect_video_qc.black_min_sec default drift`);
check(qcProps.freeze_min_sec?.default === QC_DEFAULTS.freezeMinSec, `inspect_video_qc.freeze_min_sec default drift`);
check(qcProps.silence_min_sec?.default === QC_DEFAULTS.silenceMinSec, `inspect_video_qc.silence_min_sec default drift`);

const extProps = toolByName.get('extract_annotation_frames')?.inputSchema?.properties || {};
check(extProps.max_width?.default === VISION_DEFAULTS.maxWidth, `extract_annotation_frames.max_width default drift`);

const framesProps = toolByName.get('inspect_video_frames')?.inputSchema?.properties || {};
check(framesProps.count?.default === VISION_DEFAULTS.sampleCount, `inspect_video_frames.count default drift`);
check(framesProps.strategy?.default === VISION_DEFAULTS.strategy, `inspect_video_frames.strategy default drift`);
check(
  JSON.stringify(framesProps.strategy?.enum || []) === JSON.stringify([...SAMPLE_STRATEGIES]),
  `inspect_video_frames.strategy.enum drift`
);
check(framesProps.max_width?.default === VISION_DEFAULTS.maxWidth, `inspect_video_frames.max_width default drift`);

const diffProps = toolByName.get('compare_videos')?.inputSchema?.properties || {};
check(diffProps.top_k?.default === VISION_DEFAULTS.diffTopK, `compare_videos.top_k default drift`);
check(diffProps.pixel_threshold?.default === VISION_DEFAULTS.pixelThreshold, `compare_videos.pixel_threshold default drift`);
check(diffProps.max_width?.default === VISION_DEFAULTS.maxWidth, `compare_videos.max_width default drift`);

const exportEnum = toolByName.get('export_annotations')?.inputSchema?.properties?.format?.enum || [];
check(
  JSON.stringify(exportEnum) === JSON.stringify([...EXPORT_FORMATS]),
  `export_annotations.format.enum drift: ${JSON.stringify(exportEnum)} vs ${JSON.stringify(EXPORT_FORMATS)}`
);
const listStatusEnum = toolByName.get('list_annotations')?.inputSchema?.properties?.status?.enum || [];
check(
  JSON.stringify(listStatusEnum) === JSON.stringify([...ANNOTATION_STATUSES]),
  `list_annotations.status.enum drift`
);
const updStatusEnum = toolByName.get('update_annotation_status')?.inputSchema?.properties?.status?.enum || [];
check(
  JSON.stringify(updStatusEnum) === JSON.stringify([...ANNOTATION_STATUSES]),
  `update_annotation_status.status.enum drift`
);

// 5. Agent-facing docs <-> code parity (CLI commands, MCP tool names, frontmatter, stale fields)
const cliSrc = readFileSync(join(REPO_ROOT, 'bin/video-annotator.mjs'), 'utf8');
const validCliCmds = new Set(['open', 'help']);
for (const m of cliSrc.matchAll(/cmd === '([a-z0-9_-]+)'/g)) validCliCmds.add(m[1]);

const agentDocs = ['rules/AGENTS.md', 'skills/video-annotator/SKILL.md'].filter((p) => existsSync(join(REPO_ROOT, p)));
const knownToolNames = new Set(TOOLS.map((t) => t.name));

for (const rel of agentDocs) {
  const full = join(REPO_ROOT, rel);
  const text = readFileSync(full, 'utf8');
  const bytes = statSync(full).size;

  check(!text.includes('pre_render_snapshot'), `${rel} references stale field 'pre_render_snapshot' (actual field: last_snapshot)`);

  for (const m of text.matchAll(/`video-annotator[ \t]+([a-z0-9_-]+)/g)) {
    const sub = m[1];
    if (sub === 'skill' || sub === 'mcp' || sub === 'open' || sub === 'setup' || validCliCmds.has(sub)) continue;
    errors.push(`${rel} references unknown CLI subcommand 'video-annotator ${sub}'`);
  }

  for (const m of text.matchAll(/`((?:open|list|extract|update|export|inspect|compare)_[a-z_]+)\(/g)) {
    check(knownToolNames.has(m[1]), `${rel} references unknown MCP tool '${m[1]}'`);
  }

  if (rel.endsWith('SKILL.md')) {
    check(/^---\r?\n(?:[\s\S]*?\r?\n)?name:\s*\S+[\s\S]*?\r?\ndescription:\s*\S+[\s\S]*?\r?\n---/.test(text), `${rel} must have valid YAML frontmatter with name and description`);
  }

  if (rel === 'rules/AGENTS.md') {
    check(bytes <= 400, `rules/AGENTS.md exceeds 400B pruned root budget (${bytes}B)`);
  }
  check(!text.includes('window.sidecar.'), `${rel} leaks internal frontend API 'window.sidecar.*'`);
  check(!text.includes('MCP_TOOL_TIMEOUT'), `${rel} restates setup implementation detail 'MCP_TOOL_TIMEOUT'`);
}

// 6. Manifests must not point to deleted skill directories
const codexPlugin = readJson('.codex-plugin/plugin.json');
if (typeof codexPlugin.skills === 'string' && codexPlugin.skills.trim()) {
  check(existsSync(join(REPO_ROOT, codexPlugin.skills)), `.codex-plugin/plugin.json points to missing skills dir '${codexPlugin.skills}'`);
}

// 7. README link hygiene: forbid custom URI schemes (cursor://, vscode://, etc.) that GitHub's HTML sanitizer strips
for (const readmeRel of ['README.md', 'README.zh-CN.md']) {
  if (!existsSync(join(REPO_ROOT, readmeRel))) continue;
  const rText = readFileSync(join(REPO_ROOT, readmeRel), 'utf8');
  const declaredIds = new Set([...rText.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const hrefValues = [
    ...[...rText.matchAll(/\bhref="([^"]+)"/gi)].map((m) => m[1]),
    ...[...rText.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
  ];
  for (const href of hrefValues) {
    if (href.startsWith('#')) {
      const frag = href.slice(1);
      check(
        declaredIds.has(frag),
        `${readmeRel} fragment link '${href}' must match an explicit id="${frag}" anchor so GitHub, npm, and IDE previews all scroll reliably`
      );
      continue;
    }
    if (href.startsWith('./') || href.startsWith('../') || href.startsWith('/')) {
      const cleanRel = href.split(/[?#]/)[0].replace(/^\.\//, '');
      if (cleanRel && !href.startsWith('/')) {
        check(
          existsSync(join(REPO_ROOT, cleanRel)),
          `${readmeRel} links to missing local file '${href}'`
        );
      }
      continue;
    }
    check(
      /^https?:\/\/|^mailto:/i.test(href),
      `${readmeRel} contains non-HTTPS link '${href.slice(0, 60)}' (GitHub sanitizer strips custom URI schemes like cursor:// or vscode://)`
    );
  }
  check(
    !rText.includes('oldsixxiaolv.github.io/video-annotator'),
    `${readmeRel} should use canonical HTTPS Pages URL https://github.lvyihang.top/video-annotator/ instead of HTTP-redirecting oldsixxiaolv.github.io`
  );
}
if (existsSync(join(REPO_ROOT, 'docs/index.html'))) {
  const docsHtml = readFileSync(join(REPO_ROOT, 'docs/index.html'), 'utf8');
  check(
    !docsHtml.includes('oldsixxiaolv.github.io/video-annotator'),
    'docs/index.html should use canonical HTTPS Pages URL https://github.lvyihang.top/video-annotator/'
  );
}

if (errors.length > 0) {
  for (const e of errors) console.error(`LINT FAIL: ${e}`);
  process.exit(1);
}
console.log(
  `lint_contracts: OK (${TOOLS.length} MCP tools, ${manifests.length} manifests @ v${pkg.version}, ${agentDocs.length} agent doc(s) checked)`
);
