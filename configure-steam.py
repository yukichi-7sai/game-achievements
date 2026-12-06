"""Store the current user's Steam Web API settings outside the synced workspace."""
import getpass
import json
import os
from pathlib import Path
import re
import sys

if not sys.stdin.isatty():
    sys.exit("Run this setup interactively in Terminal.")
os.umask(0o077)
config = Path(os.environ.get("GAME_CONFIG_DIR", Path.home() / ".config/game-achievements")) / "steam.json"
if config.exists():
    sys.exit(f"Configuration already exists at {config}.")
steamid = input("SteamID64 (17 digits): ").strip()
if not re.fullmatch(r"[0-9]{17}", steamid):
    sys.exit("SteamID64 must be 17 digits.")
key = getpass.getpass("Steam Web API key (hidden): ").strip()
if not re.fullmatch(r"[0-9a-fA-F]{32}", key):
    sys.exit("Expected a 32-character hexadecimal Web API key.")
config.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
with config.open("x", encoding="utf-8") as file:
    json.dump({"steamid": steamid, "key": key}, file)
    file.write("\n")
print(f"Saved {config}")
