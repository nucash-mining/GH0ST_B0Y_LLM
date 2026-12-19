#!/bin/bash
# GH0ST_B0Y Node Agent Installer
# Usage: curl -fsSL https://<site>/install.sh | bash -s -- --token YOUR_TOKEN --api https://<oracle-api>

set -e

TOKEN="${GHOSTBOY_TOKEN:-}"
API="${GHOSTBOY_API:-https://ghost-boy-llm.vercel.app}"
SITE="${GHOSTBOY_SITE:-$API}"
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

echo "[+] Installing Python dependencies..."
python3 -m pip install rich --quiet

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
exec python3 "$HOME/.ghostboy/ghostboy-agent.py"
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
ExecStart=/usr/bin/env python3 $INSTALL_DIR/ghostboy-agent.py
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
echo "  Or:        python3 $INSTALL_DIR/ghostboy-agent.py --token <token> --api $API"
echo ""
