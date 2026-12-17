#!/usr/bin/env node
/**
 * Sync the real Video Annotator workbench (`web/` + `samples/`) into `docs/playground/`
 * so the zero-install GitHub Pages playground runs the exact same UI and features
 * as the local / Antigravity Sidecar workbench.
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const WEB_DIR = join(REPO_ROOT, 'web');
const SAMPLES_DIR = join(REPO_ROOT, 'samples');
const OUT_DIR = join(REPO_ROOT, 'docs', 'playground');
const OUT_JS_DIR = join(OUT_DIR, 'js');
const OUT_SAMPLES_DIR = join(OUT_DIR, 'samples');

export function renderPlaygroundHtml(rawWebIndexHtml) {
  const shimTag = '<script src="./playground-shim.js"></script>';
  if (!rawWebIndexHtml.includes('<script type="module" src="./js/app.js"></script>')) {
    throw new Error('web/index.html missing <script type="module" src="./js/app.js"></script>');
  }
  let out = rawWebIndexHtml.replace(
    '<script type="module" src="./js/app.js"></script>',
    () => `${shimTag}\n<script type="module" src="./js/app.js"></script>`
  );
  if (!out.includes('rel="icon"') && out.includes('</title>')) {
    out = out.replace('</title>', '</title>\n<link rel="icon" type="image/svg+xml" href="../assets/logo.svg" />');
  }
  return out;
}

export function syncDocsPlayground() {
  mkdirSync(OUT_JS_DIR, { recursive: true });
  mkdirSync(OUT_SAMPLES_DIR, { recursive: true });

  const rawHtml = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
  writeFileSync(join(OUT_DIR, 'index.html'), renderPlaygroundHtml(rawHtml), 'utf8');
  cpSync(join(WEB_DIR, 'styles.css'), join(OUT_DIR, 'styles.css'), { force: true });

  const expectedJs = new Set(readdirSync(join(WEB_DIR, 'js')).filter((f) => f.endsWith('.js')));
  for (const existing of readdirSync(OUT_JS_DIR)) {
    if (!expectedJs.has(existing)) rmSync(join(OUT_JS_DIR, existing), { force: true });
  }
  for (const f of expectedJs) {
    cpSync(join(WEB_DIR, 'js', f), join(OUT_JS_DIR, f), { force: true });
  }

  for (const sample of ['demo-v1.mp4', 'demo-v2.mp4']) {
    cpSync(join(SAMPLES_DIR, sample), join(OUT_SAMPLES_DIR, sample), { force: true });
  }

  return { jsCount: expectedJs.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { jsCount } = syncDocsPlayground();
  console.log(`sync_docs_playground: synced web/ (${jsCount} JS modules) + samples/ -> docs/playground/`);
}
