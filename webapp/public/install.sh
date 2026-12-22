#!/bin/bash
# GH0ST_B0Y Node Agent Installer
# Usage: curl -fsSL https://llm.wattxchange.app/install.sh | bash -s -- --token YOUR_TOKEN
# Linux and macOS. Get YOUR_TOKEN from https://llm.wattxchange.app/contribute/

set -e

TOKEN="${GHOSTBOY_TOKEN:-}"
API="${GHOSTBOY_API:-https://llm-api.wattxchange.app}"
SITE="${GHOSTBOY_SITE:-https://llm.wattxchange.app}"
while [ $# -gt 0 ]; do
  case "$1" in
    --token=*) TOKEN="${1#*=}" ;;
    --token)   TOKEN="$2"; shift ;;
    --api=*)   API="${1#*=}" ;;
    --api)     API="$2"; shift ;;
    --site=*)  SITE="${1#*=}" ;;
    --site)    SITE="$2"; shift ;;
  esac
  shift
done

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
"$PY" -m pip install --quiet rich

if [ -z "$TOKEN" ]; then
  echo ""
  echo "[?] Enter your agent token from the /contribute page:"
  read -r TOKEN
fi

# Secrets live in a private env file, not in world-readable launcher/unit files.
umask 077
cat > "$INSTALL_DIR/agent.env" << EOF
GHOSTBOY_TOKEN=$TOKEN
GHOSTBOY_API=$API
EOF
umask 022

# Create launcher script
cat > "$INSTALL_DIR/start.sh" << 'EOF'
#!/bin/bash
set -a; . "$HOME/.ghostboy/agent.env"; set +a
exec "$HOME/.ghostboy/venv/bin/python3" "$HOME/.ghostboy/ghostboy-agent.py"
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
ExecStart=$PY $INSTALL_DIR/ghostboy-agent.py --headless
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
  echo "    sudo systemctl start ghostboy"
fi

echo ""
echo "[✓] GH0ST_B0Y Node Agent installed at $INSTALL_DIR"
echo ""
echo "  Run now:   bash $INSTALL_DIR/start.sh"
echo "  Dashboard: https://llm.wattxchange.app/contribute/"
echo ""
