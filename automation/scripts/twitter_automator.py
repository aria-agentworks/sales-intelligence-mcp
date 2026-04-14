"""
Twitter/X Auto-Posting Script
Uses Playwright browser automation to post tweets and threads.
Handles login, tweet creation, and thread replies.

Usage:
    python scripts/twitter_automator.py --tweet launch_announcement
    python scripts/twitter_automator.py --schedule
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

sys.path.insert(0, str(Path(__file__).parent.parent))

try:
    from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout
except ImportError:
    print("Playwright not installed. Run: pip install playwright && playwright install chromium")
    sys.exit(1)

CONFIG_DIR = Path(__file__).parent.parent / "config"
CONTENT_DIR = Path(__file__).parent.parent / "content"
DATA_DIR = Path(__file__).parent.parent / "data"
LOGS_DIR = Path(__file__).parent.parent / "logs"

from dotenv import load_dotenv
load_dotenv(CONFIG_DIR / ".env")

TWITTER_USERNAME = os.getenv("TWITTER_USERNAME", "")
TWITTER_PASSWORD = os.getenv("TWITTER_PASSWORD", "")
TWITTER_EMAIL = os.getenv("TWITTER_EMAIL", "")

for d in [DATA_DIR, LOGS_DIR]:
    d.mkdir(parents=True, exist_ok=True)

logger.add(LOGS_DIR / "twitter_{time}.log", rotation="1 day", retention="30 days")


class TwitterAutomator:
    def __init__(self, headless=True):
        self.headless = headless
        self.browser = None
        self.context = None
        self.page = None
        self.auth_file = DATA_DIR / "twitter_auth.json"
        self.post_history_file = DATA_DIR / "twitter_post_history.json"
        self.last_tweet_url = None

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
        """Login to Twitter/X using browser automation"""
        logger.info("Attempting Twitter/X login...")

        if self._load_cookies():
            self.page.goto("https://x.com/home")
            self.page.wait_for_load_state("networkidle", timeout=15000)
            time.sleep(3)
            if self._is_logged_in():
                logger.info("Twitter/X login successful (saved session)")
                return True

        try:
            # Navigate to login
            self.page.goto("https://x.com/i/flow/login")
            self.page.wait_for_load_state("networkidle")
            time.sleep(3)

            # Enter username
            username_input = self.page.query_selector('input[autocomplete="username"]')
            if username_input:
                username_input.fill(TWITTER_USERNAME)
                time.sleep(1)

                # Click Next
                next_btns = self.page.query_selector_all('button:has-text("Next")')
                for btn in next_btns:
                    if btn.is_visible():
                        btn.click()
                        break
                time.sleep(2)

            # Enter password
            password_input = self.page.query_selector('input[type="password"]')
            if password_input:
                password_input.fill(TWITTER_PASSWORD)
                time.sleep(1)

                # Click Log in
                login_btns = self.page.query_selector_all('button:has-text("Log in")')
                for btn in login_btns:
                    if btn.is_visible():
                        btn.click()
                        break
                time.sleep(5)

                # Handle potential email verification
                if self.page.query_selector('input[data-testid="ocfEnterTextTextInput"]'):
                    logger.info("Email verification required, entering email...")
                    email_input = self.page.query_selector('input[data-testid="ocfEnterTextTextInput"]')
                    if email_input:
                        email_input.fill(TWITTER_EMAIL)
                        time.sleep(1)
                        next_btns = self.page.query_selector_all('button:has-text("Next")')
                        for btn in next_btns:
                            if btn.is_visible():
                                btn.click()
                                break
                        time.sleep(3)

            self.page.wait_for_load_state("networkidle", timeout=15000)
            time.sleep(3)

            if self._is_logged_in():
                logger.info("Twitter/X login successful")
                self._save_cookies()
                return True
            else:
                logger.error("Twitter/X login failed - check credentials")
                return False

        except Exception as e:
            logger.error(f"Twitter/X login error: {e}")
            return False

    def _is_logged_in(self):
        """Check if logged into Twitter/X"""
        try:
            current_url = self.page.url
            if "login" in current_url:
                return False
            # Check for home timeline elements
            home_timeline = self.page.query_selector('[data-testid="primaryColumn"]')
            if home_timeline:
                return True
            tweet_btn = self.page.query_selector('a[data-testid="SideNav_NewTweet_Button"]')
            if tweet_btn:
                return True
        except:
            pass
        return False

    def _save_cookies(self):
        cookies = self.context.cookies()
        with open(self.auth_file, 'w') as f:
            json.dump(cookies, f)
        logger.info("Saved Twitter/X session cookies")

    def _load_cookies(self):
        if not self.auth_file.exists():
            return False
        try:
            with open(self.auth_file, 'r') as f:
                cookies = json.load(f)
            self.context.add_cookies(cookies)
            logger.info("Loaded Twitter/X session cookies")
            return True
        except:
            return False

    def load_tweets(self):
        tweets_file = CONTENT_DIR / "twitter_posts.yaml"
        with open(tweets_file, 'r') as f:
            data = yaml.safe_load(f)
        return data['tweets']

    def load_post_history(self):
        if not self.post_history_file.exists():
            return {}
        with open(self.post_history_file, 'r') as f:
            return json.load(f)

    def save_post_history(self, history):
        with open(self.post_history_file, 'w') as f:
            json.dump(history, f, indent=2)

    def can_post(self, tweet_id, history):
        key = tweet_id
        if key not in history:
            return True
        tweets = self.load_tweets()
        tweet_data = next((t for t in tweets if t['id'] == tweet_id), None)
        interval_days = tweet_data.get('interval_days', 7) if tweet_data else 7
        last_posted = datetime.fromisoformat(history[key])
        return datetime.now() >= last_posted + timedelta(days=interval_days)

    def post_tweet(self, text):
        """Post a single tweet"""
        try:
            # Navigate to home
            self.page.goto("https://x.com/home")
            self.page.wait_for_load_state("networkidle")
            time.sleep(2)

            # Click tweet button
            tweet_btn = self.page.query_selector('a[data-testid="SideNav_NewTweet_Button"]')
            if not tweet_btn:
                tweet_btn = self.page.query_selector('div[data-testid="SideNav_NewTweet_Button"]')
            if tweet_btn:
                tweet_btn.click()
                time.sleep(2)

            # Type tweet text
            editor = self.page.query_selector('[data-testid="tweetTextarea_0"]')
            if editor:
                editor.click()
                time.sleep(0.5)
                editor.fill(text)
                time.sleep(2)

                # Click post button
                post_btn = self.page.query_selector('[data-testid="tweetButtonInline"]')
                if not post_btn:
                    post_btn = self.page.query_selector('button[data-testid="tweetButton"]')
                if post_btn:
                    post_btn.click()
                    time.sleep(3)
                    self.page.wait_for_load_state("networkidle", timeout=10000)

                    # Get tweet URL
                    tweet_link = self.page.query_selector('a[href*="/status/"]')
                    if tweet_link:
                        self.last_tweet_url = tweet_link.get_attribute('href')
                        logger.info(f"Tweet posted: {self.last_tweet_url}")

                    logger.info("Tweet posted successfully")
                    return True

        except Exception as e:
            logger.error(f"Error posting tweet: {e}")
            return False

        return False

    def post_reply(self, parent_url, text):
        """Reply to a specific tweet"""
        try:
            self.page.goto(parent_url)
            self.page.wait_for_load_state("networkidle")
            time.sleep(2)

            # Click reply
            reply_btn = self.page.query_selector('[data-testid="reply"]')
            if reply_btn:
                reply_btn.click()
                time.sleep(1)

                # Type reply
                editor = self.page.query_selector('[data-testid="tweetTextarea_0"]')
                if editor:
                    editor.click()
                    time.sleep(0.5)
                    editor.fill(text)
                    time.sleep(1)

                    # Post reply
                    post_btn = self.page.query_selector('[data-testid="tweetButtonInline"]')
                    if post_btn:
                        post_btn.click()
                        time.sleep(2)
                        logger.info("Reply posted successfully")
                        return True

        except Exception as e:
            logger.error(f"Error posting reply: {e}")
            return False

        return False

    def post_thread(self, main_text, thread_texts):
        """Post a tweet with thread replies"""
        # Post main tweet
        success = self.post_tweet(main_text)
        if not success:
            return False

        if not self.last_tweet_url:
            logger.warning("Could not get tweet URL for thread")
            return False

        # Post thread replies
        parent_url = f"https://x.com{self.last_tweet_url}"
        for i, reply_text in enumerate(thread_texts):
            time.sleep(random.randint(30, 60))  # Wait between thread posts
            success = self.post_reply(parent_url, reply_text)
            if not success:
                logger.warning(f"Failed to post thread reply {i+1}")
                break
            time.sleep(random.randint(10, 20))

        return True

    def run_tweet(self, tweet_id):
        """Run a specific tweet"""
        tweets = self.load_tweets()
        tweet_data = next((t for t in tweets if t['id'] == tweet_id), None)

        if not tweet_data:
            logger.error(f"Tweet '{tweet_id}' not found")
            return False

        history = self.load_post_history()

        if not self.can_post(tweet_id, history):
            logger.info(f"Skipping tweet '{tweet_id}' - posted too recently")
            return False

        # Post main tweet
        text = tweet_data['text'].strip()
        thread = tweet_data.get('thread', [])

        if thread:
            success = self.post_thread(text, thread)
        else:
            success = self.post_tweet(text)

        if success:
            history[tweet_id] = datetime.now().isoformat()
            self.save_post_history(history)

        return success

    def run_all_eligible(self):
        """Post all eligible tweets"""
        tweets = self.load_tweets()
        history = self.load_post_history()

        for tweet in tweets:
            if self.can_post(tweet['id'], history):
                logger.info(f"Posting tweet: {tweet['id']}")
                self.run_tweet(tweet['id'])
                time.sleep(random.randint(300, 900))  # 5-15 min between tweets
            else:
                logger.info(f"Skipping tweet '{tweet['id']}' - posted too recently")


def main():
    parser = argparse.ArgumentParser(description="Twitter/X Auto-Poster")
    parser.add_argument('--tweet', type=str, help='Tweet ID to post')
    parser.add_argument('--all', action='store_true', help='Post all eligible tweets')
    parser.add_argument('--list', action='store_true', help='List available tweets')
    parser.add_argument('--visible', action='store_true', help='Run with visible browser')
    args = parser.parse_args()

    automator = TwitterAutomator(headless=not args.visible)

    if args.list:
        tweets = automator.load_tweets()
        for tweet in tweets:
            print(f"  {tweet['id']}: {tweet['text'][:60]}...")
            print(f"    Thread: {len(tweet.get('thread', []))} replies")
            print(f"    Interval: {tweet.get('interval_days', 7)} days")
        return

    try:
        automator.start()

        if not automator.login():
            logger.error("Failed to login to Twitter/X")
            return

        if args.tweet:
            automator.run_tweet(args.tweet)
        elif args.all:
            automator.run_all_eligible()
        else:
            parser.print_help()

    finally:
        automator.stop()


if __name__ == "__main__":
    main()
