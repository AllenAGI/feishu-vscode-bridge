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
import hashlib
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


def find_transcript_by_thread(thread_id: str) -> str:
    if not thread_id:
        return ""
    pattern = os.path.expanduser(f"~/.codex/sessions/*/*/*/*{thread_id}*.jsonl")
    files = sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True)
    return files[0] if files else ""


def find_cwd_by_thread(thread_id: str) -> str:
    file_path = find_transcript_by_thread(thread_id)
    if not file_path:
        return ""
    try:
        with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
            first = json.loads(f.readline())
        cwd = ((first.get("payload") or {}).get("cwd") or "").strip()
        if cwd:
            return str(cwd)
    except Exception:
        pass
    return ""


def transcript_source(path: str) -> str:
    """Client origin from Codex `session_meta` (codex_vscode/vscode vs codex-tui/cli)."""
    if not path or not os.path.isfile(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            head = fh.read(128 * 1024)
    except OSError:
        return ""
    for line in head.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if rec.get("type") != "session_meta":
            continue
        payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
        origin = str(payload.get("originator") or "").strip().lower()
        src = str(payload.get("source") or "").strip().lower()
        if src == "vscode" or "vscode" in origin:
            return "vscode"
        if src in ("cli", "exec", "terminal") or "cli" in origin or "tui" in origin or "exec" in origin:
            return "terminal"
    return ""


def text_from_content(content) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and isinstance(block.get("text"), str):
                parts.append(block["text"])
        return "\n".join(p.strip() for p in parts if p.strip())
    return ""


def transcript_turn_marker(path: str) -> str:
    if not path or not os.path.isfile(path):
        return ""
    last = ""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                typ = rec.get("type")
                payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
                if typ == "event_msg" and payload.get("type") == "user_message":
                    last = str(payload.get("message") or "")
                elif typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "user":
                    last = text_from_content(payload.get("content"))
    except Exception:
        return ""
    return hashlib.sha1(last.encode("utf-8")).hexdigest()[:16] if last else ""


def claim_notify(key: str, window: float = 300.0) -> bool:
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


def extract_task_overview(data: dict, max_len: int = 200) -> str:
    """Codex completion event includes the turn's user messages as input-messages."""
    inputs = data.get("input-messages")
    if not isinstance(inputs, list):
        inputs = data.get("input_messages")
    if isinstance(inputs, list):
        for item in reversed(inputs):
            if isinstance(item, str):
                text = item.strip()
            elif isinstance(item, dict):
                text = str(item.get("text") or item.get("content") or "").strip()
            else:
                text = ""
            if not text:
                continue
            one = " ".join(text.split())
            if not one:
                continue
            return one if len(one) <= max_len else one[: max_len - 1] + "…"
    return ""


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
    if not summary:
        summary = "（本轮没有文本回复）"
    transcript = str(data.get("transcript_path") or data.get("transcriptPath") or "").strip() or find_transcript_by_thread(thread_id)
    task_summary = extract_task_overview(data) or ""
    if not task_summary:
        # Fallback: read the task overview from the transcript's last user message.
        try:
            raw_lines = open(transcript, "r", encoding="utf-8", errors="ignore").read().splitlines() if transcript else []
            for line in reversed(raw_lines):
                line = line.strip()
                if not line.startswith("{"):
                    continue
                rec = json.loads(line)
                typ = rec.get("type")
                payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
                text = ""
                if typ == "event_msg" and payload.get("type") == "user_message":
                    text = str(payload.get("message") or "")
                elif typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "user":
                    text = text_from_content(payload.get("content"))
                if text.strip() and not text.lstrip().startswith(("# AGENTS.md", "<INSTRUCTIONS>", "<environment_context")):
                    task_summary = " ".join(text.split())
                    break
        except Exception:
            pass
    task_summary = task_summary or "（未读取到任务内容）"
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    source = "vscode" if transcript_source(transcript) == "vscode" else "terminal"
    session_title = f" · 会话 {thread_id[:8]}" if thread_id else ""
    session_line = f"**会话**：`{thread_id}`" if thread_id else "**会话**：（未知）"
    title = f"Codex 完成{'' if source == 'vscode' else '（终端）'} · {folder}{session_title}"
    source_text = "VS Code" if source == "vscode" else "终端 · Codex CLI"
    body = (
        f"**来源**：{source_text}\n\n"
        f"**工作区**：`{cwd}`\n\n"
        f"{session_line}\n\n"
        f"**任务概述**：{task_summary}\n\n"
        f"{summary}"
    )
    turn_id = str(data.get("turn-id") or data.get("turn_id") or data.get("turnId") or "").strip()
    marker = turn_id or transcript_turn_marker(transcript) or hashlib.sha1(task_summary.encode("utf-8")).hexdigest()[:16]
    turn_key = f"codex|{thread_id}|{marker}"
    payload = {
        "title": title,
        "body": body,
        "level": "success",
        "workspace": cwd,
        "sessionId": thread_id,
        "agent": "codex",
        "source": source,
        "taskSummary": task_summary,
        "turnKey": turn_key,
    }
    content_key = f"{turn_key}|{hashlib.sha1((title + chr(10) + body).encode('utf-8')).hexdigest()[:12]}"
    if not os.environ.get("FEISHU_HOOK_DRY_RUN") and not claim_notify(content_key):
        return 0
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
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
        "codex",
        "--source",
        source,
        "--task-summary",
        task_summary,
        "--turn-key",
        turn_key,
    ]
    if thread_id:
        args += ["--session-id", thread_id]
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
