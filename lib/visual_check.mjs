/**
 * Unified visual check pipeline (pure Node.js 20+ ESM, zero runtime deps).
 * Composes probe + temporal defect scan (+ optional Playwright trace / generic events)
 * + optional A/B diff + optional FFmpeg QC into one gateable JSON result.
 */
import { resolve } from 'node:path';
import { expandTilde } from './fs_atomic.mjs';
import { probeVideo } from './probe.mjs';
import { analyzeVideoQC } from './qc.mjs';
import { detectTemporalDefects } from './temporal_defects.mjs';
import { compareVideos } from './vision_core.mjs';

function normalizeFailOn(failOn) {
  if (Array.isArray(failOn)) {
    return failOn.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof failOn === 'string') {
    return failOn.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Run a unified visual check on a rendered video.
 *
 * @param {string} videoPath
 * @param {object} [opts]
 */
export async function runVisualCheck(
  videoPath,
  {
    againstPath = null,
    tracePath = null,
    eventsPath = null,
    includeQc = false,
    renderStrips = false,
    outputDir = null,
    allowExternalOutput = false,
    maxFrames = 600,
    scanWidth = 240,
    failOn = [],
  } = {}
) {
  const targetPath = resolve(expandTilde(String(videoPath || '')));
  const meta = await probeVideo(targetPath);

  const defects = await detectTemporalDefects(meta.path, {
    tracePath: tracePath || null,
    eventsPath: eventsPath || null,
    maxFrames,
    scanWidth,
    renderStrips: Boolean(renderStrips),
    outputDir: outputDir || null,
    allowExternalOutput: Boolean(allowExternalOutput),
  });

  let diff = null;
  let resolvedAgainst = null;
  if (againstPath) {
    resolvedAgainst = resolve(expandTilde(String(againstPath)));
    diff = await compareVideos(resolvedAgainst, meta.path, {
      outputDir: outputDir || null,
      allowExternalOutput: Boolean(allowExternalOutput),
    });
  }

  let qc = null;
  if (includeQc) {
    qc = await analyzeVideoQC(meta.path, { forceRefresh: false });
  }

  const rules = normalizeFailOn(failOn);
  const failedChecks = [];
  const defectKinds = new Set(defects.defects.map((d) => d.kind));
  const diffChanged = Boolean(diff && !diff.identical && !diff.content_identical_after_retime);
  const qcAlertCount = qc?.summary?.alert_count || 0;
  const hasQcError = Boolean(qc?.issues?.some((i) => i.severity === 'error'));

  for (const rule of rules) {
    if (defectKinds.has(rule)) {
      failedChecks.push(rule);
    } else if (diff && (rule === diff.verdict || (rule === 'any_change' && diffChanged))) {
      failedChecks.push(rule);
    } else if (rule === 'qc_error' && hasQcError) {
      failedChecks.push(rule);
    } else if (rule === 'qc_alert' && qcAlertCount > 0) {
      failedChecks.push(rule);
    }
  }

  const hasWarn =
    defects.summary.status === 'fail' ||
    diffChanged ||
    qcAlertCount > 0;
  const status = failedChecks.length > 0 ? 'fail' : hasWarn ? 'warn' : 'pass';

  return {
    video_path: meta.path,
    against_path: resolvedAgainst,
    status,
    failed_checks: failedChecks,
    probe: {
      width: meta.width,
      height: meta.height,
      fps: meta.fps,
      duration: meta.duration,
    },
    defects,
    diff,
    qc,
  };
}
