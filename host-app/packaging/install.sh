#!/bin/sh
# Installs GH0ST_B0Y Host for the current user (no sudo): the app with its chain node, its icon and a menu entry.
set -e
cd "$(dirname "$0")"
BIN="$HOME/.local/bin"; LIB="$HOME/.local/lib/gh0st-host"; APPS="$HOME/.local/share/applications"; ICONS="$HOME/.local/share/icons/hicolor/256x256/apps"
mkdir -p "$BIN" "$APPS" "$ICONS" "$LIB"
rm -f "$LIB/gh0st-host"; rm -rf "$LIB/node"   # a running copy keeps working until it is quit
cp -r gh0st-host node "$LIB/"
ln -sf "$LIB/gh0st-host" "$BIN/gh0st-host"
install -m 644 gh0st-host.png "$ICONS/gh0st-host.png"
cat > "$APPS/gh0st-host.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=GH0ST_B0Y Host
Comment=Share this computer with the GH0ST_B0Y EV-LLM network
Exec="$BIN/gh0st-host"
Icon=gh0st-host
Terminal=false
Categories=Network;Utility;
DESK
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS" >/dev/null 2>&1 || true
echo "Installed. Start \"GH0ST_B0Y Host\" from your app menu, or run: $BIN/gh0st-host"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "(Add $BIN to your PATH to run gh0st-host from a terminal.)";; esac
