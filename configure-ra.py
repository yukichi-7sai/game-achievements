"""Register the RetroAchievements Web API credentials for the current user."""
import getpass
import json
import os
from pathlib import Path
import re
import sys
import tempfile

if not sys.stdin.isatty():
    sys.exit("Run this setup interactively in a terminal.")
os.umask(0o077)
directory = Path(os.environ.get("GAME_CONFIG_DIR", Path.home() / ".config/game-achievements"))
directory.mkdir(mode=0o700, parents=True, exist_ok=True)
config = directory / "retroachievements.json"
if config.exists():
    sys.exit("RetroAchievementsの設定は登録済みです。")
user = input("RetroAchievements ユーザー名: ").strip()
if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", user):
    sys.exit("ユーザー名を確認してください。")
key = getpass.getpass("Web API Key（入力は表示されません）: ").strip()
if not (8 <= len(key) <= 256 and key.isascii() and key.isalnum()):
    sys.exit("Web API Keyを確認してください。")
with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as staged:
    try:
        json.dump({"username": user, "key": key}, staged)
        staged.flush()
        os.fsync(staged.fileno())
        os.link(staged.name, config)
    finally:
        os.unlink(staged.name)
print("RetroAchievementsの設定を保存しました。")
