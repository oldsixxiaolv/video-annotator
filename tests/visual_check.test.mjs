import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractAnnotationFrames } from '../lib/exporter.mjs';
import { resolveMediaBin } from '../lib/ffmpeg_installer.mjs';
import { correlateEventsWithTime, parseGenericEvents } from '../lib/playwright_trace.mjs';
import { probeVideo } from '../lib/probe.mjs';
import { analyzeVideoQC } from '../lib/qc.mjs';
import { compareVideos } from '../lib/vision_core.mjs';
import { runVisualCheck } from '../lib/visual_check.mjs';
import { VideoAnnotatorMCP } from '../mcp_server/server.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = join(REPO_ROOT, 'bin', 'video-annotator.mjs');
const FLICKER_BUG = join(REPO_ROOT, 'examples', 'playwright-flicker-demo', 'ui-flicker-bug.mp4');
const FLICKER_FIXED = join(REPO_ROOT, 'examples', 'playwright-flicker-demo', 'ui-fixed.mp4');
const FLICKER_TRACE = join(REPO_ROOT, 'examples', 'playwright-flicker-demo', 'trace.zip');
const DEMO_V2 = join(REPO_ROOT, 'samples', 'demo-v2.mp4');

test('parseGenericEvents accepts array & wrapper object, preserves component/source, rejects invalid input', () => {
  const arrResult = parseGenericEvents([
    { time: 1.2, action: 'mount', component: 'PricingBadge', source: 'src/Pricing.tsx:42', duration_ms: 80 },
  ]);
  assert.ok(Array.isArray(arrResult.actions));
  assert.equal(arrResult.actions.length, 1);
  assert.equal(arrResult.actions[0].component, 'PricingBadge');
  assert.equal(arrResult.actions[0].source, 'src/Pricing.tsx:42');
  assert.equal(arrResult.actions[0].start_time_sec, 1.2);

  const dir = mkdtempSync(join(tmpdir(), 'va-generic-events-'));
  try {
    const eventsFile = join(dir, 'events.json');
    writeFileSync(
      eventsFile,
      JSON.stringify({
        events: [
          { time: 0.8, action: 'gsap.to', component: '#cta-card', source: 'index.html:118' },
        ],
        errors: [{ time: 0.85, level: 'error', message: 'Layout shift detected' }],
      }),
      'utf-8'
    );
    const wrapped = parseGenericEvents(eventsFile);
    assert.equal(wrapped.actions.length, 1);
    assert.equal(wrapped.actions[0].component, '#cta-card');
    assert.equal(wrapped.actions[0].source, 'index.html:118');
    assert.equal(wrapped.page_errors.length, 1);
    assert.equal(wrapped.page_errors[0].message, 'Layout shift detected');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.throws(() => parseGenericEvents({ nope: true }), /events|array/i);
  assert.throws(() => parseGenericEvents('not-a-valid-path-xyz-12345.json'));
});

test('correlateEventsWithTime pins a simulated defect to generic events with component/source', () => {
  const parsed = parseGenericEvents([
    { time: 1.0, action: 'mount', component: 'HeroCard', source: 'src/Hero.tsx:19' },
    { time: 2.5, action: 'gsap.to', component: 'FooterCTA', source: 'src/Footer.tsx:88' },
  ]);
  const ctx = correlateEventsWithTime(parsed, 1.05);
  assert.ok(ctx);
  const actions = Array.isArray(ctx.nearby_actions) ? ctx.nearby_actions : Array.isArray(ctx.actions) ? ctx.actions : [];
  assert.ok(actions.length >= 1, `expected nearby action in ${JSON.stringify(ctx)}`);
  assert.equal(actions[0].component, 'HeroCard');
  assert.equal(actions[0].source, 'src/Hero.tsx:19');
});

test('runVisualCheck detects aba_flicker with trace & against diff, passes on ui-fixed.mp4', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'va-vc-diff-'));
  try {
    const tmpBug = join(outDir, 'ui-flicker-bug.mp4');
    const tmpFixed = join(outDir, 'ui-fixed.mp4');
    const tmpTrace = join(outDir, 'trace.zip');
    copyFileSync(FLICKER_BUG, tmpBug);
    copyFileSync(FLICKER_FIXED, tmpFixed);
    copyFileSync(FLICKER_TRACE, tmpTrace);

    const failRes = await runVisualCheck(tmpBug, {
      againstPath: tmpFixed,
      tracePath: tmpTrace,
      renderStrips: false,
      outputDir: join(outDir, 'out'),
      failOn: ['aba_flicker'],
    });
    assert.equal(failRes.status, 'fail');
    assert.ok(failRes.failed_checks.includes('aba_flicker'));
    assert.ok(failRes.probe?.width > 0 && failRes.probe?.fps > 0);
    assert.ok(failRes.defects?.defects?.some((d) => d.kind === 'aba_flicker'));
    assert.ok(failRes.diff, 'expected diff object when againstPath is supplied');

    const passRes = await runVisualCheck(tmpFixed, {
      renderStrips: false,
      outputDir: join(outDir, 'out'),
      failOn: ['aba_flicker'],
    });
    assert.equal(passRes.status, 'pass');
    assert.deepEqual(passRes.failed_checks, []);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('CLI video-annotator check exits 0 on clean and 1 on --fail-on hit', async () => {
  const okRun = await execFileAsync(process.execPath, [CLI_BIN, 'check', FLICKER_FIXED, '--no-strips', '--fail-on', 'aba_flicker'], {
    timeout: 30000,
  });
  const okJson = JSON.parse(okRun.stdout);
  assert.equal(okJson.status, 'pass');

  let exitCode = 0;
  let stdout = '';
  try {
    await execFileAsync(
      process.execPath,
      [CLI_BIN, 'check', FLICKER_BUG, '--trace', FLICKER_TRACE, '--no-strips', '--fail-on', 'aba_flicker'],
      { timeout: 30000 }
    );
  } catch (err) {
    exitCode = err.code;
    stdout = err.stdout || '';
  }
  assert.equal(exitCode, 1);
  const failJson = JSON.parse(stdout);
  assert.equal(failJson.status, 'fail');
  assert.ok(failJson.failed_checks.includes('aba_flicker'));
});

test('extractAnnotationFrames generates 3-frame span_strip_path for ranged annotation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-span-strip-'));
  try {
    const vp = join(dir, 'demo-v2.mp4');
    copyFileSync(DEMO_V2, vp);
    const meta = await probeVideo(vp);
    const frames = await extractAnnotationFrames(
      meta,
      [
        {
          id: 'span1',
          time: 0.2,
          end_time: Math.min(meta.duration, 1.2),
          frame: Math.round(0.2 * meta.fps),
          status: 'open',
          text: 'Check motion across span',
        },
        {
          id: 'single1',
          time: 0.2,
          frame: Math.round(0.2 * meta.fps),
          status: 'open',
          text: 'Single frame note',
        },
      ],
      { maxWidth: 640 }
    );
    assert.equal(frames.length, 2);
    assert.ok(frames[0].span_strip_path, 'expected span_strip_path on ranged annotation');
    assert.ok(existsSync(frames[0].span_strip_path), 'span_strip_path PNG must exist');
    assert.ok(statSync(frames[0].span_strip_path).size > 500);
    assert.equal(frames[1].span_strip_path, undefined, 'single-frame note must not generate span_strip_path');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server exposes verify_video_render as tool #10', async () => {
  const mcp = new VideoAnnotatorMCP();
  const listResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const names = (listResp.result?.tools || []).map((t) => t.name);
  assert.equal(names.length, 10, `expected 10 tools, got ${JSON.stringify(names)}`);
  assert.ok(names.includes('verify_video_render'));
});

test('remotion-regression-pr fixture catches $49->$48 typo with component attribution and ignores CRF26 re-encode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-remotion-pr-'));
  try {
    const fx = join(REPO_ROOT, 'examples', 'remotion-regression-pr');
    const v1 = join(dir, 'v1-baseline.mp4');
    const v1Crf = join(dir, 'v1-reencode-crf26.mp4');
    const v2 = join(dir, 'v2-regression.mp4');
    const events = join(dir, 'events.json');
    copyFileSync(join(fx, 'v1-baseline.mp4'), v1);
    copyFileSync(join(fx, 'v1-reencode-crf26.mp4'), v1Crf);
    copyFileSync(join(fx, 'v2-regression.mp4'), v2);
    copyFileSync(join(fx, 'events.json'), events);

    const failRes = await runVisualCheck(v2, {
      againstPath: v1,
      eventsPath: events,
      renderStrips: false,
      outputDir: join(dir, 'out-fail'),
      failOn: ['localized_change', 'outside_roi_side_effect'],
    });
    assert.equal(failRes.status, 'fail');
    assert.deepEqual(failRes.failed_checks, ['localized_change']);
    assert.equal(failRes.diff?.verdict, 'localized_change');
    assert.equal(failRes.defects?.summary?.total, 0);
    assert.equal(
      failRes.diff?.changed_segments?.[0]?.causal_context?.triggering_action?.component,
      'PricingCard'
    );

    const passRes = await runVisualCheck(v1Crf, {
      againstPath: v1,
      eventsPath: events,
      renderStrips: false,
      outputDir: join(dir, 'out-pass'),
      failOn: ['localized_change', 'outside_roi_side_effect'],
    });
    assert.equal(passRes.status, 'pass');
    assert.deepEqual(passRes.failed_checks, []);
    assert.equal(passRes.diff?.verdict, 'identical');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeVideoQC unifies temporal defects (flicker/stall/jump with bbox) for UI QC button', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-qc-unified-'));
  try {
    const bugQc = await analyzeVideoQC(FLICKER_BUG, { forceRefresh: true, dataDir: dir });
    assert.equal(bugQc.summary.flickers, 1);
    assert.equal(bugQc.summary.stalls, 1);
    assert.equal(bugQc.summary.jumps, 1);
    const flicker = bugQc.issues.find((i) => i.kind === 'flicker');
    assert.ok(flicker?.bbox_norm && flicker.bbox_norm.w > 0, 'flicker QC issue must carry bbox_norm for +Note');

    const okQc = await analyzeVideoQC(FLICKER_FIXED, { forceRefresh: true, dataDir: dir });
    assert.equal(okQc.summary.flickers, 0);
    assert.equal(okQc.summary.stalls, 0);
    assert.equal(okQc.summary.jumps, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compareVideos reports brief flicker & caption drift on calm 9:16 social video as localized_change (not fake retime_only)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-social-diff-'));
  try {
    const ffmpegBin = await resolveMediaBin('ffmpeg');
    const v1 = join(dir, 'reel_v1.mp4');
    const v2 = join(dir, 'reel_v2.mp4');
    const bg = 'color=c=0x111827:s=360x640:r=30:d=8,drawbox=x=24:y=110:w=312:h=260:color=0x1e293b:t=fill';
    const vf1 = [
      "drawbox=x=32:y=72:w=296:h=36:color=0xf8fafc:t=fill:enable='not(between(n,90,91))'",
      "drawbox=x=40:y=486:w=280:h=30:color=0xfacc15:t=fill:enable='not(between(n,150,162))'",
      "drawbox=x=40:y=586:w=280:h=30:color=0xfacc15:t=fill:enable='between(n,150,162)'",
    ].join(',');
    const vf2 = [
      'drawbox=x=32:y=72:w=296:h=36:color=0xf8fafc:t=fill',
      'drawbox=x=40:y=486:w=280:h=30:color=0xfacc15:t=fill',
    ].join(',');
    await execFileAsync(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', bg, '-vf', vf1, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v1]);
    await execFileAsync(ffmpegBin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', bg, '-vf', vf2, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v2]);

    const diff = await compareVideos(v1, v2, { outputDir: join(dir, 'diff') });
    assert.equal(diff.verdict, 'localized_change', `expected localized_change, got ${diff.verdict}`);
    assert.equal(diff.retimes.length, 0, 'in-place flicker/caption fixes must not trigger fake auto-retime');
    assert.ok(diff.changed_segments.length >= 2, `expected both flicker & caption drift segments, got ${JSON.stringify(diff.changed_segments)}`);
    assert.ok(diff.changed_segments.some((s) => s.start_time <= 3.1 && s.end_time >= 2.95));
    assert.ok(diff.changed_segments.some((s) => s.start_time <= 5.1 && s.end_time >= 5.3));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
