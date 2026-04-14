"""
Product Hunt Launch Automation Script
Uses Playwright to create Product Hunt launch page and submit.

Usage:
    python scripts/producthunt_automator.py --launch
    python scripts/producthunt_automator.py --upvote "https://www.producthunt.com/posts/..."
"""

import os
import sys
import time
import json
import argparse
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))

try:
    from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout
except ImportError:
    print("Playwright not installed. Run: pip install playwright && playwright install chromium")
    sys.exit(1)

CONFIG_DIR = Path(__file__).parent.parent / "config"
DATA_DIR = Path(__file__).parent.parent / "data"
LOGS_DIR = Path(__file__).parent.parent / "logs"

from dotenv import load_dotenv
load_dotenv(CONFIG_DIR / ".env")

PH_USERNAME = os.getenv("PRODUCT_HUNT_USERNAME", "")
PH_PASSWORD = os.getenv("PRODUCT_HUNT_PASSWORD", "")

MCP_SERVER_URL = os.getenv("MCP_SERVER_URL", "https://mcp.ariaagent.agency")
MCP_GITHUB_URL = os.getenv("MCP_GITHUB_URL", "https://github.com/aria-agentworks/sales-intelligence-mcp")
MCP_SMITHERY_URL = os.getenv("MCP_SMITHERY_URL", "https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp")

for d in [DATA_DIR, LOGS_DIR]:
    d.mkdir(parents=True, exist_ok=True)

logger.add(LOGS_DIR / "producthunt_{time}.log", rotation="1 day", retention="30 days")

# Product Hunt launch data
PH_LAUNCH_DATA = {
    "name": "Sales Intelligence MCP",
    "tagline": "12 AI-powered sales tools for Claude, GPT, Cursor & Windsurf",
    "description": """Sales Intelligence MCP server that transforms any AI assistant into a complete sales team. With 12 powerful tools, you can research companies, score leads, generate personalized outreach, sync with your CRM, analyze competitors, and forecast sales - all through natural conversation.

**Why Sales Intelligence MCP?**

Instead of switching between 10 different SaaS tools, you can now perform comprehensive sales operations directly inside Claude Desktop, ChatGPT, Cursor, Windsurf, or any MCP-compatible AI client. Just describe what you need in natural language, and the AI handles the rest.

**The 12 Tools:**

1. Company Research & Enrichment - Get real-time company data, industry info, tech stack, and social profiles
2. Lead Scoring - AI-powered qualification with custom scoring criteria (0-100)
3. Outreach Automation - Generate personalized emails using prospect and company data
4. CRM Sync - Keep your pipeline data in sync across platforms
5. Competitor Analysis - Track and compare competitor intelligence
6. News Monitoring - Stay updated on industry and company news
7. Email Finder - Find and verify professional email addresses
8. Domain Lookup - Comprehensive intelligence from any company domain
9. Sales Pipeline Management - Track deals through every stage
10. Meeting Scheduler - Automate meeting coordination
11. Contact Management - Organize and manage your professional network
12. Sales Forecasting - Predict revenue with AI-powered models

**Installation:**

Install in 30 seconds from Smithery.ai - just add @aria-agentworks/sales-intelligence-mcp to your MCP client. Works with Claude Desktop, Cursor, Windsurf, and any standard MCP client.

**Pricing:**

Free tier: 50 operations/month (no credit card required)
Starter: $29/month for power users
Pro: $49/month for teams

**Open Source:** MIT licensed, fully transparent codebase on GitHub.""",
    "topics": ["MCP", "Sales", "AI", "Claude", "GPT", "Automation", "CRM", "Lead Generation"],
    "links": {
        "Website": MCP_SERVER_URL,
        "GitHub": MCP_GITHUB_URL,
        "Smithery": MCP_SMITHERY_URL,
    }
}


class ProductHuntAutomator:
    def __init__(self, headless=True):
        self.headless = headless
        self.browser = None
        self.context = None
        self.page = None
        self.auth_file = DATA_DIR / "ph_auth.json"

    def start(self):
        self.playwright = sync_playwright().start()
        self.browser = self.playwright.chromium.launch(
            headless=self.headless,
            args=['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        )
        self.context = self.browser.new_context(
            viewport={'width': 1280, 'height': 720},
            user_agent='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36'
        )
        self.page = self.context.new_page()

    def stop(self):
        if self.context:
            self.context.close()
        if self.browser:
            self.browser.close()
        if self.playwright:
            self.playwright.stop()

    def login(self):
        """Login to Product Hunt"""
        logger.info("Attempting Product Hunt login...")

        if self._load_cookies():
            self.page.goto("https://www.producthunt.com/")
            self.page.wait_for_load_state("networkidle", timeout=15000)
            time.sleep(3)
            if "login" not in self.page.url:
                logger.info("Product Hunt login successful (saved session)")
                return True

        try:
            self.page.goto("https://www.producthunt.com/login")
            self.page.wait_for_load_state("networkidle")
            time.sleep(2)

            # Enter email/username
            email_input = self.page.query_selector('input[type="email"]') or \
                         self.page.query_selector('input[name="email"]') or \
                         self.page.query_selector('input[name="username"]')
            if email_input:
                email_input.fill(PH_USERNAME)
                time.sleep(1)

                # Click Continue
                continue_btn = self.page.query_selector('button[type="submit"]')
                if continue_btn:
                    continue_btn.click()
                    time.sleep(3)

            # Enter password
            password_input = self.page.query_selector('input[type="password"]')
            if password_input:
                password_input.fill(PH_PASSWORD)
                time.sleep(1)

                login_btn = self.page.query_selector('button[type="submit"]')
                if login_btn:
                    login_btn.click()
                    time.sleep(5)

            self.page.wait_for_load_state("networkidle", timeout=15000)
            time.sleep(3)

            if "login" not in self.page.url:
                logger.info("Product Hunt login successful")
                self._save_cookies()
                return True

        except Exception as e:
            logger.error(f"Product Hunt login error: {e}")
            return False

        return False

    def _save_cookies(self):
        cookies = self.context.cookies()
        with open(self.auth_file, 'w') as f:
            json.dump(cookies, f)

    def _load_cookies(self):
        if not self.auth_file.exists():
            return False
        try:
            with open(self.auth_file, 'r') as f:
                cookies = json.load(f)
            self.context.add_cookies(cookies)
            return True
        except:
            return False

    def create_launch(self):
        """Create a new Product Hunt launch"""
        logger.info("Creating Product Hunt launch...")

        try:
            # Navigate to submit page
            self.page.goto("https://www.producthunt.com/posts/new")
            self.page.wait_for_load_state("networkidle")
            time.sleep(3)

            data = PH_LAUNCH_DATA

            # Fill in name
            name_input = self.page.query_selector('input[name="name"]') or \
                        self.page.query_selector('input[placeholder*="name"]')
            if name_input:
                name_input.fill(data['name'])
                time.sleep(1)

            # Fill in tagline
            tagline_input = self.page.query_selector('input[name="tagline"]') or \
                           self.page.query_selector('input[placeholder*="tagline"]')
            if tagline_input:
                tagline_input.fill(data['tagline'])
                time.sleep(1)

            # Fill in description (use textarea or contenteditable)
            desc_input = self.page.query_selector('textarea[name="description"]') or \
                        self.page.query_selector('[contenteditable="true"]')
            if desc_input:
                desc_input.click()
                time.sleep(0.5)
                desc_input.fill(data['description'])
                time.sleep(2)

            # Add topics (if there's a topics field)
            for topic in data['topics']:
                try:
                    topic_input = self.page.query_selector('input[placeholder*="topic"]') or \
                                 self.page.query_selector('input[placeholder*="tag"]')
                    if topic_input:
                        topic_input.fill(topic)
                        time.sleep(0.5)
                        # Select from dropdown if it appears
                        first_option = self.page.query_selector('[role="option"]') or \
                                      self.page.query_selector('.autocomplete-item')
                        if first_option:
                            first_option.click()
                            time.sleep(0.5)
                except:
                    pass

            # Add links
            for link_name, link_url in data['links'].items():
                try:
                    # Look for link input fields
                    link_inputs = self.page.query_selector_all('input[type="url"]')
                    if link_inputs:
                        for inp in link_inputs:
                            placeholder = inp.get_attribute('placeholder') or ''
                            if link_name.lower() in placeholder.lower() or not placeholder:
                                inp.fill(link_url)
                                time.sleep(0.5)
                                break
                except:
                    pass

            logger.info("Product Hunt launch form filled. Review and submit manually or add screenshot URL.")
            logger.info(f"Launch page URL: {self.page.url}")

            return True

        except Exception as e:
            logger.error(f"Error creating Product Hunt launch: {e}")
            return False

    def upvote(self, post_url):
        """Upvote a specific Product Hunt post"""
        logger.info(f"Upvoting: {post_url}")

        try:
            self.page.goto(post_url)
            self.page.wait_for_load_state("networkidle")
            time.sleep(3)

            # Find and click upvote button
            upvote_btn = self.page.query_selector('[data-testid="vote-button"]') or \
                        self.page.query_selector('button[class*="vote"]') or \
                        self.page.query_selector('svg[class*="vote"]')

            if upvote_btn:
                upvote_btn.click()
                logger.info("Upvoted successfully")
                time.sleep(2)
                return True
            else:
                logger.warning("Could not find upvote button")
                return False

        except Exception as e:
            logger.error(f"Error upvoting: {e}")
            return False


def main():
    parser = argparse.ArgumentParser(description="Product Hunt Automation")
    parser.add_argument('--launch', action='store_true', help='Create a new launch')
    parser.add_argument('--upvote', type=str, help='URL of post to upvote')
    parser.add_argument('--visible', action='store_true', help='Run with visible browser')
    args = parser.parse_args()

    automator = ProductHuntAutomator(headless=not args.visible)

    try:
        automator.start()

        if not automator.login():
            logger.error("Failed to login to Product Hunt")
            return

        if args.launch:
            automator.create_launch()
        elif args.upvote:
            automator.upvote(args.upvote)
        else:
            parser.print_help()

    finally:
        automator.stop()


if __name__ == "__main__":
    main()
