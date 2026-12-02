#!/bin/bash
# Installs Lumen for Spotify on macOS (or Linux), for this user, no admin rights needed.
# Run in Terminal:   curl -fsSL https://raw.githubusercontent.com/leoble123/lumen/main/mod/install.sh | bash
set -euo pipefail
base='https://raw.githubusercontent.com/leoble123/lumen/main/'
os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m)
case "$arch" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; esac
key="$os-$arch"
echo "Lumen: downloading for $key..."
manifest=$(curl -fsSL "${base}mod/runtime/version.json?t=$(date +%s)")
json_get() {  # json_get <key path with dots>   (plutil on macOS, python3 elsewhere)
  if command -v plutil >/dev/null; then printf '%s' "$manifest" | plutil -extract "$1" raw -o - - 2>/dev/null
  else printf '%s' "$manifest" | python3 -c "import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1].split('.'): d=d[k]
print(d)" "$1" 2>/dev/null; fi
}
path=$(json_get "launcher.files.$key.path") || true
want=$(json_get "launcher.files.$key.sha256") || true
ver=$(json_get "launcher.version") || true
if [ -z "$path" ] || [ -z "$want" ]; then echo "Lumen has no build for $key yet."; exit 1; fi
tmp=$(mktemp -t lumen.XXXXXX)
curl -fsSL "${base}${path}" -o "$tmp"
if command -v shasum >/dev/null; then got=$(shasum -a 256 "$tmp" | cut -d' ' -f1); else got=$(sha256sum "$tmp" | cut -d' ' -f1); fi
if [ "$got" != "$want" ]; then rm -f "$tmp"; echo "The download did not pass its integrity check. Please try again."; exit 1; fi
chmod +x "$tmp"
"$tmp" --install
rm -f "$tmp"
echo "Lumen $ver is installed. Spotify opens with Lumen now, and from Lumen in your Applications."
