#!/bin/bash
# ============================================================
# MCP Marketing Automation - Server Setup Script
# Run this on your server (139.59.18.31) as root
# ============================================================

set -e

echo "=============================================="
echo "  MCP Marketing Automation - Setup"
echo "=============================================="
echo ""

# Install Python dependencies
echo "[1/6] Installing Python dependencies..."
pip3 install playwright requests python-dotenv schedule praw tweepy discord-webhook loguru pyyaml 2>/dev/null || pip install playwright requests python-dotenv schedule praw tweepy discord-webhook loguru pyyaml

# Install Playwright browsers
echo "[2/6] Installing Playwright Chromium..."
playwright install chromium
playwright install-deps chromium 2>/dev/null || echo "System deps may need manual install"

# Create project directory
PROJECT_DIR="/root/mcp-marketing-automation"
echo "[3/6] Setting up project directory: $PROJECT_DIR"
mkdir -p "$PROJECT_DIR"/{scripts,config,content,logs,data}

# Create .env from example if not exists
if [ ! -f "$PROJECT_DIR/config/.env" ]; then
    if [ -f "$PROJECT_DIR/config/.env.example" ]; then
        cp "$PROJECT_DIR/config/.env.example" "$PROJECT_DIR/config/.env"
    else
        cat > "$PROJECT_DIR/config/.env" << 'ENVFILE'
# ===== REDDIT =====
REDDIT_CLIENT_ID=
REDDIT_CLIENT_SECRET=
REDDIT_USERNAME=
REDDIT_PASSWORD=

# ===== TWITTER/X =====
TWITTER_USERNAME=
TWITTER_PASSWORD=
TWITTER_EMAIL=

# ===== PRODUCT HUNT =====
PRODUCT_HUNT_USERNAME=
PRODUCT_HUNT_PASSWORD=

# ===== DISCORD =====
DISCORD_WEBHOOK_URL=

# ===== MCP SERVER INFO =====
MCP_SERVER_URL=https://mcp.ariaagent.agency
MCP_SMITHERY_URL=https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
MCP_GITHUB_URL=https://github.com/aria-agentworks/sales-intelligence-mcp
MCP_LANDING_URL=https://mcp.ariaagent.agency
ENVFILE
    fi
    echo "  Created .env file - EDIT IT with your credentials!"
fi

# Create systemd service
echo "[4/6] Creating systemd service..."
cat > /etc/systemd/system/mcp-marketing.service << 'SERVICE'
[Unit]
Description=MCP Marketing Automation Daemon
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/mcp-marketing-automation
ExecStart=/usr/bin/python3 scripts/orchestrator.py --daemon --interval 3600
Restart=always
RestartSec=60
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
SERVICE

systemctl daemon-reload
systemctl enable mcp-marketing.service 2>/dev/null || echo "  Service created (enable after adding credentials)"

# Setup cron for hourly check (alternative to systemd)
echo "[5/6] Setting up cron jobs..."
(crontab -l 2>/dev/null | grep -v "mcp-marketing"; echo "# MCP Marketing Automation - run orchestrator every hour") | crontab -
(crontab -l 2>/dev/null | grep -v "mcp-marketing"; echo "0 * * * * cd /root/mcp-marketing-automation && /usr/bin/python3 scripts/orchestrator.py --run-all >> /root/mcp-marketing-automation/logs/cron.log 2>&1") | crontab -

echo "[6/6] Verifying installation..."
python3 -c "
from playwright.sync_api import sync_playwright
print('  Playwright: OK')
import yaml
print('  PyYAML: OK')
import requests
print('  Requests: OK')
from dotenv import load_dotenv
print('  python-dotenv: OK')
from loguru import logger
print('  Loguru: OK')
print('')
print('All dependencies verified!')
"

echo ""
echo "=============================================="
echo "  Setup Complete!"
echo "=============================================="
echo ""
echo "  NEXT STEPS:"
echo "  1. Edit credentials:  nano $PROJECT_DIR/config/.env"
echo "  2. Test login (visible browser):"
echo "     cd $PROJECT_DIR && python3 scripts/orchestrator.py --setup"
echo "  3. Run all automations:"
echo "     cd $PROJECT_DIR && python3 scripts/orchestrator.py --run-all"
echo "  4. Start daemon (runs every hour):"
echo "     systemctl start mcp-marketing.service"
echo "  5. Check status:"
echo "     cd $PROJECT_DIR && python3 scripts/orchestrator.py --status"
echo ""
echo "  Or use cron (already set up, runs hourly)."
echo "=============================================="
