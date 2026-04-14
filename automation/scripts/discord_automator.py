"""
Discord Auto-Posting Script
Uses Discord Webhooks for reliable message delivery.
No browser automation needed - webhooks are the official API.

Usage:
    python scripts/discord_automator.py --message mcp_servers_intro
    python scripts/discord_automator.py --all
"""

import os
import sys
import time
import json
import yaml
import argparse
from datetime import datetime, timedelta
from pathlib import Path
from loguru import logger
import requests

sys.path.insert(0, str(Path(__file__).parent.parent))

CONFIG_DIR = Path(__file__).parent.parent / "config"
CONTENT_DIR = Path(__file__).parent.parent / "content"
DATA_DIR = Path(__file__).parent.parent / "data"
LOGS_DIR = Path(__file__).parent.parent / "logs"

from dotenv import load_dotenv
load_dotenv(CONFIG_DIR / ".env")

DISCORD_WEBHOOK_URL = os.getenv("DISCORD_WEBHOOK_URL", "")

for d in [DATA_DIR, LOGS_DIR]:
    d.mkdir(parents=True, exist_ok=True)

logger.add(LOGS_DIR / "discord_{time}.log", rotation="1 day", retention="30 days")


class DiscordAutomator:
    def __init__(self):
        self.webhook_url = DISCORD_WEBHOOK_URL
        self.post_history_file = DATA_DIR / "discord_post_history.json"

    def load_messages(self):
        messages_file = CONTENT_DIR / "discord_messages.yaml"
        with open(messages_file, 'r') as f:
            data = yaml.safe_load(f)
        return data['messages']

    def load_post_history(self):
        if not self.post_history_file.exists():
            return {}
        with open(self.post_history_file, 'r') as f:
            return json.load(f)

    def save_post_history(self, history):
        with open(self.post_history_file, 'w') as f:
            json.dump(history, f, indent=2)

    def can_post(self, message_id, history):
        key = message_id
        if key not in history:
            return True
        messages = self.load_messages()
        msg_data = next((m for m in messages if m['id'] == message_id), None)
        interval_days = msg_data.get('interval_days', 30) if msg_data else 30
        last_posted = datetime.fromisoformat(history[key])
        return datetime.now() >= last_posted + timedelta(days=interval_days)

    def send_message(self, title, body):
        """Send a message via Discord webhook"""
        if not self.webhook_url:
            logger.error("No Discord webhook URL configured")
            return False

        # Format body as Discord embed
        # Discord has 4096 char limit per message, embed description limit is 4096
        # Title limit is 256 chars

        formatted_body = body.strip().replace('\\n', '\n')

        # Split if too long
        if len(formatted_body) > 3500:
            # Send in parts
            parts = self._split_message(formatted_body, 3500)
            for i, part in enumerate(parts):
                payload = {
                    "content": f"**{title}** (Part {i+1}/{len(parts)})\n\n{part}" if len(parts) > 1 else f"**{title}**\n\n{part}",
                    "username": "Sales Intelligence MCP"
                }
                self._send_webhook(payload)
                if i < len(parts) - 1:
                    time.sleep(2)
        else:
            payload = {
                "embeds": [{
                    "title": title[:256],
                    "description": formatted_body[:4096],
                    "color": 0x5865F2,  # Discord blurple
                    "footer": {
                        "text": "Sales Intelligence MCP | mcp.ariaagent.agency"
                    },
                    "timestamp": datetime.utcnow().isoformat()
                }],
                "username": "Sales Intelligence MCP"
            }
            self._send_webhook(payload)

        return True

    def _split_message(self, text, max_length):
        """Split long messages at paragraph boundaries"""
        paragraphs = text.split('\n\n')
        parts = []
        current = ""

        for para in paragraphs:
            if len(current) + len(para) + 2 > max_length:
                if current:
                    parts.append(current.strip())
                current = para
            else:
                current += "\n\n" + para

        if current.strip():
            parts.append(current.strip())

        return parts if parts else [text[:max_length]]

    def _send_webhook(self, payload):
        """Send webhook request"""
        try:
            response = requests.post(
                self.webhook_url,
                json=payload,
                timeout=30
            )
            if response.status_code == 204:
                logger.info("Discord message sent successfully")
                return True
            else:
                logger.error(f"Discord webhook error: {response.status_code} - {response.text}")
                return False
        except Exception as e:
            logger.error(f"Discord send error: {e}")
            return False

    def run_message(self, message_id):
        """Send a specific message"""
        messages = self.load_messages()
        msg_data = next((m for m in messages if m['id'] == message_id), None)

        if not msg_data:
            logger.error(f"Message '{message_id}' not found")
            return False

        history = self.load_post_history()

        if not self.can_post(message_id, history):
            logger.info(f"Skipping message '{message_id}' - sent too recently")
            return False

        success = self.send_message(msg_data['title'], msg_data['body'])

        if success:
            history[message_id] = datetime.now().isoformat()
            self.save_post_history(history)

        return success

    def run_all_eligible(self):
        """Send all eligible messages"""
        messages = self.load_messages()
        history = self.load_post_history()

        for msg in messages:
            if self.can_post(msg['id'], history):
                logger.info(f"Sending message: {msg['id']}")
                self.run_message(msg['id'])
                time.sleep(5)
            else:
                logger.info(f"Skipping message '{msg['id']}' - sent too recently")


def main():
    parser = argparse.ArgumentParser(description="Discord Auto-Poster")
    parser.add_argument('--message', type=str, help='Message ID to send')
    parser.add_argument('--all', action='store_true', help='Send all eligible messages')
    parser.add_argument('--list', action='store_true', help='List available messages')
    parser.add_argument('--test', action='store_true', help='Send test message')
    args = parser.parse_args()

    automator = DiscordAutomator()

    if args.list:
        messages = automator.load_messages()
        for msg in messages:
            print(f"  {msg['id']}: {msg['title']}")
            print(f"    Interval: {msg.get('interval_days', 30)} days")
        return

    if args.test:
        success = automator.send_message(
            "Test Message",
            "This is a test message from the MCP Marketing Automation system. If you see this, the webhook is working correctly!"
        )
        print(f"Test message sent: {success}")
        return

    if args.message:
        automator.run_message(args.message)
    elif args.all:
        automator.run_all_eligible()
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
