#!/usr/bin/env bash
# Copies the kiro-acp server plugin and the Kiro ACP Bridge extension into a SillyTavern install.
#
#   ./install.sh /path/to/SillyTavern
#
# Safe to run again to update: it only overwrites files that are part of this repo. Files the plugin creates in the
# target (token.txt, api-key.txt, config.json, workspace/) are left alone. It does not change config.yaml.
set -euo pipefail

usage() {
    echo "Usage: $0 /path/to/SillyTavern"
    exit 1
}

[ $# -eq 1 ] || usage
case "$1" in -h|--help) usage ;; esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
target="$(cd "$1" 2>/dev/null && pwd)" || { echo "Not a directory: $1" >&2; exit 1; }

# Check that this looks like a SillyTavern install
if ! grep -q '"name": "sillytavern"' "$target/package.json" 2>/dev/null \
    || [ ! -d "$target/public/scripts/extensions" ] \
    || [ ! -d "$target/src" ]; then
    echo "$target does not look like a SillyTavern install (expected package.json, src/ and public/scripts/extensions/)." >&2
    exit 1
fi

plugin_dir="$target/plugins/kiro-acp"
extension_dir="$target/public/scripts/extensions/third-party/kiro-acp-bridge"

mkdir -p "$plugin_dir" "$extension_dir"
# "src/." copies the contents and merges into an existing folder instead of replacing it
cp -R "$here/plugin/kiro-acp/." "$plugin_dir/"
cp -R "$here/extension/kiro-acp-bridge/." "$extension_dir/"

echo "Installed:"
echo "  plugin:    $plugin_dir"
echo "  extension: $extension_dir"
echo

# Things this script does not do for you
if grep -Eq '^enableServerPlugins:[[:space:]]*true' "$target/config.yaml" 2>/dev/null; then
    echo "[ok]   enableServerPlugins is on in config.yaml"
else
    echo "[todo] Set 'enableServerPlugins: true' in $target/config.yaml"
fi

if command -v kiro-cli >/dev/null 2>&1; then
    echo "[ok]   kiro-cli found: $(command -v kiro-cli)"
else
    echo "[todo] Install Kiro CLI (kiro-cli was not found on PATH)"
fi

echo
echo "Next:"
echo "  1. Restart SillyTavern, then hard-reload the page (Ctrl+Shift+R)."
echo "  2. Open Extensions > Kiro ACP Bridge for the URL, key and model name (admin account)."
echo "  3. Enter them under API Connections > Chat Completion > Custom (OpenAI-compatible)."
echo "  4. Sign in to Kiro: run 'kiro-cli login', or paste an API key in the Kiro ACP Bridge panel."
echo
echo "If another SillyTavern on this machine also runs the plugin, give this one its own port:"
echo "  echo '{\"port\": 5100}' > \"$plugin_dir/config.json\""
