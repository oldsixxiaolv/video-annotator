/**
 * Reproducibly renders the 3-second 1280x720@30fps Remotion-style pricing clips:
 *   - v1-baseline.mp4       (Pro plan: "$49" / mo, subtle 14px body label "14ms" safe)
 *   - v1-reencode-crf26.mp4 (exact v1 re-encoded at CRF 26 — proves 0 false positives)
 *   - v2-regression.mp4     (single-digit typo "$49" -> "$48" + subtle 10x14px copy change)
 *
 * Uses local Chromium (same discovery as tests/browser_smoke.mjs) + FFmpeg.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('Chrome/Chromium not found. Set CHROME_BIN to regenerate fixtures.');
}

function buildHtml({ priceText, bodyBadge }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 1280px; height: 720px; overflow: hidden; background: #fafafa; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; color: #09090b; }
  .wrap { width: 1280px; height: 720px; padding: 68px 84px; display: flex; flex-direction: column; justify-content: space-between; }
  .eyebrow { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: #71717a; }
  h1 { font-size: 46px; font-weight: 700; letter-spacing: -0.03em; margin: 10px 0 8px; }
  .sub { font-size: 18px; color: #52525b; margin: 0 0 38px; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
  .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 14px; padding: 30px; display: flex; flex-direction: column; gap: 14px; }
  .card.featured { border: 1.5px solid #09090b; }
  .tier { font-size: 15px; font-weight: 600; color: #3f3f46; display: flex; justify-content: space-between; align-items: center; }
  .tag { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; padding: 3px 8px; border-radius: 999px; background: #09090b; color: #fff; }
  .price-row { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; }
  .price { font-size: 54px; font-weight: 700; letter-spacing: -0.04em; line-height: 1; font-variant-numeric: tabular-nums; }
  .unit { font-size: 15px; color: #71717a; }
  .desc { font-size: 14.5px; color: #52525b; line-height: 1.55; margin: 4px 0 12px; }
  ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 10px; font-size: 14px; color: #3f3f46; }
  li::before { content: "—"; margin-right: 10px; color: #a1a1aa; }
  .btn { margin-top: 18px; padding: 12px 16px; border-radius: 8px; font-size: 14px; font-weight: 600; text-align: center; background: #f4f4f5; color: #09090b; border: 1px solid #e4e4e7; }
  .card.featured .btn { background: #09090b; color: #fff; border-color: #09090b; }
  .foot { display: flex; justify-content: space-between; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; color: #71717a; padding-top: 22px; border-top: 1px solid #e4e4e7; }
</style>
</head>
<body>
  <div class="wrap">
    <div>
      <div class="eyebrow">Q1 Product Launch · PricingScene.tsx</div>
      <h1>Simple plans for teams shipping video.</h1>
      <p class="sub">Predictable rendering costs with full local control and reproducible CI diffs.</p>
      <div class="grid">
        <div class="card">
          <div class="tier">Starter</div>
          <div class="price-row"><span class="price">$0</span><span class="unit">/ month</span></div>
          <p class="desc">Local CLI &amp; single-repo checks for solo builders.</p>
          <ul>
            <li>Unlimited local renders</li>
            <li>Frame-accurate review UI</li>
            <li>MIT open source license</li>
          </ul>
          <div class="btn">Get started</div>
        </div>
        <div class="card featured">
          <div class="tier">Pro <span class="tag">Popular</span></div>
          <div class="price-row"><span class="price" data-testid="pro-price">${priceText}</span><span class="unit">/ month</span></div>
          <p class="desc">${bodyBadge}</p>
          <ul>
            <li>Automated PR visual diff</li>
            <li>Causal component mapping</li>
            <li>Offline HTML review reports</li>
          </ul>
          <div class="btn">Start free trial</div>
        </div>
        <div class="card">
          <div class="tier">Team</div>
          <div class="price-row"><span class="price">$149</span><span class="unit">/ month</span></div>
          <p class="desc">Shared baseline artifacts across release branches.</p>
          <ul>
            <li>Multi-branch baselines</li>
            <li>Priority runner concurrency</li>
            <li>Custom retention policies</li>
          </ul>
          <div class="btn">Contact sales</div>
        </div>
      </div>
    </div>
    <div class="foot">
      <span>acme-video · v2.4.0</span>
      <span>1280×720 · 30 fps · H.264</span>
    </div>
  </div>
</body>
</html>`;
}

function renderPng(chromeBin, htmlPath, pngPath) {
  execFileSync(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--window-size=1280,720',
      `--screenshot=${pngPath}`,
      `file://${htmlPath}`,
    ],
    { stdio: 'pipe' }
  );
}

function encodeClip(pngPath, mp4Path, crf = 18) {
  execFileSync(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-loop', '1', '-i', pngPath,
      '-t', '3',
      '-r', '30',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', String(crf),
      '-movflags', '+faststart',
      '-an',
      mp4Path,
    ],
    { stdio: 'pipe' }
  );
}

const chromeBin = findChrome();
const tmp = mkdtempSync(join(tmpdir(), 'va-remotion-fixture-'));
try {
  mkdirSync(OUT_DIR, { recursive: true });
  const v1Html = join(tmp, 'v1.html');
  const v2Html = join(tmp, 'v2.html');
  const v1Png = join(tmp, 'v1.png');
  const v2Png = join(tmp, 'v2.png');

  writeFileSync(v1Html, buildHtml({
    priceText: '$49',
    bodyBadge: 'Built for daily Remotion & CI rendering.',
  }));
  // Realistic single-digit regression in PricingCard ("$49" -> "$48", ~18x28px glyph change)
  writeFileSync(v2Html, buildHtml({
    priceText: '$48',
    bodyBadge: 'Built for daily Remotion & CI rendering.',
  }));

  renderPng(chromeBin, v1Html, v1Png);
  renderPng(chromeBin, v2Html, v2Png);

  const v1Mp4 = join(OUT_DIR, 'v1-baseline.mp4');
  const v1Crf26Mp4 = join(OUT_DIR, 'v1-reencode-crf26.mp4');
  const v2Mp4 = join(OUT_DIR, 'v2-regression.mp4');

  encodeClip(v1Png, v1Mp4, 18);
  execFileSync(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-i', v1Mp4,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', '26',
      '-movflags', '+faststart',
      '-an',
      v1Crf26Mp4,
    ],
    { stdio: 'pipe' }
  );
  encodeClip(v2Png, v2Mp4, 18);
  console.log('Generated:', v1Mp4, v1Crf26Mp4, v2Mp4);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
