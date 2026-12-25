#!/usr/bin/env python3
"""Stop-hook notifier for Codex CLI / Antigravity CLI: push a completed turn to Feishu.

Usage (configured in the harness hook configs by scripts/install-local.sh):
    feishu-agent-notify --agent codex        # Codex Stop hook
    feishu-agent-notify --agent antigravity  # Antigravity CLI Stop hook

Reads the hook JSON payload from stdin, extracts cwd / session id / final answer,
and calls `feishu-bridge notify --agent <agent> --source terminal --session-id <id>`
so the notification lands in the workspace/chat that the terminal session belongs to
and can later be quoted to continue that session.

- Skips tasks spawned by Agent 飞书桥 (FEISHU_BRIDGE_TASK_ID).
- Never fails the agent session: all errors are swallowed and exit code is 0.
- Antigravity Stop hooks must emit a StopHookResult JSON on stdout; this script always
  prints {"decision":"allow","reason":""} for antigravity (unless dry-run).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time


def parse_args(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--agent", choices=("codex", "antigravity"), default="codex")
    args, _ = parser.parse_known_args(argv)
    return args


def read_payload() -> dict:
    raw = ""
    if not sys.stdin.isatty():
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


def read_jsonl_tail(path: str, limit: int = 3 * 1024 * 1024):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > limit:
                fh.seek(size - limit)
            data = fh.read().decode("utf-8", "ignore").splitlines()
    except OSError:
        return
    if size > limit and data:
        data = data[1:]
    for line in reversed(data):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except Exception:
            continue
        if isinstance(record, dict):
            yield record


def ancestor_cmdlines(max_depth: int = 16):
    pid = os.getpid()
    for _ in range(max_depth):
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as fh:
                stat = fh.read()
            rest = stat[stat.rfind(")") + 2:].split()
            ppid = int(rest[1])
        except Exception:
            break
        if ppid <= 1:
            break
        try:
            with open(f"/proc/{ppid}/cmdline", "rb") as fh:
                cmd = fh.read().replace(b"\x00", b" ").decode("utf-8", "ignore").strip()
        except Exception:
            cmd = ""
        if cmd:
            yield cmd
        pid = ppid


def detect_antigravity_source(data: dict) -> str:
    """VS Code extension spawns `agy --hub --app_data_dir=antigravity` (…/antigravity/brain);
    the standalone terminal CLI uses app_data_dir=antigravity-cli (…/antigravity-cli/brain)."""
    paths = " ".join(
        str(data.get(key) or "")
        for key in ("transcriptPath", "transcript_path", "artifactDirectoryPath", "artifact_directory_path")
    )
    if "antigravity-cli" in paths:
        return "terminal"
    if ".gemini/antigravity/" in paths or "/antigravity/brain/" in paths:
        return "vscode"
    for cmd in ancestor_cmdlines():
        low = cmd.lower()
        if "--app_data_dir=antigravity-cli" in low:
            return "terminal"
        if "agy" in low and ("--hub" in low.split() or "--app_data_dir=antigravity" in low):
            return "vscode"
    return "terminal"


def detect_codex_source() -> str:
    for cmd in ancestor_cmdlines():
        parts = cmd.split()
        if not parts:
            continue
        exe = os.path.basename(parts[0]).lower()
        if exe in ("codex", "codex-cli") or exe.startswith("codex"):
            return "vscode" if "app-server" in parts else "terminal"
    return "terminal"


def source_title(source: str, agent_label: str, folder: str, error: bool = False) -> str:
    kind = "出错" if error else "完成"
    suffix = "" if source == "vscode" else "（终端）"
    return f"{agent_label} {kind}{suffix} · {folder}"


def source_label(source: str, agent_label: str) -> str:
    if source == "vscode":
        return "VS Code"
    return f"终端 · {agent_label} CLI"


def text_from_content(content) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                if isinstance(block.get("text"), str):
                    parts.append(block["text"])
        return "\n".join(p for p in (s.strip() for s in parts) if p)
    return ""


def codex_summary_from_transcript(path: str) -> str:
    if not path or not os.path.isfile(path):
        return ""
    for record in read_jsonl_tail(path):
        typ = record.get("type")
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        if typ == "event_msg" and payload.get("type") == "agent_message":
            text = str(payload.get("message") or "").strip()
            if text:
                return text
        if typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "assistant":
            text = text_from_content(payload.get("content"))
            if text:
                return text
    return ""


def antigravity_summary_from_transcript(path: str) -> str:
    if not path or not os.path.isfile(path):
        return ""
    for record in read_jsonl_tail(path):
        if record.get("type") == "PLANNER_RESPONSE":
            text = str(record.get("content") or "").strip()
            if text:
                return text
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


def dedup_key(agent: str, data: dict, payload: dict) -> str:
    session_id = str(payload.get("sessionId") or "").strip()
    if agent != "codex":
        return f"{agent}|{session_id}|{data.get('hookEventName') or data.get('hook_event_name') or ''}" if session_id else ""
    turn_id = str(data.get("turn_id") or data.get("turnId") or "").strip()
    summary = str(payload.get("body") or "")[-200:]
    return f"codex|{session_id}|{turn_id or summary}"


def send_notify(payload: dict) -> None:
    if os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return
    cli = shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")
    if not os.path.exists(cli):
        return
    args = [
        cli,
        "notify",
        payload["title"],
        payload["body"],
        "--level",
        payload["level"],
        "--workspace",
        payload["workspace"],
        "--agent",
        payload["agent"],
        "--source",
        payload["source"],
    ]
    if payload.get("sessionId"):
        args += ["--session-id", payload["sessionId"]]
    try:
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12, check=False)
    except Exception:
        pass


def build_codex_payload(data: dict, source: str = "terminal") -> dict | None:
    session_id = str(data.get("session_id") or data.get("sessionId") or "").strip()
    cwd = str(data.get("cwd") or "").strip()
    if not cwd:
        roots = data.get("workspace_roots") if isinstance(data.get("workspace_roots"), list) else []
        cwd = str(roots[0]) if roots else ""
    cwd = cwd or os.getcwd()
    summary = str(data.get("last_assistant_message") or data.get("lastAssistantMessage") or "").strip()
    if not summary:
        summary = codex_summary_from_transcript(str(data.get("transcript_path") or data.get("transcriptPath") or ""))
    if len(summary) > 2600:
        summary = summary[:2599] + "…"
    if not summary:
        summary = "（本轮没有文本回复）"
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    return {
        "title": source_title(source, "Codex", folder),
        "body": f"**来源**：{source_label(source, 'Codex')}\n\n**工作区**：`{cwd}`\n\n{summary}",
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "codex",
        "source": source,
    }


def build_antigravity_payload(data: dict, source: str = "terminal") -> dict | None:
    session_id = str(
        data.get("conversationId")
        or data.get("conversation_id")
        or data.get("session_id")
        or data.get("sessionId")
        or ""
    ).strip()
    cwd = str(data.get("cwd") or "").strip()
    if not cwd:
        paths = data.get("workspacePaths") if isinstance(data.get("workspacePaths"), list) else []
        cwd = str(paths[0]) if paths else ""
    cwd = cwd or os.getcwd()
    error = str(data.get("error") or "").strip()
    reason = str(data.get("terminationReason") or data.get("termination_reason") or "").strip()
    transcript = str(data.get("transcriptPath") or data.get("transcript_path") or "").strip()
    summary = antigravity_summary_from_transcript(transcript)
    if len(summary) > 2600:
        summary = summary[:2599] + "…"
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    if error or reason.upper() == "ERROR":
        detail = error or reason or "未知错误"
        return {
            "title": source_title(source, "Antigravity", folder, error=True),
            "body": f"**来源**：{source_label(source, 'Antigravity')}\n\n**工作区**：`{cwd}`\n\n**错误**：{detail[:2400]}",
            "level": "error",
            "workspace": cwd,
            "sessionId": session_id,
            "agent": "antigravity",
            "source": source,
        }
    if not summary:
        summary = "（本轮没有文本回复）"
    return {
        "title": source_title(source, "Antigravity", folder),
        "body": f"**来源**：{source_label(source, 'Antigravity')}\n\n**工作区**：`{cwd}`\n\n{summary}",
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "antigravity",
        "source": source,
    }


def main(argv=None) -> int:
    args = parse_args(argv)
    data = read_payload()
    is_antigravity = args.agent == "antigravity"
    event = str(data.get("hookEventName") or data.get("hook_event_name") or "").strip()
    if event and event.lower() != "stop":
        if is_antigravity and not os.environ.get("FEISHU_HOOK_DRY_RUN"):
            sys.stdout.write(json.dumps({"decision": "allow", "reason": ""}) + "\n")
        return 0
    if os.environ.get("FEISHU_BRIDGE_TASK_ID"):
        if is_antigravity and not os.environ.get("FEISHU_HOOK_DRY_RUN"):
            sys.stdout.write(json.dumps({"decision": "allow", "reason": ""}) + "\n")
        return 0
    if is_antigravity and data.get("continuationActive") is True and not os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps({"decision": "allow", "reason": ""}) + "\n")
        return 0

    if is_antigravity:
        source = detect_antigravity_source(data)
        payload = build_antigravity_payload(data, source)
    else:
        source = detect_codex_source()
        payload = build_codex_payload(data, source)
    if payload and (os.environ.get("FEISHU_HOOK_DRY_RUN") or claim_notify(dedup_key(args.agent, data, payload))):
        send_notify(payload)
    if is_antigravity and not os.environ.get("FEISHU_HOOK_DRY_RUN"):
        sys.stdout.write(json.dumps({"decision": "allow", "reason": ""}) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        if "--agent" in sys.argv and "antigravity" in sys.argv and not os.environ.get("FEISHU_HOOK_DRY_RUN"):
            try:
                sys.stdout.write(json.dumps({"decision": "allow", "reason": ""}) + "\n")
            except Exception:
                pass
        sys.exit(0)
