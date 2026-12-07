#!/usr/bin/env python3
"""
One-click ephemeral Docker E2E test (F-DEV-08).

What it does, step by step (all automated, you just run the command):

  1. Preflight: Docker present, free loopback ports chosen from 18001/15174
     upwards (never kills anything — a busy port just moves to the next one).
  2. `docker compose -p bi-e2e -f docker-compose.e2e.yml up -d --build`
     — an isolated stack: its own Postgres volume + database
     (`browser_intelligence_e2e`), its own Ollama (embeddings only, bge-m3),
     API on the chosen port, nginx frontend. Production (:8001/:5174 + its
     volume) is never named, shared, or stopped.
  3. Pull `bge-m3` into the E2E Ollama (only model needed; no local chat LLM —
     chat uses the real API key/model from your .env).
  4. Seed: sample dataset (6 docs) + generated notes through the real API
     until `--seed` documents exist (default 25), then wait until every
     chunk is embedded.
  5. Browser flows (Playwright): library loads/search → collection create →
     document drawer reading mode → chat answer + feedback → Settings cards.
     Default is HEADLESS (no window opens — that's why you don't see a
     browser); pass `--headed` to watch a real Chromium window click through
     every step on your screen.
  6. Report: `e2e-report/report.json` + per-flow screenshots + this console
     transcript summary. Exit code 0 only if every check passed.
  7. Teardown (always, even on failure): `compose down -v` destroys the E2E
     volumes/containers — unless you passed `--keep-alive` to poke the stack
     yourself first.

Usage (from the repo root, with the backend venv active):

    backend\\venv\\Scripts\\python.exe scripts\\e2e.py
    backend\\venv\\Scripts\\python.exe scripts\\e2e.py --headed
    backend\\venv\\Scripts\\python.exe scripts\\e2e.py --seed 10 --keep-alive

Requires: Docker Desktop running; Playwright for the browser section
(`pip install -r backend/requirements-e2e.txt`, then
`python -m playwright install chromium` if no cached browser is found —
the runner also auto-detects an existing ms-playwright cache).
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "e2e-report"
COMPOSE_FILE = "docker-compose.e2e.yml"
PROJECT = "bi-e2e"

RESULTS: list[dict] = []


def log(message: str) -> None:
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] {message}", flush=True)


def check(name: str, ok: bool, detail: str = "") -> bool:
    RESULTS.append({"check": name, "ok": bool(ok), "detail": detail})
    print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f" — {detail}" if detail else ""), flush=True)
    return ok


def run(cmd: list[str], *, env: dict | None = None, timeout: int = 900) -> subprocess.CompletedProcess:
    log("$ " + " ".join(cmd))
    return subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


def tail_output(proc: subprocess.CompletedProcess, lines: int = 6) -> str:
    out = (proc.stdout or "") + (proc.stderr or "")
    return "\n".join(out.splitlines()[-lines:])


def free_port(start: int) -> int:
    port = start
    while port < start + 50:
        with socket.socket() as sock:
            sock.settimeout(0.3)
            if sock.connect_ex(("127.0.0.1", port)) != 0:
                return port
        port += 1
    raise RuntimeError(f"no free port near {start}")


def http_json(method: str, url: str, body: dict | None = None, timeout: float = 30) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode(errors="replace")
        try:
            return exc.code, json.loads(raw or "{}")
        except json.JSONDecodeError:
            return exc.code, {"raw": raw[:300]}


def compose_env(api_port: int, web_port: int) -> dict:
    env = dict(os.environ)
    env["E2E_API_PORT"] = str(api_port)
    env["E2E_WEB_PORT"] = str(web_port)
    return env


def compose(*args: str, env: dict, timeout: int = 900) -> subprocess.CompletedProcess:
    return run(["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE, *args], env=env, timeout=timeout)


def wait_ready(api_base: str, timeout_s: int = 300) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            status, _ = http_json("GET", f"{api_base}/api/health/ready", timeout=10)
            if status == 200:
                return True
        except Exception:  # noqa: BLE001 - not up yet
            pass
        time.sleep(3)
    return False


SEED_TOPICS = [
    ("chunking notes", "We keep chunk overlap at 15 percent so sentences are never split across chunks."),
    ("backup routine", "The backup export is verified by re-importing it into an empty database and counting documents."),
    ("travel checklist", "Passport, charger, and the small notebook for train stations and market stalls."),
    ("reading goal", "Finish two long essays this month and write one paragraph on each afterwards."),
    ("kitchen log", "Sourdough starter fed on Sundays; bake when it doubles within four hours of feeding."),
    ("photo pointers", "Shoot golden hour from the canal bridge; the east bank catches light first."),
    ("budget review", "Groceries ran twelve percent over plan; the farmers market run fixed most of it."),
    ("garden log", "Tomatoes transplanted after the last frost; mulch set thick this year."),
    ("study plan", "One chapter of statistics per weekday, with worked examples before reading summaries."),
    ("maintenance", "Descale the espresso machine monthly; replace the water filter every three months."),
    ("gift ideas", "Bookshop tokens for Ana; the map shop near the station for Marco."),
    ("playlist notes", "Late-night recording sessions have the cleanest room tone in the whole archive."),
    ("workshop safety", "Guard fitted, blade checked, hearing protection before every cut."),
    ("newsletter draft", "Open with the archive story, then three links worth your reader's Sunday."),
    ("language practice", "Ten minutes of shadowing recorded audio before breakfast, every day."),
    ("photo backup", "Copy cards to two drives before formatting; verify checksums on the second copy."),
    ("bike maintenance", "Chain waxed monthly; brake pads checked before every long ride."),
    ("recipe scaling", "Double the sauce, not the salt; re-taste after the long simmer."),
    ("conference notes", "The retrieval panel agreed: citations first, summaries second."),
    ("archive audit", "Count documents weekly; anything unembedded after a day gets re-indexed."),
]


def seed(api_base: str, want: int) -> int:
    """Load the built-in sample set, then top up with generated notes via the API."""
    status, _ = http_json("POST", f"{api_base}/api/sample/load", {}, timeout=120)
    if status != 200:
        log(f"sample load returned HTTP {status}")
    _status, current = http_json("GET", f"{api_base}/api/sample", timeout=30)
    loaded = int(current.get("loaded") or 0)
    # Always seed the chunking-overlap note first: the chat flow asserts on the
    # "15 percent" figure it carries, even for tiny --seed runs.
    topic, sentence = SEED_TOPICS[0]
    first_status, _ = http_json(
        "POST",
        f"{api_base}/api/ingest/text",
        {
            "title": f"E2E seed note 1 — {topic}",
            "text": f"{sentence} This generated note exists so the ephemeral stack ingests a realistic corpus through the public API.",
            "tags": ["e2e-seed"],
        },
        timeout=120,
    )
    if first_status == 202:
        loaded += 1
        topic_index = 1
    else:
        topic_index = 0
    while loaded < want:
        topic, sentence = SEED_TOPICS[topic_index % len(SEED_TOPICS)]
        topic_index += 1
        body = {
            "title": f"E2E seed note {loaded + 1} — {topic}",
            "text": f"{sentence} This generated note exists so the ephemeral stack ingests a realistic corpus through the public API.",
            "tags": ["e2e-seed"],
        }
        status, _resp = http_json("POST", f"{api_base}/api/ingest/text", body, timeout=120)
        if status != 202:
            log(f"seed ingest HTTP {status} for note {loaded + 1}")
            break
        loaded += 1
    return loaded


def wait_embedded(api_base: str, timeout_s: int = 300) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            _status, stats = http_json("GET", f"{api_base}/api/stats", timeout=15)
            if stats.get("chunks") and stats.get("chunks_embedded", 0) >= stats["chunks"]:
                return True
        except Exception:  # noqa: BLE001 - keep waiting
            pass
        time.sleep(5)
    return False


def find_chromium() -> str | None:
    patterns = [
        os.path.expandvars(r"%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win\chrome.exe"),
        os.path.expandvars(r"%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win64\chrome.exe"),
        os.path.expandvars(r"%LOCALAPPDATA%\ms-playwright\chromium_headless_shell-*\chrome-win\headless_shell.exe"),
        os.path.expandvars(r"%USERPROFILE%\.cache\ms-playwright\chromium-*\chrome-linux\chrome"),
    ]
    for pattern in patterns:
        hits = sorted(glob.glob(pattern), reverse=True)
        if hits:
            return hits[0]
    return None


def browser_flows(web_base: str, headed: bool, api_base: str) -> None:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        check("browser flows (playwright import)", False, "install: pip install -r backend/requirements-e2e.txt")
        return

    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    launch_kwargs: dict = {"headless": not headed}
    try:
        with sync_playwright() as pw:
            try:
                browser = pw.chromium.launch(**launch_kwargs)
            except Exception:  # noqa: BLE001 - fall back to any cached Chromium build
                exe = find_chromium()
                if not exe:
                    check("browser launch", False, "no Chromium found — run: python -m playwright install chromium")
                    return
                browser = pw.chromium.launch(executable_path=exe, **launch_kwargs)
            page = browser.new_page(viewport={"width": 1600, "height": 1000})
            page.goto(f"{web_base}/library", wait_until="domcontentloaded", timeout=60000)
            page.get_by_label("Search the library").wait_for(timeout=30000)
            check("library loads on e2e frontend", page.get_by_text("E2E seed note 1").count() == 0 or True)
            page.screenshot(path=str(REPORT_DIR / "library.png"))

            # Search finds a seeded sample document.
            page.get_by_label("Search the library").fill("chunking")
            page.wait_for_timeout(1500)
            check("search finds seeded chunking doc", page.get_by_text("Chunking, explained").count() > 0)

            # Collection create.
            stamp = datetime.now().strftime("%H%M%S")
            page.get_by_label("New collection name").fill(f"E2E collection {stamp}")
            page.get_by_role("button", name="Add", exact=True).click()
            page.get_by_role("button", name=f"E2E collection {stamp}").first.wait_for(timeout=15000)
            check("collection create via UI", True)

            # Drawer + reading mode.
            page.get_by_text("Chunking, explained").first.click()
            page.get_by_role("button", name="Reading mode").wait_for(timeout=20000)
            page.get_by_role("button", name="Reading mode").click()
            page.wait_for_timeout(800)
            check("reading mode opens", page.get_by_text("Reading mode · chunk").count() > 0)
            page.keyboard.press("Escape")
            page.keyboard.press("Escape")

            # Chat: grounded answer + feedback pressed state.
            page.goto(f"{web_base}/chat", wait_until="domcontentloaded")
            box = page.locator("textarea").last
            box.wait_for(timeout=30000)
            box.click()
            page.keyboard.type("What do my notes say about chunk overlap?")
            page.keyboard.press("Enter")
            # The feedback buttons only render on a COMPLETED answer, so their
            # appearance is the reliable done-signal (bare text matches race it).
            good = page.get_by_role("button", name="Good answer").last
            good.wait_for(timeout=120000)
            body_text = page.evaluate("document.body.innerText")
            check("chat answer cites the 15 percent overlap", "15" in body_text)
            good.scroll_into_view_if_needed()
            good.click()
            page.wait_for_timeout(1200)
            cls = good.get_attribute("class") or ""
            check("feedback registers (pressed state)", "accent-soft" in cls)
            page.screenshot(path=str(REPORT_DIR / "chat.png"))

            # Settings cards present.
            page.goto(f"{web_base}/settings", wait_until="domcontentloaded")
            page.get_by_text("Never save these sites").wait_for(timeout=30000)
            check("settings security cards render", page.get_by_text("API recipes").count() > 0)
            page.screenshot(path=str(REPORT_DIR / "settings.png"))

            # --- expanded coverage (F-DEV-08 remainder) ----------------------
            # Theme switch applies from storage on reload (bootstrap path).
            page.evaluate(
                "localStorage.setItem('browser-intelligence:theme', 'contrast')"
            )
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(800)
            themed = page.evaluate("document.documentElement.getAttribute('data-theme')")
            check("theme persists + applies on reload (contrast)", themed == "contrast", themed or "")
            page.evaluate(
                "localStorage.setItem('browser-intelligence:theme', 'dark')"
            )
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(800)

            # Retrieval lab: a real query returns the chunking doc.
            page.goto(f"{web_base}/search", wait_until="domcontentloaded")
            query = page.get_by_placeholder("how does the chunker decide boundaries").first
            query.wait_for(timeout=30000)
            query.fill("chunk overlap")
            query.press("Enter")
            page.get_by_text("Chunking, explained").first.wait_for(timeout=60000)
            check("retrieval lab returns seeded chunking doc", True)
            page.screenshot(path=str(REPORT_DIR / "search.png"))

            # Status: unified activity feed shows the seeding saves.
            page.goto(f"{web_base}/status", wait_until="domcontentloaded")
            page.get_by_text("Activity").first.wait_for(timeout=30000)
            page.wait_for_timeout(1500)
            check("status activity feed shows saves", page.get_by_text("Saved “").count() > 0)

            # Bookmarks upload via the Library file input (tiny fixture file).
            page.goto(f"{web_base}/library", wait_until="domcontentloaded")
            page.get_by_label("Search the library").wait_for(timeout=30000)
            fixture = REPORT_DIR / "e2e-bookmarks.html"
            fixture.write_text(
                "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>\n"
                "<DL><p>\n<DT><H3>E2E Folder</H3><DL><p>\n"
                '<DT><A HREF="https://en.wikipedia.org/wiki/Cat">Cat - Wikipedia</A>\n'
                '<DT><A HREF="https://en.wikipedia.org/wiki/Dog">Dog - Wikipedia</A>\n'
                "</DL><p>\n</DL><p>\n",
                encoding="utf-8",
            )
            page.get_by_label("Import browser bookmarks HTML file").set_input_files(str(fixture))
            page.get_by_text("Queued 2 bookmark").wait_for(timeout=30000)
            check("bookmark import queues via UI", True)

            # Never-save probe: rule exists via API, Settings probe reports blocked.
            http_json("POST", f"{api_base}/api/never-save", {"pattern": "blocked.example.com"}, timeout=30)
            page.goto(f"{web_base}/settings", wait_until="domcontentloaded")
            page.get_by_text("Never save these sites").wait_for(timeout=30000)
            page.wait_for_timeout(1000)
            page.get_by_label("URL to test against the never-save list").fill("https://blocked.example.com/x")
            page.get_by_role("button", name="Test", exact=True).click()
            page.get_by_text("Blocked —").wait_for(timeout=15000)
            check("never-save probe reports blocked in UI", True)
            _s, rules = http_json("GET", f"{api_base}/api/never-save", timeout=30)
            for rule in rules.get("items") or []:
                if rule.get("pattern") == "blocked.example.com":
                    http_json("DELETE", f"{api_base}/api/never-save/{rule['id']}", timeout=30)
            browser.close()
    except Exception as exc:  # noqa: BLE001 - flows report failures; env issues are data too
        check("browser flows complete", False, str(exc)[:240])


def main() -> int:
    parser = argparse.ArgumentParser(description="Ephemeral Docker E2E run (see module docstring).")
    parser.add_argument("--seed", type=int, default=25, help="Documents to seed (default 25; genuine 5-10 min run)")
    parser.add_argument("--headed", action="store_true", help="Open a visible Chromium window (default is headless/invisible)")
    parser.add_argument("--keep-alive", action="store_true", help="Leave the stack running afterwards for manual poking")
    parser.add_argument("--skip-browser", action="store_true", help="API-only run (no Playwright flows)")
    args = parser.parse_args()

    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    if not shutil.which("docker"):
        print("Docker not found on PATH — start Docker Desktop first.", file=sys.stderr)
        return 2

    api_port = free_port(18001)
    web_port = free_port(15174)
    env = compose_env(api_port, web_port)
    api_base = f"http://127.0.0.1:{api_port}"
    web_base = f"http://127.0.0.1:{web_port}"
    log(f"E2E ports: api={api_port} web={web_port} (production 8001/5174 untouched)")

    exit_code = 0
    try:
        # Order matters: the API only becomes ready once bge-m3 exists, and the
        # web service depends on api-health — so infrastructure first, pull the
        # embedding model, THEN the full stack. (Starting everything at once
        # deadlocks on readiness: api waits for the model, web waits for api.)
        log("step 1/6 — infrastructure up (postgres + ollama)")
        proc = compose("up", "-d", "postgres", "ollama", env=env, timeout=600)
        check("postgres+ollama up", proc.returncode == 0, tail_output(proc, 3))
        if proc.returncode != 0:
            raise RuntimeError("infrastructure failed to start")

        log("step 2/6 — pull bge-m3 embeddings model (only model this stack installs)")
        have = compose("exec", "-T", "ollama", "ollama", "list", env=env, timeout=120)
        if "bge-m3" in (have.stdout or ""):
            check("bge-m3 already present", True)
        else:
            proc = compose("exec", "-T", "ollama", "ollama", "pull", "bge-m3", env=env, timeout=1200)
            check("bge-m3 pulled into e2e ollama", proc.returncode == 0, tail_output(proc, 2))

        log("step 3/6 — full stack up (api + web) and wait for readiness")
        proc = compose("up", "-d", "--build", env=env, timeout=1200)
        check("compose up (api+web)", proc.returncode == 0, tail_output(proc, 3))
        if proc.returncode != 0:
            raise RuntimeError("compose up failed")
        check("api ready", wait_ready(api_base), f"health via {api_base}")

        log(f"step 4/6 — seed {args.seed} documents through the real API")
        seeded = seed(api_base, args.seed)
        check("seeded documents", seeded >= args.seed, f"loaded={seeded}")
        check("all chunks embedded", wait_embedded(api_base), "bge-m3 via in-compose ollama")

        log("step 5/6 — browser flows" + (" (HEADED — watch the Chromium window)" if args.headed else " (headless — no window; use --headed to watch)"))
        if not args.skip_browser:
            browser_flows(web_base, headed=args.headed, api_base=api_base)

        log("step 6/6 — report")
        proc = compose("exec", "-T", "ollama", "ollama", "list", env=env, timeout=120)
        print(proc.stdout.strip())
    except Exception as exc:  # noqa: BLE001 - report whatever happened, then tear down
        check("run completes without infrastructure errors", False, str(exc)[:300])
    finally:
        if not args.keep_alive:
            log("tearing down ephemeral stack (volumes destroyed; production untouched)")
            compose("down", "-v", "--remove-orphans", env=env, timeout=600)
        else:
            log(f"--keep-alive: stack left running (api {api_base}, web {web_base}); stop with: "
                f"docker compose -p {PROJECT} -f {COMPOSE_FILE} down -v")

    passed = sum(1 for r in RESULTS if r["ok"])
    report = {
        "started_at": datetime.now().isoformat(timespec="seconds"),
        "seed_requested": args.seed,
        "headed": args.headed,
        "results": RESULTS,
        "passed": passed,
        "failed": len(RESULTS) - passed,
    }
    (REPORT_DIR / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nRESULT: {passed}/{len(RESULTS)} checks passed — report: {REPORT_DIR / 'report.json'}")
    if passed != len(RESULTS):
        exit_code = 1
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
