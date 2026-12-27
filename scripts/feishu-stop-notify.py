#!/usr/bin/env python3
"""Claude Code Stop hook: notify Feishu when a turn finishes.

Works for both the VS Code Claude Code extension (CLAUDE_CODE_ENTRYPOINT=claude-vscode)
and terminal / other local Claude Code sessions.

- Skips tasks spawned by Agent 飞书桥 (FEISHU_BRIDGE_TASK_ID), they report their own cards.
- Sends session_id + cwd to the bridge so quoting the notification card later continues
  that session (workspace / agent / resumable session).
- Extracts the last user prompt from the transcript as the task overview (任务概述) so
  the Feishu notification says what the turn was about.
- Never fails the Claude Code session: all errors are swallowed and exit code is 0.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time

MAX_TRANSCRIPT_TAIL = 16 * 1024 * 1024


def read_transcript_lines(path: str):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > MAX_TRANSCRIPT_TAIL:
                f.seek(size - MAX_TRANSCRIPT_TAIL)
            return f.read().decode("utf-8", "ignore").splitlines()
    except Exception:
        return []


def extract_assistant_summary(lines):
    for line in reversed(lines):
        try:
            item = json.loads(line)
        except Exception:
            continue
        if item.get("type") != "assistant":
            continue
        content = (item.get("message") or {}).get("content") or []
        texts = [
            str(block.get("text", "")).strip()
            for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        ]
        text = "\n".join(t for t in texts if t)
        if text:
            return text
    return ""


def content_text(content) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text", "")).strip())
        return "\n".join(p for p in parts if p)
    return ""


def extract_turn_info(lines, max_len: int = 200):
    """Last real user text message = overview + a stable per-turn marker (its uuid)."""
    for line in reversed(lines):
        try:
            item = json.loads(line)
        except Exception:
            continue
        if item.get("type") != "user" or item.get("isMeta"):
            continue
        text = content_text((item.get("message") or {}).get("content")).strip()
        if not text:
            continue
        head = text.lstrip()
        if head.startswith("[Request interrupted") or head.startswith("<ide_") or head.startswith("Caveat:"):
            continue
        one = " ".join(text.split())
        if not one:
            continue
        overview = one if len(one) <= max_len else one[: max_len - 1] + "…"
        marker = str(item.get("uuid") or item.get("timestamp") or "")
        return overview, marker
    return "", ""


def claim_notify(key: str, window: float = 300.0) -> bool:
    """Suppress the exact same (turn, content) notification when the Stop hook fires twice."""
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
    entry = os.environ.get("CLAUDE_CODE_ENTRYPOINT") or ""
    is_vscode = entry == "claude-vscode"
    source = "vscode" if is_vscode else "terminal"
    try:
        raw = sys.stdin.read()
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        data = {}

    cwd = str(data.get("cwd") or os.getcwd())
    transcript = str(data.get("transcript_path") or "")
    session_id = str(data.get("session_id") or data.get("sessionId") or "").strip()
    lines = read_transcript_lines(transcript) if transcript and os.path.isfile(transcript) else []
    summary = extract_assistant_summary(lines)
    if not summary:
        summary = "（本轮没有文本回复）"
    overview, turn_marker = extract_turn_info(lines)
    task_summary = overview or "（未读取到任务内容）"
    turn_marker = turn_marker or hashlib.sha1(task_summary.encode("utf-8")).hexdigest()[:16]
    turn_key = f"claude|{session_id}|{turn_marker}"

    folder = os.path.basename(cwd.rstrip("/")) or cwd
    session_title = f" · 会话 {session_id[:8]}" if session_id else ""
    title = f"Claude Code 完成（终端） · {folder}{session_title}" if not is_vscode else f"Claude Code 完成 · {folder}{session_title}"
    source_label = "VS Code" if is_vscode else "终端"
    session_line = f"**会话**：`{session_id}`" if session_id else "**会话**：（未知）"
    body = (
        f"**来源**：{source_label}\n\n"
        f"**工作区**：`{cwd}`\n\n"
        f"{session_line}\n\n"
        f"**任务概述**：{task_summary}\n\n"
        f"{summary}"
    )
    try:
        sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
        from feishu_hook_common import rewrite_mobile_links

        body = rewrite_mobile_links(body)
    except Exception:
        pass
    payload = {
        "title": title,
        "body": body,
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "claude",
        "source": source,
        "taskSummary": task_summary,
        "turnKey": turn_key,
    }
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0
    content_key = f"{turn_key}|{hashlib.sha1((title + chr(10) + body).encode('utf-8')).hexdigest()[:12]}"
    if not claim_notify(content_key):
        return 0

    cli = shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")
    if not os.path.exists(cli):
        return 0
    args = [
        cli,
        "notify",
        title,
        body,
        "--level",
        "success",
        "--workspace",
        cwd,
        "--agent",
        "claude",
        "--source",
        source,
        "--task-summary",
        task_summary,
        "--turn-key",
        turn_key,
    ]
    if session_id:
        args += ["--session-id", session_id]
    try:
        import sys as _sys
        _sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
        from feishu_hook_common import send_or_update

        send_or_update(payload, args)
    except Exception:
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
