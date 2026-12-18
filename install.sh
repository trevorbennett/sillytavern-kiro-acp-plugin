#!/usr/bin/env bash
# Installs the kiro-acp server plugin into a SillyTavern install. The plugin is the half a browser extension cannot be.
#
# Two ways to use this repo:
#
#   1. Install it as an extension (SillyTavern: Extensions > Install extension > this repo's URL), then run
#      the script from inside the extension's folder. It finds SillyTavern by itself. The folder is
#      data/<user>/extensions/<this repo>, or public/scripts/extensions/third-party/<this repo> if you
#      installed it for all users:
#          cd /path/to/SillyTavern/data/default-user/extensions/<this repo>
#          ./install.sh
#
#   2. Clone the repo anywhere and point the script at SillyTavern. It installs the plugin and copies the extension:
#          ./install.sh /path/to/SillyTavern
#
# Safe to run again to update. It only overwrites files that are part of this repo. Files the plugin creates
# (token.txt, api-key.txt, config.json, workspace/) are left alone. It never edits config.yaml.
set -euo pipefail

usage() {
    echo "Usage: $0 [/path/to/SillyTavern]"
    echo "Without an argument, the script must be run from inside the extension's folder in a SillyTavern install."
    exit 1
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

is_sillytavern() {
    grep -q '"name": "sillytavern"' "$1/package.json" 2>/dev/null && [ -d "$1/src" ] && [ -d "$1/public/scripts/extensions" ]
}

case "${1:-}" in -h|--help) usage ;; esac
[ $# -le 1 ] || usage

if [ $# -eq 1 ]; then
    target="$(cd "$1" 2>/dev/null && pwd)" || { echo "Not a directory: $1" >&2; exit 1; }
else
    # <ST>/data/<user>/extensions/<this repo> (installed for one user) or
    # <ST>/public/scripts/extensions/third-party/<this repo> (installed for all users)
    target=""
    for levels in "../../../.." "../../../../.."; do
        candidate="$(cd "$here/$levels" 2>/dev/null && pwd || true)"
        if [ -n "$candidate" ] && is_sillytavern "$candidate"; then
            target="$candidate"
            break
        fi
    done
fi

if [ -z "$target" ] || ! is_sillytavern "$target"; then
    echo "Could not find a SillyTavern install${1:+ at $1}." >&2
    echo "Pass its path: $0 /path/to/SillyTavern" >&2
    exit 1
fi

third_party="$target/public/scripts/extensions/third-party"
plugin_dir="$target/plugins/kiro-acp"

# 1. The plugin. "src/." copies the contents and merges into an existing folder instead of replacing it.
mkdir -p "$plugin_dir"
cp -R "$here/plugin/kiro-acp/." "$plugin_dir/"
echo "Installed plugin:    $plugin_dir"

# 2. The extension, unless this repo already is the installed extension, or one is installed under another name
extension_dir="$third_party/kiro-acp-bridge"
case "$(basename "$(dirname "$here")")" in
    third-party|extensions)
        # SillyTavern's extension manager installed this repo into one of its extension folders
        echo "Extension:           already in place ($here)"
        # Two copies of the extension would each show every permission popup
        for manifest in "$third_party"/*/manifest.json "$target"/data/*/extensions/*/manifest.json; do
            [ -f "$manifest" ] || continue
            other="$(dirname "$manifest")"
            if [ "$other" != "$here" ] && grep -q '"display_name": "Kiro ACP Bridge"' "$manifest"; then
                echo "[warn] Another copy of the extension is installed at $other. Delete one of them, or every permission popup appears twice."
            fi
        done
        ;;
    *)
        existing=""
        for manifest in "$third_party"/*/manifest.json "$target"/data/*/extensions/*/manifest.json; do
            [ -f "$manifest" ] || continue
            if grep -q '"display_name": "Kiro ACP Bridge"' "$manifest"; then
                existing="$(dirname "$manifest")"
                break
            fi
        done
        if [ -n "$existing" ] && [ "$existing" != "$extension_dir" ]; then
            echo "Extension:           already installed at $existing, left as it is"
        else
            mkdir -p "$extension_dir"
            cp "$here/manifest.json" "$here/index.js" "$here/style.css" "$extension_dir/"
            echo "Installed extension: $extension_dir"
        fi
        ;;
esac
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
