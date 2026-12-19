# Video Annotator Benchmarks

Reproducible real-data benchmarks using only the bundled sample clips (`samples/demo-v1.mp4` and `samples/demo-v2.mp4`, 1280×720, 30 fps, 3 s) plus FFmpeg-synthesized variants generated on the fly (CRF re-encodes, typo-sized `drawbox` edits, and a 60 s concatenation). Nothing is downloaded; no external API is called.

## Reproduce

```bash
# Human-readable tables (default: 3 runs per scenario, median reported)
node benchmarks/run_benchmark.mjs

# Machine-readable JSON output
node benchmarks/run_benchmark.mjs --json

# More repetitions per scenario, keeping temp artifacts for inspection
node benchmarks/run_benchmark.mjs --runs 5 --keep
```

## Token formula disclosure

Vision-token numbers below are **formula estimates for comparison only** (no LLM API was called):

- **OpenAI (`detail: high`)**: fit inside `2048×2048`, downscale shortest side to `<= 768`, then `85 + 170 * ceil(w/512) * ceil(h/512)`.
- **Anthropic Claude**: downscale so long edge `<= 1568 px` and area `<= 1,150,000 px`, then `ceil(w * h / 750)`.

## Reference run

- **Date**: `2026-12-19T05:01:54.744Z`
- **OS / CPU**: `darwin 24.6.0 arm64` · Apple M1 Max ×10
- **Runtime**: Node `v26.12.1` · `ffmpeg version 9.0.2 Copyright (c) 2000-2026 the FFmpeg developers`
- **Repetitions**: `3` runs/scenario (median reported; warm-up run excluded)

### A. Overview efficiency (`naive 1 fps PNG` vs `inspectVideoFrames`)

| Clip | Method | Images | Bytes | OpenAI tok (est.) | Claude tok (est.) | ms (median) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `demo-v2.mp4` (3 s) | naive 1 fps PNG | 3 | 595.3 KiB (`609,591 B`) | 3,315 | 3,687 | 108 |
| `demo-v2.mp4` (3 s) | contact sheet (`1278×240` jpeg, 3 tiles) | 1 | 54.2 KiB (`55,472 B`) | 595 | 409 | 527 |
| `long-60s.mp4` (60 s) | naive 1 fps PNG | 60 | 12.31 MiB (`12,909,260 B`) | 66,300 | 73,740 | 1,175 |
| `long-60s.mp4` (60 s) | contact sheet (`1280×540` jpeg, 12 tiles) | 1 | 132.5 KiB (`135,662 B`) | 1,105 | 922 | 3,511 |

Measured reductions vs naive 1 fps PNG:

- **`demo-v2.mp4` (3 s)**: `-66.7%` images · `-90.9%` bytes · `-82.1%` OpenAI tok · `-88.9%` Claude tok (scan: 90 frames @ 30 fps, 0 peaks, 1 `mpdecimate` distinct state, 0 black intervals skipped)
- **`long-60s.mp4` (60 s)**: `-98.3%` images · `-98.9%` bytes · `-98.3%` OpenAI tok · `-98.7%` Claude tok (scan: 120 frames @ 2 fps, 12 peaks, 20 `mpdecimate` distinct states, 0 black intervals skipped)

### B. Visual regression diff (`compareVideos`, `topK: 6`, 90 scanned frames/pair)

| Pair | Expect | Verdict | Match | ms (median) | Segs | Regions | Max px % | Max 8×8 diff | First segment bbox (px) | Sheet |
| --- | --- | --- | :-: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| byte-identical copy (`demo-v1` → `demo-v1-copy`) | no change | `identical` | ✓ | 664 | 0 | 0 | 0 | 0 | — | 133.9 KiB (`1278×480` png) |
| libx264 CRF 18 re-encode (`demo-v1`) | no change | `identical` | ✓ | 709 | 0 | 0 | 0 | 0 | — | 75.2 KiB (`1278×480` jpeg) |
| libx264 CRF 23 re-encode (`demo-v1`) | no change | `identical` | ✓ | 919 | 0 | 0 | 0 | 0 | — | 76.3 KiB (`1278×480` jpeg) |
| libx264 CRF 26 re-encode (`demo-v1`) | no change | `identical` | ✓ | 1,051 | 0 | 0 | 0 | 0 | — | 77.5 KiB (`1278×480` jpeg) |
| libx264 CRF 28 re-encode (`demo-v1`) | no change | `identical` | ✓ | 672 | 0 | 0 | 0 | 0 | — | 79.0 KiB (`1278×480` jpeg) |
| libx264 CRF 26 re-encode (`demo-v2`) | no change | `identical` | ✓ | 627 | 0 | 0 | 0 | 0 | — | 85.0 KiB (`1278×480` jpeg) |
| bundled `demo-v1` → `demo-v2` (badge text + latency card) | change | `localized_change` | ✓ | 2,240 | 1 | 3 | 1.91 | 64.46 | `81,76 1137×444` (`00:00.000`→`00:02.967`) | 284.4 KiB (`1278×1440` jpeg) |
| `demo-v1` → `demo-v2` after CRF 26 re-encode | change | `localized_change` | ✓ | 1,393 | 1 | 4 | 1.95 | 64.41 | `81,76 1137×444` (`00:00.000`→`00:02.967`) | 292.0 KiB (`1278×1440` jpeg) |
| headline typo: erase part of `"s"` in `"APIs"` (`18×28 px`, 0.055%) | change | `localized_change` | ✓ | 1,709 | 1 | 1 | 0.08 | 76.83 | `536,208 28×40` (`00:00.000`→`00:02.967`) | 230.4 KiB (`1278×1440` jpeg) |
| body typo: erase `"c"` in `"cold"` (`10×14 px`, 0.015%) | change | `localized_change` | ✓ | 1,324 | 1 | 1 | 0.02 | 11.29 | `164,372 12×20` (`00:00.000`→`00:02.967`) | 230.1 KiB (`1278×1440` jpeg) |
| CTA typo: white bar over `"30s"` for 1.0–2.0 s (`6×12 px`, 0.008%) | change | `identical` | ✗ | 1,049 | 0 | 0 | 0.01 | 4.14 | — | 75.2 KiB (`1278×480` jpeg) |
| headline typo after CRF 26 re-encode (`18×28 px`, 0.055%) | change | `localized_change` | ✓ | 1,646 | 1 | 1 | 0.08 | 77.01 | `536,208 28×40` (`00:00.000`→`00:02.967`) | 238.7 KiB (`1278×1440` jpeg) |

Summary:

- **False positives (no-change pairs)**: `0/6` (`0%`), including `0%` on CRF 18–28 re-encodes
- **Detected edits**: `5/6` (`83.3%`)
- **Typo bounding box intersects injected patch**: `3/4`
- **Median runtime range**: `627–2,240 ms`

**Known limitation observed in this run**: the smallest injected edit (`typo-button-1s.mp4`, `6×12 px` = `0.008%` of frame area, only visible from 1.0–2.0 s) produced `max_changed_pct: 0.01` and `max_worst_block_diff: 4.14`, which fell below the default detection threshold and returned `identical`.

### C. Targeted markup precision (`extractAnnotationFrames`)

Single reviewer box on the latency card (`780,345 420×170 px`, frame 30 / `1.000 s`) in `demo-v2.mp4`, compared against `demo-v1.mp4`:

- **Runtime (median)**: `444 ms` (runs: `444, 418, 586 ms`)
- **Full frame**: `1280×720`, `192.6 KiB` (`197,238 B`)
- **Native 1:1 crop**: `648×288` (`20.3%` of frame area), `42.0 KiB` (`43,024 B`), est. `425` OpenAI tok / `249` Claude tok
- **Before/after diff strip**: `1440×270`, `152.4 KiB` (`156,013 B`) — `box_change_pct: 13.4`, `outside_change_pct: 1`, `unintended_outside_change: false`

| Method | Images | Bytes | OpenAI tok (est.) | Claude tok (est.) |
| --- | ---: | ---: | ---: | ---: |
| targeted (full frame + 1:1 crop) | 2 | 234.6 KiB (`240,262 B`) | 1,530 | 1,478 |
| raw 1 fps PNG (`demo-v2.mp4`) | 3 | 595.3 KiB (`609,591 B`) | 3,315 | 3,687 |
| raw all native frames (`demo-v2.mp4`) | 90 | 17.44 MiB (`18,291,553 B`) | 99,450 | 110,610 |

Reduction vs all native frames: `-97.8%` images · `-98.7%` bytes · `-98.7%` Claude tok (est.).
