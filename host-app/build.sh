#!/usr/bin/env bash
# Builds GH0ST_B0Y Host for Linux (amd64, arm64) and Windows (amd64) into $1 (default dist/).
# Pure Go (CGO off), so it cross-compiles from any OS. The Windows icon and version info need
# x86_64-w64-mingw32-windres (apt: binutils-mingw-w64-x86-64); without it the .exe has no icon.
set -euo pipefail
OUT="$(realpath -m "${1:-$(dirname "$0")/dist}")"
cd "$(dirname "$0")"
VER=$(sed -n 's/^const appVersion = "\(.*\)"/\1/p' oracle.go)
rm -rf "$OUT/stage"; mkdir -p "$OUT/stage"
export CGO_ENABLED=0
LDF="-s -w -buildid="

if command -v x86_64-w64-mingw32-windres >/dev/null; then
  python3 packaging/make-ico.py ui/icon.png packaging/icon.ico
  # windres runs the .rc through a C preprocessor: mingw gcc if installed, else the system cpp.
  (cd packaging && { x86_64-w64-mingw32-windres -O coff -i app.rc -o ../rsrc_windows_amd64.syso 2>/dev/null \
      || x86_64-w64-mingw32-windres --preprocessor=cpp -O coff -i app.rc -o ../rsrc_windows_amd64.syso; }) \
    || { echo "warning: windres failed; building the .exe without an icon" >&2; rm -f rsrc_windows_amd64.syso; }
fi
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$LDF -H=windowsgui" -o "$OUT/gh0st-host-windows-amd64.exe" .
rm -f rsrc_windows_amd64.syso packaging/icon.ico

for arch in amd64 arm64; do
  d="$OUT/stage/gh0st-host-linux-$arch"; mkdir -p "$d"
  GOOS=linux GOARCH=$arch go build -trimpath -ldflags "$LDF" -o "$d/gh0st-host" .
  cp packaging/install.sh "$d/"; cp ui/icon.png "$d/gh0st-host.png"
  printf 'GH0ST_B0Y Host %s for Linux (%s)\n\nRun ./install.sh to add it to your app menu, or start ./gh0st-host directly.\nServers: ./gh0st-host --headless --token YOUR_AGENT_TOKEN\nDocs: https://llm.wattxchange.app/docs/hosting\n' "$VER" "$arch" > "$d/README.txt"
  tar -C "$OUT/stage" -czf "$OUT/gh0st-host-linux-$arch.tar.gz" "gh0st-host-linux-$arch"
done
rm -rf "$OUT/stage"
(cd "$OUT" && sha256sum gh0st-host-* > SHA256SUMS.txt)
printf '{"version":"%s","files":["gh0st-host-windows-amd64.exe","gh0st-host-linux-amd64.tar.gz","gh0st-host-linux-arm64.tar.gz"]}\n' "$VER" > "$OUT/gh0st-host.json"
ls -l "$OUT"
