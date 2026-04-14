"""
Reddit Auto-Posting Script
Uses Playwright browser automation to post to Reddit subreddits.
Handles login, post creation, and scheduling.

Usage:
    python scripts/reddit_automator.py --post launch_announcement
    python scripts/reddit_automator.py --schedule --interval 7
"""

import os
import sys
import time
import json
import yaml
import argparse
import random
from datetime import datetime, timedelta
from pathlib import Path
from loguru import logger

# Add parent to path
sys.path.insert(0, str(Path(__file__).parent.parent))

try:
    from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout
except ImportError:
    print("Playwright not installed. Run: pip install playwright && playwright install chromium")
    sys.exit(1)

# Configuration
CONFIG_DIR = Path(__file__).parent.parent / "config"
CONTENT_DIR = Path(__file__).parent.parent / "content"
DATA_DIR = Path(__file__).parent.parent / "data"
LOGS_DIR = Path(__file__).parent.parent / "logs"

# Load environment
from dotenv import load_dotenv
load_dotenv(CONFIG_DIR / ".env")

REDDIT_USERNAME = os.getenv("REDDIT_USERNAME", "")
REDDIT_PASSWORD = os.getenv("REDDIT_PASSWORD", "")

# Ensure directories exist
for d in [DATA_DIR, LOGS_DIR]:
    d.mkdir(parents=True, exist_ok=True)

# Setup logging
logger.add(LOGS_DIR / "reddit_{time}.log", rotation="1 day", retention="30 days")


class RedditAutomator:
    def __init__(self, headless=True):
        self.headless = headless
        self.browser = None
        self.context = None
        self.page = None
        self.auth_file = DATA_DIR / "reddit_auth.json"
        self.post_history_file = DATA_DIR / "reddit_post_history.json"

    def start(self):
        """Launch browser and create context"""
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
        """Close browser"""
        if self.context:
            self.context.close()
        if self.browser:
            self.browser.close()
        if self.playwright:
            self.playwright.stop()

    def login(self):
        """Login to Reddit using browser automation"""
        logger.info("Attempting Reddit login...")

        # Check for saved cookies
        if self._load_cookies():
            # Verify cookies still work
            self.page.goto("https://www.reddit.com/")
            self.page.wait_for_load_state("networkidle")
            if self._is_logged_in():
                logger.info("Reddit login successful (saved session)")
                return True

        # Fresh login
        try:
            self.page.goto("https://www.reddit.com/login/")
            self.page.wait_for_load_state("networkidle")
            time.sleep(2)

            # Click username field
            self.page.fill('input[name="username"]', REDDIT_USERNAME)
            time.sleep(1)
            self.page.fill('input[name="password"]', REDDIT_PASSWORD)
            time.sleep(1)

            # Click login button
            self.page.click('button[type="submit"]')
            self.page.wait_for_load_state("networkidle")
            time.sleep(3)

            if self._is_logged_in():
                logger.info("Reddit login successful")
                self._save_cookies()
                return True
            else:
                logger.error("Reddit login failed - check credentials")
                return False

        except Exception as e:
            logger.error(f"Reddit login error: {e}")
            return False

    def _is_logged_in(self):
        """Check if currently logged into Reddit"""
        try:
            self.page.goto("https://www.reddit.com/")
            self.page.wait_for_load_state("networkidle")
            # Check for user avatar or username element
            user_menu = self.page.query_selector('[data-testid="user-menu"]')
            if user_menu:
                return True
            # Alternative check
            if self.page.url != "https://www.reddit.com/login/" and "login" not in self.page.url:
                return True
        except:
            pass
        return False

    def _save_cookies(self):
        """Save browser cookies for session persistence"""
        cookies = self.context.cookies()
        with open(self.auth_file, 'w') as f:
            json.dump(cookies, f)
        logger.info("Saved Reddit session cookies")

    def _load_cookies(self):
        """Load saved cookies"""
        if not self.auth_file.exists():
            return False
        try:
            with open(self.auth_file, 'r') as f:
                cookies = json.load(f)
            self.context.add_cookies(cookies)
            logger.info("Loaded Reddit session cookies")
            return True
        except Exception as e:
            logger.warning(f"Failed to load cookies: {e}")
            return False

    def load_posts(self):
        """Load post templates from YAML"""
        posts_file = CONTENT_DIR / "reddit_posts.yaml"
        with open(posts_file, 'r') as f:
            data = yaml.safe_load(f)
        return data['posts']

    def load_post_history(self):
        """Load post history to avoid duplicates"""
        if not self.post_history_file.exists():
            return {}
        with open(self.post_history_file, 'r') as f:
            return json.load(f)

    def save_post_history(self, history):
        """Save post history"""
        with open(self.post_history_file, 'w') as f:
            json.dump(history, f, indent=2)

    def can_post(self, post_id, subreddit, history):
        """Check if enough time has passed since last post to this subreddit"""
        key = f"{post_id}_{subreddit}"
        if key not in history:
            return True

        last_posted = datetime.fromisoformat(history[key])
        posts_config = self.load_posts()
        post_data = next((p for p in posts_config if p['id'] == post_id), None)
        interval_days = post_data.get('interval_days', 30) if post_data else 30

        return datetime.now() >= last_posted + timedelta(days=interval_days)

    def post_to_subreddit(self, subreddit, title, body, post_type="self"):
        """Create a post on a specific subreddit"""
        logger.info(f"Posting to r/{subreddit}...")

        try:
            # Navigate to subreddit
            self.page.goto(f"https://www.reddit.com/r/{subreddit}/")
            self.page.wait_for_load_state("networkidle")
            time.sleep(2)

            # Click create post button
            create_btn = self.page.query_selector('a[href*="/submit"]')
            if not create_btn:
                create_btn = self.page.query_selector('button:has-text("Create Post")')
            if create_btn:
                create_btn.click()
                time.sleep(2)
            else:
                self.page.goto(f"https://www.reddit.com/r/{subreddit}/submit")
                self.page.wait_for_load_state("networkidle")
                time.sleep(2)

            # Select post type
            if post_type == "link":
                link_tab = self.page.query_selector('button:has-text("Link")')
                if link_tab:
                    link_tab.click()
                    time.sleep(1)
            else:
                text_tab = self.page.query_selector('button:has-text("Text")')
                if text_tab:
                    text_tab.click()
                    time.sleep(1)

            # Fill in title
            title_input = self.page.query_selector('input[name="title"]') or \
                         self.page.query_selector('[data-testid="post-title"]') or \
                         self.page.query_selector('#title-field textarea')
            if title_input:
                title_input.fill(title)
                time.sleep(1)

            # Fill in body (for text posts)
            if post_type == "self" and body:
                body_input = self.page.query_selector('[data-testid="post-body"]') or \
                            self.page.query_selector('#body-field textarea') or \
                            self.page.query_selector('.public-DraftEditor-content')
                if body_input:
                    body_input.click()
                    time.sleep(0.5)
                    body_input.fill(body)
                    time.sleep(1)

            # Submit post
            submit_btn = self.page.query_selector('button:has-text("Post")') or \
                        self.page.query_selector('[data-testid="post-submit"]')
            if submit_btn:
                submit_btn.click()
                self.page.wait_for_load_state("networkidle")
                time.sleep(3)

                # Check if post was created
                if "submit" not in self.page.url and self.page.url != f"https://www.reddit.com/r/{subreddit}/submit":
                    logger.info(f"Successfully posted to r/{subreddit}")
                    return True
                else:
                    logger.warning(f"Post to r/{subreddit} may have failed")
                    return False

        except PlaywrightTimeout:
            logger.error(f"Timeout posting to r/{subreddit}")
            return False
        except Exception as e:
            logger.error(f"Error posting to r/{subreddit}: {e}")
            return False

        return False

    def run_post(self, post_id):
        """Run a specific post to all configured subreddits"""
        posts = self.load_posts()
        post_data = next((p for p in posts if p['id'] == post_id), None)

        if not post_data:
            logger.error(f"Post '{post_id}' not found")
            return False

        history = self.load_post_history()
        results = {}

        for subreddit in post_data['subreddits']:
            if not self.can_post(post_id, subreddit, history):
                logger.info(f"Skipping r/{subreddit} - posted too recently")
                results[subreddit] = "skipped (too recent)"
                continue

            # Add random delay between posts (3-8 minutes) to avoid spam detection
            if results:
                delay = random.randint(180, 480)
                logger.info(f"Waiting {delay}s before next post...")
                time.sleep(delay)

            success = self.post_to_subreddit(
                subreddit,
                post_data['title'],
                post_data['body'],
                post_data.get('post_type', 'self')
            )

            results[subreddit] = "success" if success else "failed"

            if success:
                history[f"{post_id}_{subreddit}"] = datetime.now().isoformat()
                self.save_post_history(history)

            # Random delay after posting
            time.sleep(random.randint(5, 15))

        logger.info(f"Post '{post_id}' results: {results}")
        return results

    def run_all_eligible(self):
        """Run all posts that are eligible to be posted"""
        posts = self.load_posts()
        history = self.load_post_history()

        for post in posts:
            eligible = False
            for subreddit in post['subreddits']:
                if self.can_post(post['id'], subreddit, history):
                    eligible = True
                    break

            if eligible:
                logger.info(f"Running eligible post: {post['id']}")
                self.run_post(post['id'])
            else:
                logger.info(f"Skipping post '{post['id']}' - all subreddits posted recently")


def main():
    parser = argparse.ArgumentParser(description="Reddit Auto-Poster")
    parser.add_argument('--post', type=str, help='Post ID to publish')
    parser.add_argument('--all', action='store_true', help='Run all eligible posts')
    parser.add_argument('--list', action='store_true', help='List available posts')
    parser.add_argument('--visible', action='store_true', help='Run with visible browser')
    args = parser.parse_args()

    automator = RedditAutomator(headless=not args.visible)

    if args.list:
        posts = automator.load_posts()
        for post in posts:
            print(f"  {post['id']}: {post['title'][:60]}...")
            print(f"    Subreddits: {', '.join(post['subreddits'])}")
            print(f"    Interval: {post.get('interval_days', 30)} days")
        return

    try:
        automator.start()

        if not automator.login():
            logger.error("Failed to login to Reddit")
            return

        if args.post:
            automator.run_post(args.post)
        elif args.all:
            automator.run_all_eligible()
        else:
            parser.print_help()

    finally:
        automator.stop()


if __name__ == "__main__":
    main()
