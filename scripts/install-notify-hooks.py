#!/usr/bin/env python3
"""Wire the Feishu terminal-completion notifiers into Claude / Codex / Antigravity hook configs.

Idempotent: preserves existing hooks (Orca, brain quota-guard, …) and only appends our
Stop-hook entry when it is missing. Writes a timestamped backup before changing a file.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path


def load_json(path: Path) -> dict:
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected a JSON object")
    return data


def backup(path: Path) -> None:
    if not path.exists():
        return
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest = path.with_name(f"{path.name}.bak-feishu-notify-{stamp}")
    if dest.exists():
        dest = path.with_name(f"{path.name}.bak-feishu-notify-{stamp}-{os.getpid()}")
    shutil.copy2(path, dest)


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def has_command(entries, needle: str) -> bool:
    if not isinstance(entries, list):
        return False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        # Claude/Codex wrap commands in {"hooks": [...]}; Antigravity uses bare hook objects.
        if isinstance(entry.get("command"), str) and needle in entry["command"]:
            return True
        for hook in entry.get("hooks", []) or []:
            if isinstance(hook, dict) and needle in str(hook.get("command", "")):
                return True
    return False


def install_claude(home: Path, dry_run: bool) -> str:
    settings = home / ".claude" / "settings.json"
    script = home / ".claude" / "hooks" / "feishu-stop-notify.py"
    if not script.exists():
        return f"skipped ({script} missing)"
    data = load_json(settings)
    hooks = data.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError(f"{settings}: hooks must be an object")
    entries = hooks.get("Stop")
    if has_command(entries, "feishu-stop-notify.py"):
        return "present"
    if dry_run:
        return "would-install"
    backup(settings)
    if not isinstance(entries, list):
        entries = []
        hooks["Stop"] = entries
    entries.append({"hooks": [{"type": "command", "command": str(script), "timeout": 15}]})
    write_json(settings, data)
    return "installed"


def install_claude_ask(home: Path, dry_run: bool) -> str:
    settings = home / ".claude" / "settings.json"
    script = home / ".claude" / "hooks" / "feishu-ask-hook.py"
    if not script.exists():
        return f"skipped ({script} missing)"
    data = load_json(settings)
    hooks = data.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError(f"{settings}: hooks must be an object")
    entries = hooks.get("PreToolUse")
    if has_command(entries, "feishu-ask-hook.py"):
        return "present"
    if dry_run:
        return "would-install"
    backup(settings)
    if not isinstance(entries, list):
        entries = []
        hooks["PreToolUse"] = entries
    entries.append({
        "matcher": "AskUserQuestion",
        "hooks": [{"type": "command", "command": str(script), "timeout": 240}],
    })
    write_json(settings, data)
    return "installed"


def install_codex(home: Path, notify_bin: Path, dry_run: bool) -> str:
    cfg = home / ".codex" / "hooks.json"
    if not cfg.parent.is_dir():
        return "skipped (no ~/.codex)"
    data = load_json(cfg)
    hooks = data.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError(f"{cfg}: hooks must be an object")
    entries = hooks.get("Stop")
    needle = "feishu-agent-notify --agent codex"
    if has_command(entries, needle):
        return "present"
    if dry_run:
        return "would-install"
    backup(cfg)
    if not isinstance(entries, list):
        entries = []
        hooks["Stop"] = entries
    entries.append({
        "hooks": [{
            "type": "command",
            "command": f"{notify_bin} --agent codex",
            "timeout": 15,
            "statusMessage": "feishu notify",
        }]
    })
    write_json(cfg, data)
    return "installed"


def install_antigravity(home: Path, notify_bin: Path, dry_run: bool) -> str:
    cfg = home / ".gemini" / "config" / "hooks.json"
    if not cfg.parent.is_dir():
        return "skipped (no ~/.gemini/config)"
    data = load_json(cfg)
    name = "feishu-bridge-notify"
    node = data.get(name)
    if not isinstance(node, dict):
        node = {}
    entries = node.get("Stop")
    needle = "feishu-agent-notify --agent antigravity"
    if has_command(entries, needle):
        return "present"
    if dry_run:
        return "would-install"
    backup(cfg)
    if not isinstance(entries, list):
        entries = []
        node["Stop"] = entries
    entries.append({"type": "command", "command": f"{notify_bin} --agent antigravity", "timeout": 15})
    data[name] = node
    write_json(cfg, data)
    return "installed"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", default=None)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    home = Path(args.home).expanduser() if args.home else Path.home()
    notify_bin = home / ".local" / "bin" / "feishu-agent-notify"
    result = {}
    for agent, fn in (
        ("claude", lambda: install_claude(home, args.dry_run)),
        ("claudeAskHook", lambda: install_claude_ask(home, args.dry_run)),
        ("codex", lambda: install_codex(home, notify_bin, args.dry_run)),
        ("antigravity", lambda: install_antigravity(home, notify_bin, args.dry_run)),
    ):
        try:
            result[agent] = fn()
        except Exception as exc:
            result[agent] = f"error: {exc}"
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
