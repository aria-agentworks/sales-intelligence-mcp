"""
Master Marketing Automation Orchestrator
Runs all marketing automations on schedule.

Usage:
    python scripts/orchestrator.py --run-all          # Run all eligible posts now
    python scripts/orchestrator.py --daemon           # Run as daemon (check every hour)
    python scripts/orchestrator.py --status           # Show status of all automations
    python scripts/orchestrator.py --setup-first-login # Interactive first login setup
"""

import os
import sys
import time
import json
import argparse
import subprocess
from datetime import datetime
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))

CONFIG_DIR = Path(__file__).parent.parent / "config"
DATA_DIR = Path(__file__).parent.parent / "data"
LOGS_DIR = Path(__file__).parent.parent / "logs"
SCRIPTS_DIR = Path(__file__).parent

for d in [DATA_DIR, LOGS_DIR]:
    d.mkdir(parents=True, exist_ok=True)

logger.add(LOGS_DIR / "orchestrator_{time}.log", rotation="1 day", retention="30 days")
logger.add(sys.stderr, level="INFO")

STATUS_FILE = DATA_DIR / "automation_status.json"

# Schedule configuration (hour in UTC)
SCHEDULE = {
    "reddit": {"hour": 9, "minute": 0, "enabled": True},
    "twitter": {"hour": 10, "minute": 30, "enabled": True},
    "discord": {"hour": 11, "minute": 0, "enabled": True},
    "producthunt": {"hour": 0, "minute": 1, "enabled": False},  # Only on launch day
}


def load_status():
    if not STATUS_FILE.exists():
        return {"last_run": {}, "results": {}}
    with open(STATUS_FILE, 'r') as f:
        return json.load(f)


def save_status(status):
    with open(STATUS_FILE, 'w') as f:
        json.dump(status, f, indent=2)


def should_run(platform, status):
    """Check if the platform should run based on schedule"""
    if not SCHEDULE.get(platform, {}).get("enabled", False):
        return False

    now = datetime.utcnow()
    scheduled_hour = SCHEDULE[platform]["hour"]
    scheduled_minute = SCHEDULE[platform]["minute"]

    # Check if we already ran today
    today_key = now.strftime("%Y-%m-%d")
    last_run = status.get("last_run", {}).get(platform, "")

    if last_run and last_run.startswith(today_key):
        return False

    # Check if it's the right time window (within 30 min of scheduled time)
    scheduled_minutes = scheduled_hour * 60 + scheduled_minute
    current_minutes = now.hour * 60 + now.minute

    return abs(current_minutes - scheduled_minutes) <= 30


def run_platform(platform, visible=False):
    """Run a specific platform's automation"""
    visible_flag = "--visible" if visible else ""
    python = sys.executable

    scripts = {
        "reddit": ("reddit_automator.py", "--all"),
        "twitter": ("twitter_automator.py", "--all"),
        "discord": ("discord_automator.py", "--all"),
        "producthunt": ("producthunt_automator.py", "--launch"),
    }

    if platform not in scripts:
        logger.error(f"Unknown platform: {platform}")
        return False

    script_name, script_args = scripts[platform]
    script_path = SCRIPTS_DIR / script_name

    if not script_path.exists():
        logger.error(f"Script not found: {script_path}")
        return False

    try:
        cmd = [python, str(script_path), script_args]
        if visible_flag:
            cmd.append(visible_flag)

        logger.info(f"Running {platform} automation: {' '.join(cmd)}")
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=600)

        if result.returncode == 0:
            logger.info(f"{platform} automation completed successfully")
            return True
        else:
            logger.error(f"{platform} automation failed: {result.stderr}")
            return False

    except subprocess.TimeoutExpired:
        logger.error(f"{platform} automation timed out")
        return False
    except Exception as e:
        logger.error(f"{platform} automation error: {e}")
        return False


def run_all(visible=False):
    """Run all enabled platforms"""
    status = load_status()
    results = {}

    for platform in SCHEDULE:
        if not SCHEDULE[platform].get("enabled", False):
            logger.info(f"Skipping {platform} (disabled)")
            continue

        if should_run(platform, status):
            success = run_platform(platform, visible)
            status["last_run"][platform] = datetime.utcnow().isoformat()
            status["results"][platform] = {
                "last_run": datetime.utcnow().isoformat(),
                "success": success
            }
        else:
            logger.info(f"Skipping {platform} (not scheduled yet or already ran today)")

    save_status(status)
    return status


def run_daemon(interval=3600, visible=False):
    """Run as daemon, checking schedule every interval seconds"""
    logger.info(f"Starting orchestrator daemon (check interval: {interval}s)")
    logger.info(f"Schedule: {json.dumps({k: f'{v[\"hour\"]}:{v[\"minute\"]:02d}' for k, v in SCHEDULE.items() if v.get('enabled')}, indent=2)}")

    while True:
        try:
            logger.info(f"Daemon check at {datetime.utcnow().isoformat()}")
            run_all(visible)
        except Exception as e:
            logger.error(f"Daemon error: {e}")

        time.sleep(interval)


def show_status():
    """Show current automation status"""
    status = load_status()

    print("\n" + "=" * 60)
    print("  MCP Marketing Automation - Status")
    print("=" * 60)

    for platform, config in SCHEDULE.items():
        enabled = "✓" if config.get("enabled") else "✗"
        schedule = f"{config['hour']:02d}:{config['minute']:02d} UTC"
        last_run = status.get("last_run", {}).get(platform, "Never")
        last_result = status.get("results", {}).get(platform, {}).get("success", None)
        result_str = "✓ Success" if last_result else ("✗ Failed" if last_result is not None else "-")

        print(f"\n  [{enabled}] {platform.upper()}")
        print(f"      Schedule: {schedule}")
        print(f"      Last Run: {last_run}")
        print(f"      Result:   {result_str}")

    print("\n" + "=" * 60)


def setup_first_login():
    """Interactive setup - login to each platform with visible browser"""
    print("\n" + "=" * 60)
    print("  MCP Marketing Automation - First Login Setup")
    print("=" * 60)
    print("\nThis will open a visible browser for each platform.")
    print("Please log in when prompted. Your session will be saved.\n")

    platforms = ["reddit", "twitter", "producthunt"]

    for platform in platforms:
        print(f"\n--- Setting up {platform.upper()} ---")
        success = run_platform(platform, visible=True)
        if success:
            print(f"✓ {platform.upper()} login saved successfully")
        else:
            print(f"✗ {platform.upper()} login failed - you can retry later")

    print("\n" + "=" * 60)
    print("  Setup complete! Edit .env for any missing credentials.")
    print("  Run: python scripts/orchestrator.py --daemon")
    print("=" * 60)


def main():
    parser = argparse.ArgumentParser(description="Marketing Automation Orchestrator")
    parser.add_argument('--run-all', action='store_true', help='Run all eligible automations now')
    parser.add_argument('--daemon', action='store_true', help='Run as daemon')
    parser.add_argument('--status', action='store_true', help='Show automation status')
    parser.add_argument('--setup', action='store_true', help='Interactive first login setup')
    parser.add_argument('--platform', type=str, help='Run specific platform (reddit/twitter/discord/producthunt)')
    parser.add_argument('--visible', action='store_true', help='Use visible browser')
    parser.add_argument('--interval', type=int, default=3600, help='Daemon check interval (seconds)')
    args = parser.parse_args()

    if args.status:
        show_status()
    elif args.setup:
        setup_first_login()
    elif args.daemon:
        run_daemon(args.interval, args.visible)
    elif args.run_all:
        run_all(args.visible)
    elif args.platform:
        run_platform(args.platform, args.visible)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
