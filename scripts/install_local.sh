#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$HOME/.gemini/config/plugins/video-annotator"
MCP_CONFIG="$HOME/.gemini/config/mcp_config.json"

mkdir -p "$(dirname "$PLUGIN_DIR")"
if [ -L "$PLUGIN_DIR" ] || [ -e "$PLUGIN_DIR" ]; then
  rm -rf "$PLUGIN_DIR"
fi
ln -s "$REPO_DIR" "$PLUGIN_DIR"
echo "[ok] Linked plugin: $PLUGIN_DIR -> $REPO_DIR"

if [[ "${1:-}" == "--register-mcp" ]]; then
  PYTHON_BIN="$(command -v python3)"
  "$PYTHON_BIN" - "$MCP_CONFIG" "$REPO_DIR/mcp_server/server.py" "$PYTHON_BIN" <<'PY'
import json, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
server_py = sys.argv[2]
python_bin = sys.argv[3]

cfg_path.parent.mkdir(parents=True, exist_ok=True)
data = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {}
servers = data.setdefault("mcpServers", {})
servers["video-annotator"] = {
    "command": python_bin,
    "args": [server_py],
}
cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"[ok] Registered MCP server 'video-annotator' in {cfg_path}")
PY
fi

echo "Done. Reload Antigravity if you registered the MCP server for the first time."
