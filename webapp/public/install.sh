#!/bin/bash
# GH0ST_B0Y Node Agent Installer
# Usage: curl -fsSL https://llm.wattxchange.app/install.sh | bash -s -- --token YOUR_TOKEN
# Add --science yes (Linux) to do GooseCoin science on the GPU while nobody uses the LLM, or --science no to turn it off.
# Without it the installer asks. Unattended: put your Kessler@Home account key in $KESSLER_KEY.
# Linux and macOS. Get YOUR_TOKEN from https://llm.wattxchange.app/contribute/

set -e

TOKEN="${GHOSTBOY_TOKEN:-}"
API="${GHOSTBOY_API:-https://llm-api.wattxchange.app}"
SITE="${GHOSTBOY_SITE:-https://llm.wattxchange.app}"
SCIENCE=""
SHARE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --token=*) TOKEN="${1#*=}" ;;
    --token)   TOKEN="$2"; shift ;;
    --api=*)   API="${1#*=}" ;;
    --api)     API="$2"; shift ;;
    --site=*)  SITE="${1#*=}" ;;
    --site)    SITE="$2"; shift ;;
    --science=*)       SCIENCE="${1#*=}" ;;
    --science)         SCIENCE="$2"; shift ;;
    --science-share=*) SHARE="${1#*=}" ;;
    --science-share)   SHARE="$2"; shift ;;
  esac
  shift
done

# With "curl | bash" standard input is this script itself, so questions go to the terminal.
TTY=""
if { : < /dev/tty; } 2>/dev/null; then TTY=1; fi
ask() {   # ask "question" [hidden] -> $REPLY
  REPLY=""
  [ -n "$TTY" ] || return 0
  # typing is hidden before the question shows, so that nothing pasted early appears on the screen
  if [ -n "$2" ]; then trap 'stty echo < /dev/tty' EXIT; stty -echo < /dev/tty; fi
  printf '%s ' "$1" > /dev/tty
  read -r REPLY < /dev/tty || true
  if [ -n "$2" ]; then stty echo < /dev/tty; trap - EXIT; echo > /dev/tty; fi
}

echo ""
echo "  ██████╗ ██╗  ██╗ ██████╗ ███████╗████████╗    ██████╗  ██████╗ ██╗   ██╗"
echo "  ██╔════╝ ██║  ██║██╔═══██╗██╔════╝╚══██╔══╝    ██╔══██╗██╔═══██╗╚██╗ ██╔╝"
echo "  ██║  ███╗███████║██║   ██║███████╗   ██║       ██████╔╝██║   ██║ ╚████╔╝ "
echo "  ██║   ██║██╔══██║██║   ██║╚════██║   ██║       ██╔══██╗██║   ██║  ╚██╔╝  "
echo "  ╚██████╔╝██║  ██║╚██████╔╝███████║   ██║       ██████╔╝╚██████╔╝   ██║   "
echo "   ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚══════╝   ╚═╝       ╚═════╝  ╚═════╝    ╚═╝   "
echo ""
echo "  EV-LLM Node Agent Installer"
echo ""

# Check Python
if ! command -v python3 &>/dev/null; then
  echo "[-] Python 3 is required. Install it from https://python.org"
  exit 1
fi

INSTALL_DIR="$HOME/.ghostboy"
mkdir -p "$INSTALL_DIR"

echo "[+] Downloading agent..."
curl -fsSL "$SITE/ghostboy-agent.py" -o "$INSTALL_DIR/ghostboy-agent.py"
chmod +x "$INSTALL_DIR/ghostboy-agent.py"

# Ollama runs the models. The agent can install it too, but doing it here keeps the service non-interactive.
if ! command -v ollama &>/dev/null; then
  echo "[+] Installing Ollama (https://ollama.com)..."
  curl -fsSL https://ollama.com/install.sh | sh
fi

# Private virtualenv: newer distros refuse system-wide pip installs (PEP 668).
echo "[+] Installing Python dependencies..."
PY="$INSTALL_DIR/venv/bin/python3"
if ! python3 -m venv "$INSTALL_DIR/venv" 2>/dev/null; then
  echo "[!] python3-venv is missing. Ubuntu/Debian: sudo apt install python3-venv   then re-run this installer."
  exit 1
fi
"$PY" -m pip install --quiet --upgrade pip
"$PY" -m pip install --quiet rich cryptography

if [ -z "$TOKEN" ]; then
  echo ""
  ask "[?] Enter your agent token from the /contribute page:"
  TOKEN="$REPLY"
  if [ -z "$TOKEN" ]; then echo "[-] No agent token. Run this again with --token YOUR_TOKEN."; exit 1; fi
fi

# GooseCoin science: Kessler@Home on the GPU while nobody uses the LLM. The agent runs a BOINC client of its own for
# it, as this user: a BOINC that is already here is left alone. Anything missing only skips science, never the install.
SCI_DIR="$INSTALL_DIR/science"
SCI_ARGS=""
OLD_ARGS=""
if [ -f "$INSTALL_DIR/agent.env" ]; then OLD_ARGS="$(sed -n 's/^GHOSTBOY_SCIENCE="\(.*\)"$/\1/p' "$INSTALL_DIR/agent.env")"; fi

install_boinc() {
  command -v boinc &>/dev/null && return 0
  echo "[+] Installing BOINC, which runs the science (requires sudo)..."
  if command -v apt-get &>/dev/null; then
    { sudo apt-get update -qq && sudo apt-get install -y -qq boinc-client; } < /dev/null > /dev/null
  elif command -v dnf &>/dev/null; then sudo dnf install -y -q boinc-client < /dev/null
  elif command -v pacman &>/dev/null; then sudo pacman -S --noconfirm --needed boinc-nox < /dev/null
  fi || true
  command -v boinc &>/dev/null
}

setup_science() {
  local signed_in="" key="" tries=0
  # the agent deletes the key file once Kessler@Home has accepted the key
  if [ ! -e "$SCI_DIR/kessler_key" ] && grep -qs kesslerathome.org "$SCI_DIR/client_state.xml"; then signed_in=1; fi
  if [ -z "$SCIENCE" ]; then
    if [ -z "$TTY" ]; then SCI_ARGS="$OLD_ARGS"; return 0; fi
    echo ""
    echo "[?] Do GooseCoin science when your GPU is free?"
    echo "    Your GPU simulates space debris for Kessler@Home whenever nobody is using the LLM: not you, and not"
    echo "    anyone else on the network. LLM work always goes first. It also uses one CPU core. You need a free Kessler@Home account."
    if [ -n "$OLD_ARGS" ]; then ask "    It is on now. Keep it on? [Y/n]"; SCIENCE="${REPLY:-y}"
    else ask "    Turn it on? [y/N]"; SCIENCE="${REPLY:-n}"; fi
  fi
  case "$SCIENCE" in [Yy]*) ;; *) return 0 ;; esac

  if [ -z "$signed_in" ]; then
    key="${KESSLER_KEY:-}"
    if [ -z "$key" ] && [ -n "$TTY" ]; then
      echo ""
      echo "    Your account key is under Account keys on https://kesslerathome.org/home.php"
      echo "    It is a number, _ and 32 letters and digits. Never enter your password here."
      echo "    No account yet? Sign up at https://kesslerathome.org/signup.php"
    fi
    while ! [[ "$key" =~ ^[0-9]{1,12}_[0-9a-f]{32}$ ]]; do
      if [ -n "$key" ]; then echo "[!] That is not an account key."; fi
      tries=$((tries + 1))
      if [ -z "$TTY" ] || [ $tries -gt 3 ]; then key=""; break; fi
      ask "    Account key (hidden; press Enter to skip science):" hidden
      key="$(printf '%s' "$REPLY" | tr -d '[:space:]')"
      if [ -z "$key" ]; then break; fi
    done
    if [ -z "$key" ]; then echo "[!] No Kessler@Home account key, so science stays off. Run this installer again to turn it on."; return 0; fi
  fi
  if [ -z "$SHARE" ]; then
    SHARE="$(printf '%s' "$OLD_ARGS" | sed -n 's/.*--science-share \([0-9]*\).*/\1/p')"
    SHARE="${SHARE:-70}"
    ask "    How much of the time may science use the GPU? Lower is cooler. 10 to 100 percent [$SHARE]"
    if [ -n "$REPLY" ]; then SHARE="${REPLY%\%}"; fi
  fi
  if ! [[ "$SHARE" =~ ^[0-9]{2,3}$ ]] || [ "$SHARE" -gt 100 ]; then echo "[!] Not a number from 10 to 100: using 70."; SHARE=70; fi

  if ! install_boinc; then
    echo "[!] Could not install BOINC, so science stays off. Install boinc-client, then run this installer again."; return 0
  fi
  mkdir -p "$SCI_DIR"; chmod 700 "$SCI_DIR"
  if [ -n "$key" ]; then (umask 077; printf '%s\n' "$key" > "$SCI_DIR/kessler_key"); fi   # the agent deletes it once signed in
  SCI_ARGS="--science $SCI_DIR --science-port 31417 --science-client $(command -v boinc) --science-share $SHARE"
}
if [ "$(uname -s)" = Linux ]; then setup_science; fi

# Secrets live in a private env file, not in world-readable launcher/unit files.
umask 077
cat > "$INSTALL_DIR/agent.env" << EOF
GHOSTBOY_TOKEN=$TOKEN
GHOSTBOY_API=$API
GHOSTBOY_SCIENCE="$SCI_ARGS"
EOF
umask 022

# Create launcher script
cat > "$INSTALL_DIR/start.sh" << 'EOF'
#!/bin/bash
set -a; . "$HOME/.ghostboy/agent.env"; set +a
exec "$HOME/.ghostboy/venv/bin/python3" "$HOME/.ghostboy/ghostboy-agent.py" $GHOSTBOY_SCIENCE "$@"
EOF
chmod +x "$INSTALL_DIR/start.sh"

# Create systemd service (Linux only)
if command -v systemctl &>/dev/null; then
  SERVICE_FILE="/etc/systemd/system/ghostboy.service"
  echo "[+] Creating systemd service (requires sudo)..."
  sudo tee "$SERVICE_FILE" > /dev/null << EOF
[Unit]
Description=GH0ST_B0Y Node Agent
After=network.target

[Service]
EnvironmentFile=$INSTALL_DIR/agent.env
ExecStart=$PY $INSTALL_DIR/ghostboy-agent.py --headless \$GHOSTBOY_SCIENCE
Restart=always
RestartSec=10
User=$USER

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  echo ""
  echo "[+] To run as a background service:"
  echo "    sudo systemctl enable ghostboy"
  echo "    sudo systemctl restart ghostboy"
fi

echo ""
echo "[✓] GH0ST_B0Y Node Agent installed at $INSTALL_DIR"
echo ""
if [ -n "$SCI_ARGS" ]; then
  echo "  Science:   on, at ${SCI_ARGS##* }% of the GPU's time. Run this installer again to change it."
  echo "             To be paid GOOSE, link your Kessler@Home account to your address in the GooseCoin wallet."
fi
echo "  Run now:   bash $INSTALL_DIR/start.sh"
echo "  Dashboard: https://llm.wattxchange.app/contribute/"
echo ""
