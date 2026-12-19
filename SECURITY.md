# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report privately via
[GitHub Security Advisories](https://github.com/oldsixxiaolv/video-annotator/security/advisories/new)
with:

- affected version (`video-annotator --version`) and OS,
- reproduction steps or a proof of concept,
- the impact you observed.

You can expect an acknowledgement within 7 days. Fixes ship as a patch release with a
CHANGELOG entry crediting the reporter (unless you prefer to stay anonymous).

## Supported versions

Only the latest release on `main` receives security fixes.

## Threat model and built-in protections

Video Annotator is a **local-only** tool. It has no cloud backend, no telemetry, and makes no
network calls except the optional, consent-gated FFmpeg download below.

| Area | Protection | Where |
| --- | --- | --- |
| Network exposure | The standalone workbench refuses to bind to anything but loopback (`127.0.0.1`, `localhost`, `::1`). | `lib/workbench_server.mjs` (`ALLOWED_LOOPBACK_HOSTS`) |
| Request auth | Every session gets a random 24-byte token. Requests must carry it (`X-Sidecar-Token` header, `?token=`, or an `HttpOnly; SameSite=Strict` cookie). Tokens are compared in constant time (`timingSafeEqual`). | `lib/workbench_server.mjs` |
| File system | The video picker never follows symlinks. `probeVideo` refuses symlinked video files. Output paths are confined to the video's parent folder (`confineToParent` walks up to the real ancestor, so symlinked parent folders cannot escape). | `lib/browse.mjs`, `lib/probe.mjs`, `lib/exporter.mjs` |
| Writes | Annotation data is written atomically (temp file + rename, mode `0600`) under a file lock. | `lib/fs_atomic.mjs` |
| FFmpeg installer | Nothing is downloaded unless the user explicitly confirms (`userConfirmed: true`, otherwise it fails with `FFMPEG_CONSENT_REQUIRED`). Only pinned package versions are fetched, only over HTTPS from `npmjs.org` / `npmmirror.com`, and each tarball's integrity is checked before extraction, with a size cap. | `lib/ffmpeg_installer.mjs` |
| Subprocesses | FFmpeg/FFprobe run through `execFile`/`spawn` with argument arrays, never a shell string. | `lib/*.mjs` |
| Supply chain | Zero runtime npm dependencies. | `package.json` |

## GitHub Action

The composite action (`action.yml`) only reads the two video paths you pass in. It needs
`pull-requests: write` **only** if you want the PR comment. On forked PRs the default token is
read-only, so the comment step logs a warning and moves on without failing the job. Leave
`comment-pr: 'false'` if you do not want the action to use the token.

## Out of scope

- Attacks that need local code execution as the same OS user. A local user can already read
  your files.
- Malformed media crashing FFmpeg itself. Please report those to the FFmpeg project.
