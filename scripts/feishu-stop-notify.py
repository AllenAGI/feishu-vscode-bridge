#!/usr/bin/env python3
"""Claude Code Stop hook: notify Feishu when a turn finishes.

Works for both the VS Code Claude Code extension (CLAUDE_CODE_ENTRYPOINT=claude-vscode)
and terminal / other local Claude Code sessions.

- Skips tasks spawned by Agent 飞书桥 (FEISHU_BRIDGE_TASK_ID), they report their own cards.
- Sends session_id + cwd to the bridge so quoting the notification card later continues
  that session (workspace / agent / resumable session).
- Never fails the Claude Code session: all errors are swallowed and exit code is 0.
"""
import json
import os
import shutil
import subprocess
import sys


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
    summary = ""
    if transcript and os.path.isfile(transcript):
        try:
            size = os.path.getsize(transcript)
            with open(transcript, "rb") as f:
                if size > 512 * 1024:
                    f.seek(size - 512 * 1024)
                lines = f.read().decode("utf-8", "ignore").splitlines()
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
                    summary = text
                    break
        except Exception:
            summary = ""
    if len(summary) > 2600:
        summary = summary[:2599] + "…"
    if not summary:
        summary = "（本轮没有文本回复）"

    folder = os.path.basename(cwd.rstrip("/")) or cwd
    title = f"Claude Code 完成（终端） · {folder}" if not is_vscode else f"Claude Code 完成 · {folder}"
    source_label = "VS Code" if is_vscode else "终端"
    body = f"**来源**：{source_label}\n\n**工作区**：`{cwd}`\n\n{summary}"
    payload = {
        "title": title,
        "body": body,
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "claude",
        "source": source,
    }
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0

    cli = shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")
    if not os.path.exists(cli):
        return 0
    args = [cli, "notify", title, body, "--level", "success", "--workspace", cwd, "--agent", "claude", "--source", source]
    if session_id:
        args += ["--session-id", session_id]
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
