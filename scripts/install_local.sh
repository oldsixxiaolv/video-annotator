#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PLUGIN_DIR="$HOME/.gemini/config/plugins/video-annotator"

PYTHON_BIN=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys; assert sys.version_info >= (3, 10)" >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v "$cand")"
    break
  fi
done
if [ -z "$PYTHON_BIN" ]; then
  echo "[error] Python 3.10+ not found in PATH." >&2
  exit 1
fi

mkdir -p "$(dirname "$PLUGIN_DIR")"

if [ -d "$PLUGIN_DIR" ] && [ ! -L "$PLUGIN_DIR" ]; then
  REAL_PLUGIN="$(cd "$PLUGIN_DIR" && pwd -P)"
  if [ "$REAL_PLUGIN" = "$REPO_DIR" ]; then
    echo "[ok] Repository is already located directly at $PLUGIN_DIR; nothing to symlink."
    exit 0
  fi
fi

# Refuse to destroy an existing real directory that was not installed by this script.
if [ -L "$PLUGIN_DIR" ]; then
  rm "$PLUGIN_DIR"
elif [ -d "$PLUGIN_DIR" ] && [ ! -f "$PLUGIN_DIR/.installed-by-video-annotator" ]; then
  echo "[error] $PLUGIN_DIR already exists as a real directory. Move or remove it first." >&2
  exit 1
elif [ -d "$PLUGIN_DIR" ]; then
  rm -rf "$PLUGIN_DIR"
elif [ -e "$PLUGIN_DIR" ]; then
  echo "[error] $PLUGIN_DIR already exists and is not a symlink." >&2
  exit 1
fi

mkdir -p "$PLUGIN_DIR"
touch "$PLUGIN_DIR/.installed-by-video-annotator"

# Symlink full plugin runtime (manifest, sidecars, hooks, rules, skills, Python/Node modules, UI).
for item in \
  plugin.json \
  logo.svg \
  README.md \
  hooks.json \
  skills \
  rules \
  sidecars \
  scripts \
  core \
  server \
  web \
  mcp_server \
  assets
do
  if [ -e "$REPO_DIR/$item" ]; then
    ln -s "$REPO_DIR/$item" "$PLUGIN_DIR/$item"
  fi
done

"$PYTHON_BIN" - "$PLUGIN_DIR/mcp_config.json" "$REPO_DIR/scripts/run_python.mjs" "$REPO_DIR/mcp_server/server.py" <<'PY'
import json, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
launcher_mjs = sys.argv[2]
server_py = sys.argv[3]

cfg = {
    "mcpServers": {
        "video-annotator": {
            "command": "node",
            "args": [launcher_mjs, server_py],
        }
    }
}
cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

echo "[ok] Installed Antigravity plugin at $PLUGIN_DIR (Sidecar + Hook + Rules + Skills + MCP configured)."
echo "Open Antigravity right-hand Side Panel -> '+' -> Plugins > Video Annotator."
