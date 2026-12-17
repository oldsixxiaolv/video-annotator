/**
 * Shared built-in v1/v2 demo clip seeder used by both `video-annotator demo` CLI
 * and the Workbench UI's 1-click "Load Built-in Demo" empty-state action.
 */
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeRegularFileStat } from './fs_atomic.mjs';
import { resolveDataDir } from './registry.mjs';
import { AnnotationStore } from './store.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export async function prepareBuiltInDemo() {
  const srcV1 = join(REPO_ROOT, 'samples', 'demo-v1.mp4');
  const srcV2 = join(REPO_ROOT, 'samples', 'demo-v2.mp4');
  if (!safeRegularFileStat(srcV1) || !safeRegularFileStat(srcV2)) {
    throw new Error('Built-in demo clips are missing from samples/.');
  }
  const demoDir = join(resolveDataDir(), 'demo');
  mkdirSync(demoDir, { recursive: true });
  const dstV1 = join(demoDir, 'demo-v1.mp4');
  const dstV2 = join(demoDir, 'demo-v2.mp4');
  const syncCopy = (src, dst) => {
    const sStat = safeRegularFileStat(src);
    const dStat = safeRegularFileStat(dst);
    if (!dStat || dStat.size !== sStat.size) cpSync(src, dst, { force: true });
  };
  syncCopy(srcV1, dstV1);
  syncCopy(srcV2, dstV2);

  const storeV1 = new AnnotationStore(dstV1, 30);
  if (storeV1.listSync().length === 0) {
    const now = new Date().toISOString();
    await storeV1.replaceAll([
      {
        id: 'demo-badge-align',
        time: 1.0,
        frame: 30,
        end_time: null,
        end_frame: null,
        tag: 'layout',
        text: 'Align top badge flush left with headline (-56px X, -18px Y)',
        box: { x: 0.105, y: 0.125, w: 0.27, h: 0.088 },
        target_box: { x: 0.061, y: 0.1, w: 0.27, h: 0.088 },
        arrow: null,
        strokes: null,
        color_sample: null,
        ref_image: null,
        status: 'needs_review',
        resolution_note: 'Shifted badge -56px X, -18px Y to align with the headline grid.',
        created_at: now,
        updated_at: now,
      },
      {
        id: 'demo-card-contrast',
        time: 1.0,
        frame: 30,
        end_time: null,
        end_frame: null,
        tag: 'visual',
        text: 'Boost dimmed latency card contrast & fix clipped subtitle',
        box: { x: 0.602, y: 0.468, w: 0.342, h: 0.258 },
        target_box: null,
        arrow: null,
        strokes: null,
        color_sample: null,
        ref_image: null,
        status: 'needs_review',
        resolution_note: 'Raised card contrast and unclipped "34 edge regions".',
        created_at: now,
        updated_at: now,
      },
    ]);
  }

  const storeV2 = new AnnotationStore(dstV2, 30);
  await storeV2.setParentVideo(dstV1);

  return { demoDir, v1Path: dstV1, v2Path: dstV2 };
}
