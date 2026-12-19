# Contributing to Video Annotator

Thanks for helping improve Video Annotator. This guide covers the repository invariants, local workflow, and pull-request checks.

## Project invariants

Please keep these constraints intact unless a change is explicitly scoped to revise them:

- **Node.js 20+ ESM, zero runtime dependencies** — `package.json` has no `dependencies` block; CI and action scripts use only Node built-ins (including global `fetch`) plus FFmpeg/FFprobe.
- **No build step** — `web/` runs directly as native browser ES modules and is inlined for the Antigravity Sidecar by `lib/workbench_server.mjs`. Keep every `web/js/*.js` module `<= 50 KB` (even with Windows CRLF line endings).
- **Local-only security model** — the workbench binds strictly to loopback (`127.0.0.1`, `localhost`, `::1`), requires a session token, confines exports to the video's parent directory, and never downloads FFmpeg without explicit user consent. See [SECURITY.md](SECURITY.md).
- **Cross-platform paths** — use `node:path` and subprocess argument arrays (`execFile`/`spawn`), never shell strings.

## Prerequisites

- Node.js **20 or 22** (CI runs both on Ubuntu, macOS, and Windows)
- `ffmpeg` and `ffprobe` on `PATH`
- Optional for `npm run test:browser`: a Chromium-based browser

No `npm install` is required because there are no npm dependencies.

## Development workflow

```bash
# Run contract checks (ESM syntax, lib/ imports, Sidecar inline JS,
# docs/playground/ sync, manifest/schema parity, zero runtime deps)
npm run lint

# Run the native Node test suite
npm test

# Run the headless browser E2E smoke test
npm run test:browser
```

### Editing the Workbench UI (`web/`)

`docs/playground/` is a synced copy of `web/` + `samples/` for the zero-install static playground. After changing anything in `web/` or `samples/`, run:

```bash
node scripts/sync_docs_playground.mjs
```

`npm run lint` fails if `docs/playground/` is out of sync with `web/` or `samples/`.

### Editing the GitHub Action or benchmarks

- Check syntax: `node --check scripts/github_action_diff.mjs benchmarks/run_benchmark.mjs`
- Re-run benchmarks against the bundled sample videos: `node benchmarks/run_benchmark.mjs` (add `--json` for machine-readable output or `--runs 5` for more repetitions per scenario).
- Test the action script locally without touching GitHub:

```bash
RUNNER_TEMP=/tmp/va-out \
GITHUB_STEP_SUMMARY=/tmp/va-summary.md \
GITHUB_OUTPUT=/tmp/va-output.txt \
INPUT_BEFORE=samples/demo-v1.mp4 \
INPUT_AFTER=samples/demo-v2.mp4 \
INPUT_FAIL_ON=none \
INPUT_COMMENT_PR=false \
node scripts/github_action_diff.mjs
```

## Pull request guidelines

1. Keep changes focused and small; avoid unrelated formatting or version bumps.
2. Add or update tests in `tests/` for bug fixes and new behavior.
3. Make sure `npm run lint` and `npm test` pass locally (and `npm run test:browser` if you touched `web/` or `docs/playground/`).
4. Never commit API keys, local video files, or generated artifacts outside `samples/` and `docs/`.
5. For security vulnerabilities, **do not open a public issue** — follow [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
