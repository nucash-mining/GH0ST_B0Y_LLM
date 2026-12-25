#!/usr/bin/env bash
# Bundles the 7-chain node (Python runtime + libraries + genesis code) for one system.
#   build-node.sh RUNTIME.tar.gz WHEELS_DIR GENESIS_REPO OUT_DIR
# RUNTIME: python-build-standalone "install_only_stripped". Only files under git in GENESIS_REPO are
# copied, and only the parts the node uses, so nothing private in a working folder can end up in a download.
set -euo pipefail
RUNTIME=$(realpath "$1"); WHEELS=$(realpath "$2"); REPO=$(realpath "$3"); OUT=$(realpath -m "$4")
rm -rf "$OUT"; mkdir -p "$OUT/app"
tar -xzf "$RUNTIME" -C "$OUT"
[ -d "$OUT/python/Lib" ] && LIB="$OUT/python/Lib" || LIB=$(echo "$OUT"/python/lib/python3.*)
for d in test idlelib tkinter turtledemo ensurepip lib2to3; do rm -rf "${LIB:?}/$d"; done
rm -rf "$OUT"/python/{share,include,tcl,libs} "$OUT"/python/lib/{tcl*,tk*,itcl*,thread*,pkgconfig} "$LIB"/site-packages/pip*
for w in "$WHEELS"/*.whl; do python3 -I -m zipfile -e "$w" "$LIB/site-packages"; done
(cd "$REPO" && { git ls-files genesis/{chains,core,library,network}; echo genesis/{__init__,light_node,api/explorer}.py; } | tr ' ' '\n' | grep '\.py$' | sort -u) | tar -C "$REPO" -cf - -T - | tar -C "$OUT/app" -xf -
