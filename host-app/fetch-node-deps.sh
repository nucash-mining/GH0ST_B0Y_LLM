#!/usr/bin/env bash
# Downloads what build-node.sh bundles, checked against pinned checksums: fetch-node-deps.sh DIR
set -euo pipefail
REQ="$(realpath "$(dirname "$0")")/packaging/node-requirements.txt"; mkdir -p "$1"; cd "$1"
URL=https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215
get() { # name, target, sha256, pip platforms...
  local n=$1 t=$2 s=$3; shift 3
  echo "$s  $n.tgz" | sha256sum -c --quiet 2>/dev/null || { curl -fsSL -o "$n.tgz" "$URL-$t-install_only_stripped.tar.gz"; echo "$s  $n.tgz" | sha256sum -c; }
  local p=(); for x in "$@"; do p+=(--platform "$x"); done
  rm -rf "wheels-$n"
  python3 -m pip download -q --no-deps --require-hashes --only-binary=:all: --python-version 3.12 --implementation cp --abi cp312 --abi abi3 --abi none "${p[@]}" -d "wheels-$n" -r "$REQ"
}
get linux-amd64 x86_64-unknown-linux-gnu 482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad manylinux2014_x86_64 manylinux_2_17_x86_64 & a=$!
get linux-arm64 aarch64-unknown-linux-gnu 377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20 manylinux2014_aarch64 manylinux_2_17_aarch64 & b=$!
get windows-amd64 x86_64-pc-windows-msvc 51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da win_amd64 & c=$!
wait $a; wait $b; wait $c
