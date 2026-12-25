#!/usr/bin/env python3
"""Codex CLI `notify` program: push a terminal Codex turn completion to Feishu.

Codex config (~/.codex/config.toml):
    notify = ["/path/to/feishu-codex-notify"]

Codex passes the completion event JSON as the last argv and/or stdin:
  {"type":"agent-turn-complete","thread-id":"...","turn-id":"...",
   "cwd":"...","last-assistant-message":"...","input-messages":[...]}

- Skips tasks spawned by Agent 飞书桥 (FEISHU_BRIDGE_TASK_ID).
- Sends thread-id + cwd to the bridge so quoting the card later resumes via `codex exec resume`.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import time


def read_event():
    raw = ""
    if len(sys.argv) > 1:
        candidate = sys.argv[-1]
        if candidate.lstrip().startswith("{"):
            raw = candidate
    if not raw:
        try:
            raw = sys.stdin.read()
        except Exception:
            raw = ""
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def find_cwd_by_thread(thread_id: str) -> str:
    if not thread_id:
        return ""
    pattern = os.path.expanduser(f"~/.codex/sessions/*/*/*/*{thread_id}*.jsonl")
    for file_path in sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True):
        try:
            with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
                first = json.loads(f.readline())
            cwd = ((first.get("payload") or {}).get("cwd") or "").strip()
            if cwd:
                return str(cwd)
        except Exception:
            continue
    return ""


def claim_notify(key: str, window: float = 90.0) -> bool:
    """Best-effort cross-script dedup (Codex legacy notify program + Stop hook)."""
    if not key:
        return True
    path = os.environ.get("FEISHU_NOTIFY_DEDUP_FILE") or os.path.expanduser(
        "~/.local/state/feishu-vscode-bridge/notify-dedup.json"
    )
    data = {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}
    now = time.time()
    data = {k: v for k, v in data.items() if isinstance(v, (int, float)) and now - v < window * 4}
    prev = data.get(key)
    if isinstance(prev, (int, float)) and now - prev < window:
        return False
    data[key] = now
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, path)
    except Exception:
        pass
    return True


def main() -> int:
    if os.environ.get("FEISHU_BRIDGE_TASK_ID"):
        return 0
    data = read_event()
    event_type = data.get("type")
    if event_type not in (None, "", "agent-turn-complete"):
        return 0
    thread_id = str(data.get("thread-id") or data.get("thread_id") or data.get("session_id") or "").strip()
    cwd = str(data.get("cwd") or data.get("workspace") or "").strip() or find_cwd_by_thread(thread_id) or os.getcwd()
    summary = str(data.get("last-assistant-message") or data.get("last_assistant_message") or "").strip()
    if len(summary) > 2600:
        summary = summary[:2599] + "…"
    if not summary:
        summary = "（本轮没有文本回复）"
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    title = f"Codex 完成（终端） · {folder}"
    body = f"**来源**：终端 · Codex CLI\n\n**工作区**：`{cwd}`\n\n{summary}"
    payload = {
        "title": title,
        "body": body,
        "level": "success",
        "workspace": cwd,
        "sessionId": thread_id,
        "agent": "codex",
        "source": "terminal",
    }
    turn_id = str(data.get("turn-id") or data.get("turn_id") or "").strip()
    key = f"codex|{thread_id}|{turn_id or body[-200:]}" if thread_id else ""
    if not os.environ.get("FEISHU_HOOK_DRY_RUN") and not claim_notify(key):
        return 0
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0
    cli = shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")
    if not os.path.exists(cli):
        return 0
    args = [cli, "notify", title, body, "--level", "success", "--workspace", cwd, "--agent", "codex", "--source", "terminal"]
    if thread_id:
        args += ["--session-id", thread_id]
    try:
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12, check=False)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
