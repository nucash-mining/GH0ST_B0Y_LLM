#!/usr/bin/env bash
# Builds GH0ST_B0Y Host for Linux (amd64, arm64) and Windows (amd64) into $1 (default dist/), each with
# the chain node in node/. $NODE_DEPS: folder filled by fetch-node-deps.sh. $GENESIS: the wattx-llm repo.
# Or $NODE_FROM: folder with an earlier release (and its SHA256SUMS.txt), whose node/ is used again as it is.
# That stops if the chain code was changed since.
# Pure Go (CGO off), so it cross-compiles from any OS. The Windows icon and version info need
# x86_64-w64-mingw32-windres (apt: binutils-mingw-w64-x86-64); without it the .exe has no icon.
set -euo pipefail
OUT="$(realpath -m "${1:-$(dirname "$0")/dist}")"
if [ -n "${NODE_FROM:-}" ]; then NODE_FROM="$(realpath "$NODE_FROM")"; [ "$NODE_FROM" != "$OUT" ]; (cd "$NODE_FROM" && sha256sum -c --quiet SHA256SUMS.txt)
else NODE_DEPS="$(realpath "${NODE_DEPS:?run fetch-node-deps.sh DIR first, then set NODE_DEPS=DIR}")"; fi
cd "$(dirname "$0")"
GENESIS="${GENESIS:-$(realpath ../..)}"
VER=$(sed -n 's/^const appVersion = "\(.*\)"/\1/p' oracle.go)
rm -rf "$OUT/stage"; mkdir -p "$OUT/stage"
export CGO_ENABLED=0
LDF="-s -w -buildid="
node() { # system, folder of the app
  [ -n "${NODE_FROM:-}" ] || { ./build-node.sh "$NODE_DEPS/$1.tgz" "$NODE_DEPS/wheels-$1" "$GENESIS" "$2/node"; return; }
  local n; n=$(basename "$2")
  if [ "$1" = windows-amd64 ]; then python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); z.extractall(sys.argv[2], [n for n in z.namelist() if n.startswith(sys.argv[3])])' "$NODE_FROM/$n.zip" "$OUT/stage" "$n/node/"
  else tar -xzf "$NODE_FROM/$n.tar.gz" -C "$OUT/stage" "$n/node"; fi
  (cd "$2/node/app" && find . -name '*.py' | sort) | while read -r f; do
    git -C "$GENESIS" show "HEAD:${f#./}" | cmp - "$2/node/app/$f" || { echo "the chain code changed: build with NODE_DEPS" >&2; return 1; }
  done
}

if command -v x86_64-w64-mingw32-windres >/dev/null; then
  python3 packaging/make-ico.py ui/icon.png packaging/icon.ico
  # windres runs the .rc through a C preprocessor: mingw gcc if installed, else the system cpp.
  (cd packaging && { x86_64-w64-mingw32-windres -O coff -i app.rc -o ../rsrc_windows_amd64.syso 2>/dev/null \
      || x86_64-w64-mingw32-windres --preprocessor=cpp -O coff -i app.rc -o ../rsrc_windows_amd64.syso; }) \
    || { echo "warning: windres failed; building the .exe without an icon" >&2; rm -f rsrc_windows_amd64.syso; }
fi
W="$OUT/stage/gh0st-host-windows-amd64"; mkdir -p "$W"
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$LDF -H=windowsgui" -o "$W/gh0st-host.exe" .
rm -f rsrc_windows_amd64.syso packaging/icon.ico
node windows-amd64 "$W"
sed "s/@VER@/$VER/" packaging/README-windows.txt | sed 's/$/\r/' > "$W/README.txt"
(cd "$OUT/stage" && python3 -I -c 'import shutil; shutil.make_archive("w", "zip", ".", "gh0st-host-windows-amd64")' && mv w.zip "$OUT/gh0st-host-windows-amd64.zip")

for arch in amd64 arm64; do
  d="$OUT/stage/gh0st-host-linux-$arch"; mkdir -p "$d"
  GOOS=linux GOARCH=$arch go build -trimpath -ldflags "$LDF" -o "$d/gh0st-host" .
  node "linux-$arch" "$d"
  cp packaging/install.sh "$d/"; cp ui/icon.png "$d/gh0st-host.png"
  sed "s/@VER@/$VER/" packaging/README-linux.txt > "$d/README.txt"
  tar -C "$OUT/stage" --owner=0 --group=0 -czf "$OUT/gh0st-host-linux-$arch.tar.gz" "gh0st-host-linux-$arch"
done
rm -rf "$OUT/stage"
(cd "$OUT" && sha256sum gh0st-host-*.zip gh0st-host-*.tar.gz > SHA256SUMS.txt)
printf '{"version":"%s","files":["gh0st-host-windows-amd64.zip","gh0st-host-linux-amd64.tar.gz","gh0st-host-linux-arm64.tar.gz"]}\n' "$VER" > "$OUT/gh0st-host.json"
ls -l "$OUT"
