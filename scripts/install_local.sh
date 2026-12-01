#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$HOME/.gemini/config/plugins/video-annotator"
PYTHON_BIN="$(command -v python3)"

mkdir -p "$(dirname "$PLUGIN_DIR")"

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

# Symlink plugin assets from repo; generate a single absolute-path mcp_config.json
# so Antigravity plugin auto-discovery loads exactly ONE server with zero cwd fragility.
for item in plugin.json logo.svg README.md skills; do
  ln -s "$REPO_DIR/$item" "$PLUGIN_DIR/$item"
done

"$PYTHON_BIN" - "$PLUGIN_DIR/mcp_config.json" "$PYTHON_BIN" "$REPO_DIR/mcp_server/server.py" <<'PY'
import json, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
python_bin = sys.argv[2]
server_py = sys.argv[3]

cfg = {
    "mcpServers": {
        "video-annotator": {
            "command": python_bin,
            "args": [server_py],
        }
    }
}
cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY

echo "[ok] Installed Antigravity plugin at $PLUGIN_DIR (single plugin MCP entry, global mcp_config.json untouched)."
echo "Reload Antigravity to pick up the plugin MCP server."
