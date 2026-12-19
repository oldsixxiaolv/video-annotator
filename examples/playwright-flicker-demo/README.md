# Playwright flicker demo kit

A small, reproducible fixture showing three UI defects that static screenshots (`animations: 'disabled'`) and DOM-only traces miss:

- `aba_flicker` at `1.20s` (frames 36–37): a 2-frame hydration error banner flashes over the billing status row and snaps back.
- `motion_stall` at `1.90s` (frames 57–59): the confirmation drawer freezes for 3 frames mid-slide.
- `instant_jump` at `2.40s` (frame 72): an unreserved annual-billing banner shifts the plan card down by 38px in one frame (CLS).

## Files

- `ui-flicker-bug.mp4` — 1280x720, 30fps, 3.0s (90 frames) with all three defects.
- `ui-fixed.mp4` — matching 3.0s baseline with reserved banner space, steady drawer motion, and no flash.
- `trace.zip` — Playwright-compatible trace (`0-trace.trace` + `0-trace.network`) anchored to the same timeline.
- `generate_demo.mjs` — zero-dependency generator (Node.js 20+, FFmpeg, and local Chrome/Chromium).

## Run locally

Detect temporal defects and pin each timestamp to the Playwright trace action and console errors:

```bash
node bin/video-annotator.mjs defects \
  examples/playwright-flicker-demo/ui-flicker-bug.mp4 \
  --trace examples/playwright-flicker-demo/trace.zip \
  --fail-on aba_flicker,instant_jump
```

Verify the fixed render reports zero defects:

```bash
node bin/video-annotator.mjs defects \
  examples/playwright-flicker-demo/ui-fixed.mp4
```

Run a frame-accurate visual diff between the buggy and fixed renders:

```bash
node bin/video-annotator.mjs diff \
  examples/playwright-flicker-demo/ui-flicker-bug.mp4 \
  examples/playwright-flicker-demo/ui-fixed.mp4
```

## Regenerate fixtures

```bash
node examples/playwright-flicker-demo/generate_demo.mjs
```
