#!/usr/bin/env python3
"""Test Downlink on several synced computers, using one computer and no sync service.

Makes three test vaults, serves a small podcast feed only this computer can reach, and copies files
between the vaults when told to, which is all a sync service does.

  Computer A   the first computer
  Computer B   a second computer where everything syncs: iCloud, Dropbox, Syncthing, or Obsidian Sync
               with community plugins switched on
  Computer C   a second computer on Obsidian Sync's default settings, where notes sync and plugins don't

Run `npm run build` first, then: python3 scripts/sync-test.py

  1. In Obsidian, open the Computer A folder as a vault, trust it, and add the feed it prints.
  2. Type sync. Open Computer B and Computer C as vaults too.
  3. Type publish. Refresh the feed in A, type sync, refresh the feed in B, type check.
  4. Pause the feed in A, type sync, refresh the feed in B, type sync. Is it still paused?
  5. Add the same feed in C, type check.

To start again, delete the test folder and rerun.

What this doesn't cover: a real service's own handling of conflicts (merged notes, conflict copies),
and deletions, which it doesn't pass on.
"""

import argparse
import json
import re
import shutil
import sys
import threading
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PLUGIN_FILES = ("main.js", "manifest.json", "styles.css")
PLUGIN_FOLDER = Path(".obsidian/plugins/downlink")
COMPUTERS = ("Computer A", "Computer B", "Computer C")
FIRST_RELEASE = datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc)

episodes = 3


def feed_xml():
    items = "".join(
        f"<item><title>Episode {n}</title><guid isPermaLink=\"false\">sync-test-{n}</guid>"
        f"<pubDate>{format_datetime(FIRST_RELEASE + timedelta(days=n))}</pubDate>"
        f"<description>Show notes for episode {n}.</description></item>"
        for n in range(episodes, 0, -1)
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>'
        "<title>Sync Test Show</title><link>http://localhost/</link><language>en</language>"
        "<description>A made-up show for testing Downlink.</description>"
        f"<itunes:author>Downlink</itunes:author>{items}</channel></rss>"
    ).encode()


class FeedHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = feed_xml()
        self.send_response(200)
        self.send_header("Content-Type", "application/rss+xml; charset=utf-8")
        # Without this Obsidian can answer a refresh from its cache and never see a new episode.
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def make_vault(vault, build):
    plugin = vault / PLUGIN_FOLDER
    plugin.mkdir(parents=True)
    for name in PLUGIN_FILES:
        shutil.copy2(build / name, plugin / name)
    (vault / ".obsidian/community-plugins.json").write_text('["downlink"]\n')


def synced_files(vault, notes_only):
    for path in vault.rglob("*"):
        relative = path.relative_to(vault)
        top = relative.parts[0]
        if not path.is_file() or path.name == ".DS_Store" or top == ".trash":
            continue
        if top == ".obsidian" and (notes_only or path.name.startswith("workspace")):
            continue
        yield relative


def sync(first, second, notes_only=False):
    """Two-way: a file on one side is copied to the other, and where both differ the newer one wins."""
    copied = 0
    for relative in sorted({*synced_files(first, notes_only), *synced_files(second, notes_only)}):
        source, target = first / relative, second / relative
        if source.exists() and target.exists():
            if source.read_bytes() == target.read_bytes():
                continue
            if target.stat().st_mtime > source.stat().st_mtime:
                source, target = target, source
        elif target.exists():
            source, target = target, source
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        copied += 1
    return copied


def following(vault):
    """What Downlink's own saved record says it follows in this vault."""
    try:
        feeds = json.loads((vault / PLUGIN_FOLDER / "data.json").read_text("utf-8")).get("feeds", {})
    except (OSError, ValueError):
        feeds = {}
    if not feeds:
        return "follows nothing"
    return "follows " + ", ".join(
        f"{feed['title']} ({'PAUSED' if feed.get('paused') else 'not paused'})" for feed in feeds.values()
    )


def check(vaults):
    for vault in vaults:
        notes = {}
        for relative in synced_files(vault, notes_only=True):
            if relative.suffix != ".md":
                continue
            guid = re.search(r"^guid:\s*[\"']?(sync-test-\d+)", (vault / relative).read_text("utf-8"), re.M)
            if guid:
                notes.setdefault(guid.group(1), []).append(str(relative))
        repeated = [sorted(paths, key=len) for paths in notes.values() if len(paths) > 1]
        verdict = f"{len(repeated)} DUPLICATED" if repeated else "no duplicates"
        print(f"  {vault.name}: {len(notes)} episodes, {verdict}, {following(vault)}")
        for paths in sorted(repeated):
            print("      " + "  +  ".join(paths))


def main():
    global episodes
    parser = argparse.ArgumentParser(description="Test Downlink on several synced computers, using one.")
    parser.add_argument("--folder", type=Path, default=Path.home() / "Downlink sync test")
    parser.add_argument("--build", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--port", type=int, default=8899)
    options = parser.parse_args()

    missing = [name for name in PLUGIN_FILES if not (options.build / name).exists()]
    if missing:
        sys.exit(f"Missing {', '.join(missing)} in {options.build}. Run `npm run build` first.")
    if options.folder.exists():
        sys.exit(f'"{options.folder}" already exists. Delete it to start again with clean vaults.')

    try:
        server = ThreadingHTTPServer(("127.0.0.1", options.port), FeedHandler)
    except OSError as error:
        sys.exit(f"Couldn't serve the test feed on port {options.port}: {error}. Try --port {options.port + 1}.")
    threading.Thread(target=server.serve_forever, daemon=True).start()

    vaults = [options.folder / name for name in COMPUTERS]
    for vault in vaults:
        make_vault(vault, options.build)
    a, b, c = vaults

    print(f"Vaults:  {options.folder}")
    print(f"Feed:    http://localhost:{server.server_port}/feed.xml")
    print("Type publish (release a new episode), sync, check, or quit.", flush=True)
    while True:
        try:
            command = input("> ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            command = "quit"
        if command == "publish":
            episodes += 1
            print(f"  Episode {episodes} is out. Refresh the feed in Downlink to pick it up.")
        elif command == "sync":
            # A and B again at the end, so anything C sent to A reaches B in the same sync.
            print(f"  {sync(a, b) + sync(a, c, notes_only=True) + sync(a, b)} files copied")
            check(vaults)
        elif command == "check":
            check(vaults)
        elif command == "quit":
            break
        elif command:
            print("  Type publish, sync, check, or quit.")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
