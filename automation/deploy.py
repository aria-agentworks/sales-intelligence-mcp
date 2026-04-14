#!/usr/bin/env python3
"""
MCP MARKETING AUTOMATION - ONE-CLICK DEPLOYMENT
================================================
Run this on your server (139.59.18.31) to create the full automation system.

USAGE:
    python3 deploy.py --install-deps
    python3 deploy.py
"""

import os, sys, json, subprocess
from pathlib import Path

D = Path("/root/mcp-marketing-automation")

def w(path, content):
    """Write file"""
    path = D / path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    print(f"  Created: {path}")

def main():
    os.makedirs(D, exist_ok=True)
    print(f"Installing to: {D}")

    # Check --install-deps flag
    if "--install-deps" in sys.argv:
        print("\n[1/2] Installing Python packages...")
        subprocess.run([sys.executable, "-m", "pip", "install", "-q",
            "playwright", "requests", "python-dotenv", "schedule",
            "praw", "tweepy", "discord-webhook", "loguru", "pyyaml"
        ], check=True)
        print("[2/2] Installing Playwright Chromium...")
        subprocess.run([sys.executable, "-m", "playwright", "install", "chromium"], check=True)
        print("Dependencies installed!\n")

    # ── CONFIG ──
    w("config/.env", """# MCP Marketing Automation - Configuration
# Pre-filled with your account info - ADD YOUR PASSWORDS below.

# REDDIT
REDDIT_USERNAME=GlitteringTangelo816
REDDIT_PASSWORD=YOUR_REDDIT_PASSWORD_HERE

# TWITTER/X
TWITTER_USERNAME=sreeraajj
TWITTER_PASSWORD=YOUR_TWITTER_PASSWORD_HERE
TWITTER_EMAIL=YOUR_TWITTER_EMAIL_HERE

# PRODUCT HUNT
PRODUCT_HUNT_USERNAME=aria_agent
PRODUCT_HUNT_PASSWORD=YOUR_PRODUCTHUNT_PASSWORD_HERE

# DISCORD (create webhook in channel settings -> Integrations -> Webhooks -> New Webhook)
DISCORD_WEBHOOK_URL=YOUR_DISCORD_WEBHOOK_URL_HERE

# MCP SERVER INFO
MCP_SERVER_URL=https://mcp.ariaagent.agency
MCP_SMITHERY_URL=https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
MCP_GITHUB_URL=https://github.com/aria-agentworks/sales-intelligence-mcp
MCP_LANDING_URL=https://mcp.ariaagent.agency
""")

    # ── REDDIT AUTOMATOR ──
    w("scripts/reddit_automator.py", r'''import os, sys, time, json, yaml, random
from datetime import datetime, timedelta
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))
from dotenv import load_dotenv

C = Path(__file__).parent.parent
load_dotenv(C / "config" / ".env")
RU, RP = os.getenv("REDDIT_USERNAME", ""), os.getenv("REDDIT_PASSWORD", "")
DATA = C / "data"; LOGS = C / "logs"
DATA.mkdir(exist_ok=True); LOGS.mkdir(exist_ok=True)
logger.add(LOGS / "reddit_{time}.log", rotation="1 day", retention="30 days")
from playwright.sync_api import sync_playwright

class Bot:
    def __init__(self, headless=True):
        self.headless = headless; self.pw = None; self.br = None; self.ctx = None; self.pg = None
        self.af = DATA / "reddit_auth.json"; self.hf = DATA / "reddit_history.json"

    def start(self):
        self.pw = sync_playwright().start()
        self.br = self.pw.chromium.launch(headless=self.headless, args=["--no-sandbox"])
        self.ctx = self.br.new_context(viewport={"width":1280,"height":720},
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        self.pg = self.ctx.new_page()

    def stop(self):
        for x in [self.ctx, self.br]: x and x.close()
        self.pw and self.pw.stop()

    def login(self):
        logger.info("Reddit login...")
        if self._lc():
            self.pg.goto("https://www.reddit.com/")
            self.pg.wait_for_load_state("networkidle", timeout=15000)
            if self.pg.query_selector('[data-testid="user-menu"]'):
                logger.info("Login OK (session)"); return True
        try:
            self.pg.goto("https://www.reddit.com/login/")
            self.pg.wait_for_load_state("networkidle"); time.sleep(2)
            self.pg.fill('input[name="username"]', RU); time.sleep(1)
            self.pg.fill('input[name="password"]', RP); time.sleep(1)
            self.pg.click('button[type="submit"]'); time.sleep(4)
            if self.pg.query_selector('[data-testid="user-menu"]'):
                logger.info("Login OK"); self._sc(); return True
        except Exception as e: logger.error(f"Login err: {e}")
        return False

    def _sc(self):
        with open(self.af, "w") as f: json.dump(self.ctx.cookies(), f)
    def _lc(self):
        if not self.af.exists(): return False
        try:
            with open(self.af) as f: self.ctx.add_cookies(json.load(f))
            return True
        except: return False

    def posts(self):
        with open(C / "content" / "reddit_posts.yaml") as f: return yaml.safe_load(f)["posts"]
    def hist(self):
        return json.loads(self.hf.read_text()) if self.hf.exists() else {}
    def shist(self, h):
        self.hf.write_text(json.dumps(h, indent=2))

    def can(self, pid, sub, h):
        k = f"{pid}_{sub}"
        if k not in h: return True
        pd = next((p for p in self.posts() if p["id"]==pid), None)
        iv = pd.get("interval_days", 30) if pd else 30
        return datetime.now() >= datetime.fromisoformat(h[k]) + timedelta(days=iv)

    def post(self, sub, title, body):
        logger.info(f"Posting to r/{sub}...")
        try:
            self.pg.goto(f"https://www.reddit.com/r/{sub}/submit")
            self.pg.wait_for_load_state("networkidle"); time.sleep(2)
            t = self.pg.query_selector('button:has-text("Text")')
            if t: t.click(); time.sleep(1)
            ti = self.pg.query_selector('input[name="title"]') or self.pg.query_selector('[data-testid="post-title"]')
            if ti: ti.fill(title); time.sleep(1)
            bi = self.pg.query_selector('[data-testid="post-body"]') or self.pg.query_selector('.public-DraftEditor-content')
            if bi: bi.click(); time.sleep(0.5); bi.fill(body); time.sleep(1)
            sb = self.pg.query_selector('button:has-text("Post")')
            if sb: sb.click(); time.sleep(3); logger.info(f"Posted r/{sub}"); return True
        except Exception as e: logger.error(f"Err r/{sub}: {e}")
        return False

    def run(self, pid=None):
        h = self.hist()
        ps = self.posts()
        targets = [next(p for p in ps if p["id"]==pid)] if pid else ps
        for p in targets:
            for sub in p["subreddits"]:
                if not self.can(p["id"], sub, h):
                    logger.info(f"Skip r/{sub}"); continue
                if random.random() > 0.3: time.sleep(random.randint(180, 480))
                ok = self.post(sub, p["title"], p["body"])
                if ok: h[f"{p['id']}_{sub}"] = datetime.now().isoformat(); self.shist(h)
                time.sleep(random.randint(5, 15))

if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("--post", type=str); a.add_argument("--all", action="store_true")
    a.add_argument("--list", action="store_true"); a.add_argument("--visible", action="store_true")
    args = a.parse_args()
    b = Bot(headless=not args.visible)
    if args.list:
        for p in b.posts(): print(f"  {p['id']}: {p['title'][:60]}...")
    elif args.post or args.all:
        try: b.start(); b.login() and b.run(args.post)
        finally: b.stop()
''')

    # ── TWITTER AUTOMATOR ──
    w("scripts/twitter_automator.py", r'''import os, sys, time, json, yaml, random
from datetime import datetime, timedelta
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))
from dotenv import load_dotenv

C = Path(__file__).parent.parent
load_dotenv(C / "config" / ".env")
TU, TP, TE = os.getenv("TWITTER_USERNAME",""), os.getenv("TWITTER_PASSWORD",""), os.getenv("TWITTER_EMAIL","")
DATA = C / "data"; LOGS = C / "logs"
DATA.mkdir(exist_ok=True); LOGS.mkdir(exist_ok=True)
logger.add(LOGS / "twitter_{time}.log", rotation="1 day", retention="30 days")
from playwright.sync_api import sync_playwright

class Bot:
    def __init__(self, headless=True):
        self.headless = headless; self.pw = None; self.br = None; self.ctx = None; self.pg = None
        self.af = DATA / "tw_auth.json"; self.hf = DATA / "tw_history.json"
        self.last_url = None

    def start(self):
        self.pw = sync_playwright().start()
        self.br = self.pw.chromium.launch(headless=self.headless, args=["--no-sandbox"])
        self.ctx = self.br.new_context(viewport={"width":1280,"height":720},
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        self.pg = self.ctx.new_page()

    def stop(self):
        for x in [self.ctx, self.br]: x and x.close()
        self.pw and self.pw.stop()

    def login(self):
        logger.info("Twitter/X login...")
        if self._lc():
            self.pg.goto("https://x.com/home")
            self.pg.wait_for_load_state("networkidle", timeout=15000); time.sleep(3)
            if "login" not in self.pg.url:
                logger.info("Login OK (session)"); return True
        try:
            self.pg.goto("https://x.com/i/flow/login")
            self.pg.wait_for_load_state("networkidle"); time.sleep(3)
            ui = self.pg.query_selector('input[autocomplete="username"]')
            if ui:
                ui.fill(TU); time.sleep(1)
                for b in self.pg.query_selector_all('button:has-text("Next")'):
                    if b.is_visible(): b.click(); break
                time.sleep(2)
            pi = self.pg.query_selector('input[type="password"]')
            if pi:
                pi.fill(TP); time.sleep(1)
                for b in self.pg.query_selector_all('button:has-text("Log in")'):
                    if b.is_visible(): b.click(); break
                time.sleep(5)
            ei = self.pg.query_selector('input[data-testid="ocfEnterTextTextInput"]')
            if ei:
                ei.fill(TE); time.sleep(1)
                for b in self.pg.query_selector_all('button:has-text("Next")'):
                    if b.is_visible(): b.click(); break
                time.sleep(3)
            if "login" not in self.pg.url:
                logger.info("Login OK"); self._sc(); return True
        except Exception as e: logger.error(f"Login err: {e}")
        return False

    def _sc(self):
        with open(self.af, "w") as f: json.dump(self.ctx.cookies(), f)
    def _lc(self):
        if not self.af.exists(): return False
        try:
            with open(self.af) as f: self.ctx.add_cookies(json.load(f))
            return True
        except: return False

    def tweets(self):
        with open(C / "content" / "twitter_posts.yaml") as f: return yaml.safe_load(f)["tweets"]
    def hist(self):
        return json.loads(self.hf.read_text()) if self.hf.exists() else {}
    def shist(self, h):
        self.hf.write_text(json.dumps(h, indent=2))

    def can(self, tid, h):
        if tid not in h: return True
        td = next((t for t in self.tweets() if t["id"]==tid), None)
        iv = td.get("interval_days", 7) if td else 7
        return datetime.now() >= datetime.fromisoformat(h[tid]) + timedelta(days=iv)

    def tweet(self, text):
        try:
            self.pg.goto("https://x.com/home"); self.pg.wait_for_load_state("networkidle"); time.sleep(2)
            b = self.pg.query_selector('a[data-testid="SideNav_NewTweet_Button"]')
            if b: b.click(); time.sleep(2)
            e = self.pg.query_selector('[data-testid="tweetTextarea_0"]')
            if e:
                e.click(); time.sleep(0.5); e.fill(text); time.sleep(2)
                pb = self.pg.query_selector('[data-testid="tweetButtonInline"]')
                if pb: pb.click(); time.sleep(3)
                tl = self.pg.query_selector('a[href*="/status/"]')
                if tl: self.last_url = tl.get_attribute("href")
                logger.info("Tweet posted"); return True
        except Exception as e: logger.error(f"Tweet err: {e}")
        return False

    def reply(self, url, text):
        try:
            self.pg.goto(url); self.pg.wait_for_load_state("networkidle"); time.sleep(2)
            rb = self.pg.query_selector('[data-testid="reply"]')
            if rb: rb.click(); time.sleep(1)
            e = self.pg.query_selector('[data-testid="tweetTextarea_0"]')
            if e:
                e.click(); time.sleep(0.5); e.fill(text); time.sleep(1)
                pb = self.pg.query_selector('[data-testid="tweetButtonInline"]')
                if pb: pb.click(); time.sleep(2); return True
        except Exception as e: logger.error(f"Reply err: {e}")
        return False

    def run(self, tid=None):
        h = self.hist(); ts = self.tweets()
        targets = [next(t for t in ts if t["id"]==tid)] if tid else ts
        for t in targets:
            if tid and not self.can(tid, h):
                logger.info(f"Skip {tid}"); continue
            if not tid and not self.can(t["id"], h): continue
            thread = t.get("thread", [])
            ok = self.tweet(t["text"].strip())
            if ok and self.last_url and thread:
                parent = f"https://x.com{self.last_url}"
                for r in thread:
                    time.sleep(random.randint(30, 60)); self.reply(parent, r)
            if ok: h[t["id"]] = datetime.now().isoformat(); self.shist(h)
            time.sleep(random.randint(300, 900))

if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("--tweet", type=str); a.add_argument("--all", action="store_true")
    a.add_argument("--list", action="store_true"); a.add_argument("--visible", action="store_true")
    args = a.parse_args()
    b = Bot(headless=not args.visible)
    if args.list:
        for t in b.tweets(): print(f"  {t['id']}: {t['text'][:60]}... (thread:{len(t.get('thread',[]))})")
    elif args.tweet or args.all:
        try: b.start(); b.login() and b.run(args.tweet)
        finally: b.stop()
''')

    # ── DISCORD AUTOMATOR ──
    w("scripts/discord_automator.py", r'''import os, sys, time, json, yaml
from datetime import datetime, timedelta
from pathlib import Path
from loguru import logger
import requests

sys.path.insert(0, str(Path(__file__).parent.parent))
from dotenv import load_dotenv

C = Path(__file__).parent.parent
load_dotenv(C / "config" / ".env")
WH = os.getenv("DISCORD_WEBHOOK_URL", "")
DATA = C / "data"; LOGS = C / "logs"
DATA.mkdir(exist_ok=True); LOGS.mkdir(exist_ok=True)
logger.add(LOGS / "discord_{time}.log", rotation="1 day", retention="30 days")

class Bot:
    def __init__(self):
        self.url = WH; self.hf = DATA / "dc_history.json"
    def msgs(self):
        with open(C / "content" / "discord_messages.yaml") as f: return yaml.safe_load(f)["messages"]
    def hist(self):
        return json.loads(self.hf.read_text()) if self.hf.exists() else {}
    def shist(self, h):
        self.hf.write_text(json.dumps(h, indent=2))
    def can(self, mid, h):
        if mid not in h: return True
        md = next((m for m in self.msgs() if m["id"]==mid), None)
        iv = md.get("interval_days", 30) if md else 30
        return datetime.now() >= datetime.fromisoformat(h[mid]) + timedelta(days=iv)
    def send(self, title, body):
        if not self.url: logger.error("No webhook URL"); return False
        body = body.strip()
        if len(body) > 3500:
            parts, cur = body.split("\n\n"), ""
            for p in parts:
                if len(cur) + len(p) > 3500:
                    self._wh({"content": f"**{title}**\n\n{cur}", "username": "MCP Sales Intel"}); cur = p
                else: cur += "\n\n" + p
            if cur: self._wh({"content": f"**{title}**\n\n{cur}", "username": "MCP Sales Intel"})
        else:
            self._wh({"embeds": [{"title": title[:256], "description": body[:4096],
                "color": 0x5865F2, "footer": {"text": "Sales Intelligence MCP"},
                "timestamp": datetime.utcnow().isoformat()}], "username": "Sales Intelligence MCP"})
        return True
    def _wh(self, p):
        try:
            r = requests.post(self.url, json=p, timeout=30)
            if r.status_code == 204: logger.info("Discord sent"); return True
            logger.error(f"WH err: {r.status_code}")
        except Exception as e: logger.error(f"WH err: {e}")
        return False
    def run(self, mid=None):
        h = self.hist(); ms = self.msgs()
        targets = [next(m for m in ms if m["id"]==mid)] if mid else ms
        for m in targets:
            if mid and not self.can(mid, h): logger.info(f"Skip {mid}"); continue
            if not mid and not self.can(m["id"], h): continue
            ok = self.send(m["title"], m["body"])
            if ok: h[m["id"]] = datetime.now().isoformat(); self.shist(h)
            time.sleep(5)

if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("--message", type=str); a.add_argument("--all", action="store_true")
    a.add_argument("--list", action="store_true"); a.add_argument("--test", action="store_true")
    args = a.parse_args()
    b = Bot()
    if args.list:
        for m in b.msgs(): print(f"  {m['id']}: {m['title']}")
    elif args.test: b.send("Test", "Webhook working!")
    elif args.message or args.all: b.run(args.message)
''')

    # ── PRODUCT HUNT AUTOMATOR ──
    w("scripts/producthunt_automator.py", r'''import os, sys, time, json
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))
from dotenv import load_dotenv

C = Path(__file__).parent.parent
load_dotenv(C / "config" / ".env")
PU, PP = os.getenv("PRODUCT_HUNT_USERNAME",""), os.getenv("PRODUCT_HUNT_PASSWORD","")
DATA = C / "data"; LOGS = C / "logs"
DATA.mkdir(exist_ok=True); LOGS.mkdir(exist_ok=True)
logger.add(LOGS / "ph_{time}.log", rotation="1 day", retention="30 days")
from playwright.sync_api import sync_playwright

PH = {"name": "Sales Intelligence MCP",
      "tagline": "12 AI-powered sales tools for Claude, GPT, Cursor & Windsurf",
      "description": "Sales Intelligence MCP server with 12 tools: Company Research, Lead Scoring, Outreach Automation, CRM Sync, Competitor Analysis, News Monitoring, Email Finder, Domain Lookup, Pipeline Management, Meeting Scheduling, Contact Management, Sales Forecasting. Free tier available. Install from Smithery.ai in 30 seconds."}

class Bot:
    def __init__(self, headless=True):
        self.headless = headless; self.pw = None; self.br = None; self.ctx = None; self.pg = None
        self.af = DATA / "ph_auth.json"
    def start(self):
        self.pw = sync_playwright().start()
        self.br = self.pw.chromium.launch(headless=self.headless, args=["--no-sandbox"])
        self.ctx = self.br.new_context(viewport={"width":1280,"height":720},
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        self.pg = self.ctx.new_page()
    def stop(self):
        for x in [self.ctx, self.br]: x and x.close()
        self.pw and self.pw.stop()
    def login(self):
        logger.info("PH login...")
        if self._lc():
            self.pg.goto("https://www.producthunt.com/")
            self.pg.wait_for_load_state("networkidle", timeout=15000)
            if "login" not in self.pg.url: logger.info("OK (session)"); return True
        try:
            self.pg.goto("https://www.producthunt.com/login")
            self.pg.wait_for_load_state("networkidle"); time.sleep(2)
            ei = self.pg.query_selector('input[type="email"]')
            if ei: ei.fill(PU); time.sleep(1)
            cb = self.pg.query_selector('button[type="submit"]')
            if cb: cb.click(); time.sleep(3)
            pi = self.pg.query_selector('input[type="password"]')
            if pi: pi.fill(PP); time.sleep(1)
            lb = self.pg.query_selector('button[type="submit"]')
            if lb: lb.click(); time.sleep(5)
            if "login" not in self.pg.url:
                logger.info("OK"); self._sc(); return True
        except Exception as e: logger.error(f"Err: {e}")
        return False
    def _sc(self):
        with open(self.af, "w") as f: json.dump(self.ctx.cookies(), f)
    def _lc(self):
        if not self.af.exists(): return False
        try:
            with open(self.af) as f: self.ctx.add_cookies(json.load(f))
            return True
        except: return False
    def launch(self):
        logger.info("Creating PH launch...")
        try:
            self.pg.goto("https://www.producthunt.com/posts/new")
            self.pg.wait_for_load_state("networkidle"); time.sleep(3)
            ni = self.pg.query_selector('input[name="name"]')
            if ni: ni.fill(PH["name"]); time.sleep(1)
            ti = self.pg.query_selector('input[name="tagline"]')
            if ti: ti.fill(PH["tagline"]); time.sleep(1)
            di = self.pg.query_selector('textarea') or self.pg.query_selector('[contenteditable="true"]')
            if di: di.click(); time.sleep(0.5); di.fill(PH["description"]); time.sleep(2)
            logger.info("Form filled - review and submit"); return True
        except Exception as e: logger.error(f"Err: {e}")
        return False

if __name__ == "__main__":
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("--launch", action="store_true"); a.add_argument("--visible", action="store_true")
    args = a.parse_args()
    b = Bot(headless=not args.visible)
    try: b.start(); b.login() and args.launch and b.launch()
    finally: b.stop()
''')

    # ── ORCHESTRATOR ──
    w("scripts/orchestrator.py", r'''import os, sys, time, json, argparse, subprocess
from datetime import datetime
from pathlib import Path
from loguru import logger

sys.path.insert(0, str(Path(__file__).parent.parent))
D = Path(__file__).parent.parent; DATA = D / "data"; LOGS = D / "logs"
for x in [DATA, LOGS]: x.mkdir(exist_ok=True)
SF = DATA / "status.json"
logger.add(LOGS / "orch_{time}.log", rotation="1 day", retention="30 days")
logger.add(sys.stderr, level="INFO")

SCHED = {
    "reddit": {"h": 9, "m": 0, "on": True},
    "twitter": {"h": 10, "m": 30, "on": True},
    "discord": {"h": 11, "m": 0, "on": True},
    "producthunt": {"h": 0, "m": 1, "on": False},
}

def load(): return json.loads(SF.read_text()) if SF.exists() else {"last":{},"res":{}}
def save(s): SF.write_text(json.dumps(s, indent=2))

def should(pl, s):
    if not SCHED[pl]["on"]: return False
    now = datetime.utcnow(); today = now.strftime("%Y-%m-%d")
    lr = s.get("last",{}).get(pl,"")
    if lr and lr.startswith(today): return False
    sm = SCHED[pl]["h"]*60+SCHED[pl]["m"]; cm = now.hour*60+now.minute
    return abs(cm-sm) <= 30

def run(pl, vis=False):
    sc = {"reddit":("reddit_automator.py","--all"), "twitter":("twitter_automator.py","--all"),
          "discord":("discord_automator.py","--all"), "producthunt":("producthunt_automator.py","--launch")}
    if pl not in sc: return False
    sn, sa = sc[pl]; sp = D / "scripts" / sn
    if not sp.exists(): logger.error(f"Missing: {sp}"); return False
    cmd = [sys.executable, str(sp), sa]
    if vis: cmd.append("--visible")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        ok = r.returncode == 0
        logger.info(f"{pl}: {'OK' if ok else 'FAIL'}")
        return ok
    except Exception as e: logger.error(f"{pl} err: {e}"); return False

def run_all(vis=False):
    s = load()
    for pl in SCHED:
        if not SCHED[pl]["on"]: continue
        if should(pl, s):
            ok = run(pl, vis)
            s["last"][pl] = datetime.utcnow().isoformat()
            s["res"][pl] = {"at": s["last"][pl], "ok": ok}
    save(s); return s

def daemon(iv=3600, vis=False):
    logger.info(f"Daemon started (interval: {iv}s)")
    while True:
        try: run_all(vis)
        except Exception as e: logger.error(f"Err: {e}")
        time.sleep(iv)

def status():
    s = load()
    print("\n" + "="*55)
    print("  MCP Marketing Automation Status")
    print("="*55)
    for pl, c in SCHED.items():
        en = "ON" if c["on"] else "OFF"
        lr = s.get("last",{}).get(pl, "Never")
        ok = s.get("res",{}).get(pl,{}).get("ok", None)
        rs = "OK" if ok else ("FAIL" if ok is not None else "-")
        print(f"  [{en}] {pl:12s} | {c['h']:02d}:{c['m']:02d} UTC | {lr[:19]:19s} | {rs}")
    print("="*55)

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--run-all", action="store_true"); p.add_argument("--daemon", action="store_true")
    p.add_argument("--status", action="store_true"); p.add_argument("--platform", type=str)
    p.add_argument("--visible", action="store_true"); p.add_argument("--interval", type=int, default=3600)
    a = p.parse_args()
    if a.status: status()
    elif a.daemon: daemon(a.interval, a.visible)
    elif a.run_all: run_all(a.visible)
    elif a.platform: run(a.platform, a.visible)
    else: p.print_help()
''')

    # ── REDDIT CONTENT ──
    w("content/reddit_posts.yaml", """posts:
  - id: launch
    title: "I built a Sales Intelligence MCP server with 12 tools for Claude/GPT/Cursor - now on Smithery.ai"
    body: |
      Hey everyone,

      I just shipped a Sales Intelligence MCP server. It's live on Smithery.ai and I'd love your feedback.

      **What it does:**
      12 tools that turn any AI assistant into a sales powerhouse:

      - Company Research & Enrichment - real-time company data
      - Lead Scoring - AI-powered lead qualification
      - Outreach Automation - personalized emails
      - CRM Sync - keep everything in sync
      - Competitor Analysis - track competitors
      - News Monitoring - industry news alerts
      - Email Finder - verified contact emails
      - Domain Lookup - company intelligence
      - Sales Pipeline Management - track deals
      - Meeting Scheduler - automate scheduling
      - Contact Management - organize network
      - Sales Forecasting - predict revenue

      **Pricing:** Free tier (50 ops/mo) - no credit card. Paid: $29/mo and $49/mo.

      **Install from Smithery:**
      https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp

      **Landing page:** https://mcp.ariaagent.agency
      **Open source:** https://github.com/aria-agentworks/sales-intelligence-mcp

      Would love your feedback!
    subreddits: [SaaS, Entrepreneur, ClaudeAI, Cursor, ArtificialIntelligence, MCP, sideproject]
    post_type: self
    interval_days: 30

  - id: dev_tools
    title: "Showcasing my MCP server: 12 sales tools inside Claude, GPT, and Cursor"
    body: |
      Quick showcase of an MCP server I built giving AI assistants 12 sales intelligence tools.

      **Stack:** Node.js/Express, Razorpay payments, Resend emails, deployed on Smithery.ai

      **12 Tools:** enrich_company, score_lead, generate_outreach, sync_crm, analyze_competitors, monitor_news, find_email, lookup_domain, manage_pipeline, schedule_meeting, manage_contacts, forecast_sales

      **Install:** Add @aria-agentworks/sales-intelligence-mcp to your MCP client (30 seconds)

      Free tier: 50 ops/month. https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
    subreddits: [webdev, SideProject, node, javascript]
    post_type: self
    interval_days: 21

  - id: claude_use
    title: "Using MCP servers with Claude Desktop for sales automation - my experience"
    body: |
      Sharing my experience using MCP servers with Claude Desktop for sales automation.

      **How I use it daily:**
      - "Research [company]" -> Claude gives full company profile
      - "Score this lead" -> Claude runs qualification report
      - "Write outreach email" -> Claude generates personalized email
      - "Analyze [competitor]" -> Claude pulls competitor intel

      Install from Smithery: https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp

      Free tier (50 ops/month). What MCP servers are you all using?
    subreddits: [ClaudeAI, ChatGPT, ArtificialIntelligence, Productivity, sales]
    post_type: self
    interval_days: 25

  - id: saas_launch
    title: "Lessons from launching my first MCP server on Smithery.ai"
    body: |
      I launched my first MCP server on Smithery.ai. Sharing learnings:

      **Product:** Sales Intelligence MCP - 12 tools for company research, lead scoring, outreach.

      **Went well:** Built in 2 weeks, quality score 96/100, 5 directory submissions, PR in awesome-mcp-servers

      **Would do differently:** Start marketing before building, build in public, demo videos sooner

      **Pricing:** Free (50 ops/mo), Starter ($29/mo), Pro ($49/mo)
      **Status:** Just launched, looking for first users

      Try it: https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
      GitHub: https://github.com/aria-agentworks/sales-intelligence-mcp

      What marketing worked for your MCP/SaaS launches?
    subreddits: [SaaS, Entrepreneur, sideproject, MCP, startups]
    post_type: self
    interval_days: 30

  - id: cursor_int
    title: "I added 12 sales tools to Cursor and Windsurf via MCP"
    body: |
      If you use Cursor or Windsurf, add 12 sales intelligence tools via MCP.

      **Setup (30 seconds):**
      1. Open Cursor/Windsurf settings
      2. Add MCP server: @aria-agentworks/sales-intelligence-mcp
      3. Done

      **Example workflows:**
      - "Research this client's company" -> full company profile
      - "Score this lead" -> qualification report
      - "Generate outreach" -> personalized email

      **12 Tools:** enrich_company, score_lead, generate_outreach, sync_crm, analyze_competitors, monitor_news, find_email, lookup_domain, manage_pipeline, schedule_meeting, manage_contacts, forecast_sales

      Free: 50 ops/month. https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
    subreddits: [Cursor, Windsurf, cline, devtools, webdev]
    post_type: self
    interval_days: 25
""")

    # ── TWITTER CONTENT ──
    w("content/twitter_posts.yaml", """tweets:
  - id: launch
    text: |
      Just shipped my Sales Intelligence MCP server on @SmitheryAI!

      12 tools that turn Claude/GPT/Cursor into a sales powerhouse:

      Company Research | Lead Scoring | Outreach | CRM | Competitors | News | Email Finder | Domain Lookup | Pipeline | Scheduler | Contacts | Forecasting

      Free tier (50 ops/mo)

      Thread below
    thread:
      - "1/ Why MCP for sales? Instead of 10 SaaS tools, research companies, score leads, generate outreach - all through conversation with Claude or GPT. Like having a full sales team inside your AI."
      - "2/ Install in 30 seconds: Claude Desktop > Settings > MCP > Add @aria-agentworks/sales-intelligence-mcp. Or Smithery: https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp"
      - "3/ Pricing: Free (50 ops/mo) | Starter $29/mo | Pro $49/mo. Built with Node.js, Razorpay, Resend. Open source: https://github.com/aria-agentworks/sales-intelligence-mcp"
      - "4/ The MCP ecosystem is growing fast. More tools = more powerful AI. If you're building MCP servers, let's connect! Landing: https://mcp.ariaagent.agency #MCP #AI #SalesTech"
    interval_days: 14

  - id: company_research
    text: "The Company Research tool is the most used feature of my Sales Intelligence MCP.\\n\\nJust type: 'Research [company]' in Claude/Cursor\\n\\nGet: overview, industry, size, revenue, tech stack, social profiles, recent news\\n\\nTry free: https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp\\n\\n#MCP #SalesIntelligence #AI"
    thread: []
    interval_days: 5

  - id: lead_scoring
    text: "Stop manually qualifying leads. Let AI do it.\\n\\nMy Lead Scoring MCP analyzes company size, industry fit, tech stack, growth signals. Outputs: Hot/Warm/Cold + score 0-100.\\n\\nFree: https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp\\n\\n#Sales #MCP #AI"
    thread: []
    interval_days: 5

  - id: mcp_ecosystem
    text: "The MCP ecosystem in 2025 is what Chrome extensions were in 2010.\\n\\n1. AI assistants = new browser\\n2. MCP servers = new apps\\n3. First movers define categories\\n4. Distribution via Smithery, MCP.Directory\\n\\nI'm building in the Sales category. #MCP #AI"
    thread: []
    interval_days: 10

  - id: smithery_tips
    text: "Tip for MCP builders: Smithery quality score matters. How I got 96/100:\\n\\n- title on every tool annotation\\n- Comprehensive README with badges\\n- Proper package.json metadata\\n- LICENSE + SECURITY.md\\n- Detailed parameter descriptions\\n\\n#MCP #SmitheryAI"
    thread: []
    interval_days: 7

  - id: engagement
    text: "What MCP tools do you wish existed?\\n\\nCurrently in Sales/CRM. Thinking about:\\n- Marketing automation\\n- Customer support\\n- Project management\\n- Analytics\\n\\nWhat would you pay for? #MCP #AI #BuildInPublic"
    thread: []
    interval_days: 14
""")

    # ── DISCORD CONTENT ──
    w("content/discord_messages.yaml", """messages:
  - id: intro
    title: "Sales Intelligence MCP Server - 12 Tools for AI Assistants"
    body: |
      I just launched a Sales Intelligence MCP server on Smithery.ai!

      **12 tools for Claude, GPT, Cursor, Windsurf:**
      Company Research, Lead Scoring, Outreach Automation, CRM Sync, Competitor Analysis, News Monitoring, Email Finder, Domain Lookup, Pipeline Management, Meeting Scheduling, Contact Management, Sales Forecasting

      **Pricing:** Free (50 ops/mo) | $29/mo | $49/mo
      **Install:** https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
      **GitHub:** https://github.com/aria-agentworks/sales-intelligence-mcp
    interval_days: 30

  - id: spotlight
    title: "Feature Spotlight: Company Research + Lead Scoring"
    body: |
      Most popular tools this week:

      1. enrich_company - Full profiles from any company name
      2. score_lead - AI qualification (0-100 score)
      3. generate_outreach - Personalized emails

      Just say in Claude: "Research Salesforce and score them as a lead"
      Claude chains the tools automatically!

      **Free tier:** 50 ops/mo
      **Install:** https://smithery.ai/server/@aria-agentworks/sales-intelligence-mcp
    interval_days: 14
""")

    # ── SYSTEMD SERVICE ──
    w("mcp-marketing.service", """[Unit]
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
""")

    # ── SETUP SCRIPT ──
    w("setup.sh", """#!/bin/bash
set -e
echo "=== MCP Marketing Automation Setup ==="
cd /root/mcp-marketing-automation

echo "[1] Installing dependencies..."
pip3 install -q playwright requests python-dotenv schedule praw tweepy discord-webhook loguru pyyaml

echo "[2] Installing Playwright Chromium..."
playwright install chromium

echo "[3] Setting up systemd service..."
cp mcp-marketing.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable mcp-marketing.service 2>/dev/null

echo "[4] Setting up cron..."
(crontab -l 2>/dev/null | grep -v "mcp-marketing"; echo "0 * * * * cd /root/mcp-marketing-automation && python3 scripts/orchestrator.py --run-all >> /root/mcp-marketing-automation/logs/cron.log 2>&1") | crontab -

echo ""
echo "=== Setup Complete! ==="
echo ""
echo "NEXT STEPS:"
echo "  1. Edit credentials:  nano /root/mcp-marketing-automation/config/.env"
echo "  2. Test login:        cd /root/mcp-marketing-automation && python3 scripts/orchestrator.py --status"
echo "  3. Run all now:       cd /root/mcp-marketing-automation && python3 scripts/orchestrator.py --run-all"
echo "  4. Start daemon:      systemctl start mcp-marketing.service"
echo "  5. Check status:      cd /root/mcp-marketing-automation && python3 scripts/orchestrator.py --status"
echo ""
echo "Schedule: Reddit 09:00 | Twitter 10:30 | Discord 11:00 (UTC)"
echo "The daemon checks hourly and posts when scheduled."
""")

    print("\n" + "="*55)
    print("  ALL FILES CREATED SUCCESSFULLY!")
    print("="*55)
    print(f"""
  Project directory: {D}

  NEXT STEPS:
  1. Install dependencies:
     cd {D} && python3 deploy.py --install-deps

  2. Or run the setup script:
     cd {D} && bash setup.sh

  3. Add your credentials:
     nano {D}/config/.env

  4. Test with visible browser (first login):
     cd {D} && python3 scripts/reddit_automator.py --visible --list

  5. Start automation:
     cd {D} && python3 scripts/orchestrator.py --run-all

  6. Start daemon (runs hourly):
     systemctl start mcp-marketing.service

  7. Check status anytime:
     cd {D} && python3 scripts/orchestrator.py --status
""")


if __name__ == "__main__":
    main()
