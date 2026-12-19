# Generic Events Schema

Attach timeline events from any renderer (Remotion, HyperFrames, Manim, Playwright, Unity) so Video Annotator correlates pixel defects with the exact component and source line.

## One-line check (`main`)

```bash
node bin/video-annotator.mjs check ./v2.mp4 --against ./v1.mp4 --events ./events.json --fail-on aba_flicker,instant_jump
```

Exits `1` when any check in `--fail-on` triggers.

## Accepted JSON shapes

1. **Top-level array** — see [`remotion-events.example.json`](./remotion-events.example.json) and [`hyperframes-events.example.json`](./hyperframes-events.example.json).
2. **Wrapper object** — `{ "events": [...], "errors": [{ "time": 1.2, "level": "error", "message": "..." }] }`.

## Event fields

| Field | Required | Notes |
| :--- | :--- | :--- |
| `time` | yes | Numeric timestamp in seconds |
| `action` | yes | Verb such as `mount`, `gsap.to`, `spring`, `click` |
| `component` / `selector` | no | Component name or CSS selector |
| `source` | no | File and line reference (e.g. `src/scenes/Pricing.tsx:42`) |
| `duration_ms` | no | Event duration in milliseconds |
