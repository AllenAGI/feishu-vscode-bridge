#!/usr/bin/env python3
"""Claude Code Stop hook: notify Feishu when a VS Code Claude Code chat turn finishes.

- Only runs for the VS Code Claude Code extension (CLAUDE_CODE_ENTRYPOINT=claude-vscode).
- Skips tasks spawned by Agent 飞书桥 (they already report their own status cards).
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
    if os.environ.get("CLAUDE_CODE_ENTRYPOINT") != "claude-vscode":
        return 0
    try:
        raw = sys.stdin.read()
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        data = {}

    cwd = str(data.get("cwd") or os.getcwd())
    transcript = str(data.get("transcript_path") or "")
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
    if len(summary) > 1200:
        summary = summary[:1199] + "…"
    if not summary:
        summary = "（本轮没有文本回复）"

    folder = os.path.basename(cwd.rstrip("/")) or cwd
    title = f"Claude Code 完成 · {folder}"
    body = f"**工作区**：`{cwd}`\n\n{summary}"
    payload = {"title": title, "body": body, "level": "success", "workspace": cwd}
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 0

    cli = shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")
    if not os.path.exists(cli):
        return 0
    try:
        subprocess.run(
            [cli, "notify", title, body, "--level", "success", "--workspace", cwd],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=12,
            check=False,
        )
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
