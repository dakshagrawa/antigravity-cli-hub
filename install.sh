#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/dakshagrawa/antigravity-cli-hub.git"
INSTALL_DIR="${AGY_CLI_HUB_DIR:-$HOME/.local/share/antigravity-cli-hub}"
BIN_DIR="${AGY_CLI_HUB_BIN_DIR:-$HOME/.local/bin}"

for cmd in git node npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required but not installed." >&2
    exit 1
  fi
done

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found $(node -v))." >&2
  exit 1
fi

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "Updating existing installation in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only origin main
else
  echo "Installing antigravity-cli-hub into $INSTALL_DIR..."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "Installing dependencies and building..."
npm ci --prefix "$INSTALL_DIR"
npm run build --prefix "$INSTALL_DIR"
chmod +x "$INSTALL_DIR/dist/cli.js"

mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/dist/cli.js" "$BIN_DIR/agyhub"
ln -sf "$INSTALL_DIR/dist/cli.js" "$BIN_DIR/agy-cli-hub"

echo ""
echo "Installed agyhub -> $BIN_DIR/agyhub (alias: agy-cli-hub)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "Note: $BIN_DIR is not in your PATH. Add this to your shell profile:"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

if [ "${AGY_SKIP_SETUP:-0}" != "1" ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
  echo ""
  echo "Launching guided setup..."
  "$BIN_DIR/agyhub" setup </dev/tty
else
  echo ""
  echo "Next steps:"
  echo "  agyhub setup    # first-time guided setup"
  echo "  agyhub update   # update to the latest version anytime"
fi
