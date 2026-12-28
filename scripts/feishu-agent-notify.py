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
import glob
import hashlib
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


def read_jsonl_tail(path: str, limit: int = 16 * 1024 * 1024):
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


def codex_transcript_source(path: str) -> str:
    """Authoritative client origin from the Codex transcript's `session_meta` record."""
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
            record = json.loads(line)
        except Exception:
            continue
        if record.get("type") != "session_meta":
            continue
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        origin = str(payload.get("originator") or "").strip().lower()
        src = str(payload.get("source") or "").strip().lower()
        if src == "vscode" or "vscode" in origin:
            return "vscode"
        if src in ("cli", "exec", "terminal") or "cli" in origin or "tui" in origin or "exec" in origin:
            return "terminal"
    return ""


def detect_codex_source(data: dict) -> str:
    payload = data if isinstance(data, dict) else {}
    session_id = str(payload.get("session_id") or payload.get("sessionId") or "").strip()
    transcript = str(payload.get("transcript_path") or payload.get("transcriptPath") or "").strip()
    if not transcript and session_id:
        transcript = find_codex_transcript(session_id)
    from_transcript = codex_transcript_source(transcript)
    if from_transcript:
        return from_transcript
    # Older transcripts without session_meta: look at the ancestor process chain.
    # Codex VS Code runs `codex ... app-server`; terminal sessions run `codex` / TUI.
    # Scan the whole chain because intermediate helpers (e.g. codex-code-mode-host)
    # may have a `codex*` executable name without `app-server` in their argv.
    for cmd in ancestor_cmdlines():
        parts = cmd.split()
        if not parts:
            continue
        exe = os.path.basename(parts[0]).lower()
        if exe in ("codex", "codex-cli") or exe.startswith("codex"):
            if any(part == "app-server" or part.startswith("app-server") for part in parts):
                return "vscode"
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


def normalize_overview(text: str, max_len: int = 200) -> str:
    one = " ".join(str(text or "").split())
    if not one:
        return ""
    return one if len(one) <= max_len else one[: max_len - 1] + "…"


def clean_codex_user_prompt(text: str) -> str:
    t = str(text or "").strip()
    if not t:
        return ""
    head = t.lstrip()
    for prefix in (
        "# AGENTS.md instructions",
        "<INSTRUCTIONS>",
        "<environment_context",
        "<user_instructions",
        "<permissions",
        "<collaboration_mode",
        "<skills",
    ):
        if head.startswith(prefix):
            return ""
    return normalize_overview(t)


def codex_task_overview_from_transcript(path: str) -> str:
    if not path or not os.path.isfile(path):
        return ""
    for record in read_jsonl_tail(path):
        typ = record.get("type")
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        if typ == "event_msg" and payload.get("type") == "user_message":
            text = clean_codex_user_prompt(str(payload.get("message") or ""))
            if text:
                return text
        if typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "user":
            text = clean_codex_user_prompt(text_from_content(payload.get("content")))
            if text:
                return text
    return ""


def find_codex_transcript(session_id: str) -> str:
    sid = str(session_id or "").strip()
    if not sid:
        return ""
    pattern = os.path.expanduser(f"~/.codex/sessions/*/*/*/*{sid}*.jsonl")
    files = sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True)
    return files[0] if files else ""


def codex_transcript_turn_marker(path: str) -> str:
    """Stable marker for the last user message in a Codex transcript (used when turn_id is absent)."""
    if not path or not os.path.isfile(path):
        return ""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(0)
            lines = fh.read(size).decode("utf-8", "ignore").splitlines()
    except Exception:
        return ""
    last = ""
    for line in lines:
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except Exception:
            continue
        typ = record.get("type")
        payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
        if typ == "event_msg" and payload.get("type") == "user_message":
            last = str(payload.get("message") or "")
        elif typ == "response_item" and payload.get("type") == "message" and payload.get("role") == "user":
            last = text_from_content(payload.get("content"))
    return hashlib.sha1(last.encode("utf-8")).hexdigest()[:16] if last else ""


def antigravity_turn_info_from_transcript(path: str):
    """Return (task overview, stable per-user-turn marker) from the last USER_INPUT."""
    if not path or not os.path.isfile(path):
        return "", ""
    for record in read_jsonl_tail(path):
        if record.get("type") != "USER_INPUT":
            continue
        text = str(record.get("content") or "").strip()
        if not text:
            continue
        cleaned = text.split("<ADDITIONAL_METADATA>", 1)[0]
        for tag in ("<USER_REQUEST>", "</USER_REQUEST>"):
            cleaned = cleaned.replace(tag, "")
        marker = f"{record.get('step_index', '')}:{record.get('created_at', '')}"
        return normalize_overview(cleaned), marker
    return "", ""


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


def dedup_key(agent: str, payload: dict, turn_key: str = "") -> str:
    """Content-level dedup: same turn + identical body is sent once; updated body for the same
    turn still reaches the bridge, which patches the existing card in place via --turn-key."""
    if not turn_key:
        return ""
    body_hash = hashlib.sha1(
        (str(payload.get("title") or "") + chr(10) + str(payload.get("body") or "")).encode("utf-8")
    ).hexdigest()[:12]
    return f"{turn_key}|{body_hash}"


def send_notify(payload: dict) -> None:
    try:
        sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
        from feishu_hook_common import rewrite_mobile_links

        if payload.get("body"):
            payload["body"] = rewrite_mobile_links(str(payload["body"]))
        if payload.get("taskSummary"):
            payload["taskSummary"] = rewrite_mobile_links(str(payload["taskSummary"]))
    except Exception:
        pass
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
    if payload.get("taskSummary"):
        args += ["--task-summary", payload["taskSummary"]]
    if payload.get("turnKey"):
        args += ["--turn-key", payload["turnKey"]]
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


def build_codex_payload(data: dict, source: str = "terminal") -> dict | None:
    session_id = str(data.get("session_id") or data.get("sessionId") or "").strip()
    cwd = str(data.get("cwd") or "").strip()
    if not cwd:
        roots = data.get("workspace_roots") if isinstance(data.get("workspace_roots"), list) else []
        cwd = str(roots[0]) if roots else ""
    cwd = cwd or os.getcwd()
    summary = str(data.get("last_assistant_message") or data.get("lastAssistantMessage") or "").strip()
    transcript = str(data.get("transcript_path") or data.get("transcriptPath") or "").strip()
    if not transcript:
        transcript = find_codex_transcript(session_id)
    if not summary:
        summary = codex_summary_from_transcript(transcript)
    if not summary:
        summary = "（本轮没有文本回复）"
    task_summary = codex_task_overview_from_transcript(transcript) or "（未读取到任务内容）"
    turn_id = str(data.get("turn_id") or data.get("turnId") or data.get("turn-id") or "").strip()
    turn_marker = turn_id or codex_transcript_turn_marker(transcript) or hashlib.sha1(task_summary.encode("utf-8")).hexdigest()[:16]
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    session_title = f" · 会话 {session_id[:8]}" if session_id else ""
    session_line = f"**会话**：`{session_id}`" if session_id else "**会话**：（未知）"
    return {
        "title": source_title(source, "Codex", folder) + session_title,
        "body": (
            f"**来源**：{source_label(source, 'Codex')}\n\n"
            f"**工作区**：`{cwd}`\n\n"
            f"{session_line}\n\n"
            f"**任务概述**：{task_summary}\n\n"
            f"{summary}"
        ),
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "codex",
        "source": source,
        "taskSummary": task_summary,
        "turnMarker": turn_marker,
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
    task_summary, turn_marker = antigravity_turn_info_from_transcript(transcript)
    task_summary = task_summary or "（未读取到任务内容）"
    folder = os.path.basename(cwd.rstrip("/")) or cwd
    session_title = f" · 会话 {session_id[:8]}" if session_id else ""
    session_line = f"**会话**：`{session_id}`" if session_id else "**会话**：（未知）"
    if error or reason.upper() == "ERROR":
        detail = error or reason or "未知错误"
        return {
            "title": source_title(source, "Antigravity", folder, error=True) + session_title,
            "body": (
                f"**来源**：{source_label(source, 'Antigravity')}\n\n"
                f"**工作区**：`{cwd}`\n\n"
                f"{session_line}\n\n"
                f"**任务概述**：{task_summary}\n\n"
                f"**错误**：{detail}"
            ),
            "level": "error",
            "workspace": cwd,
            "sessionId": session_id,
            "agent": "antigravity",
            "source": source,
            "taskSummary": task_summary,
            "turnMarker": turn_marker,
        }
    if not summary:
        summary = "（本轮没有文本回复）"
    return {
        "title": source_title(source, "Antigravity", folder) + session_title,
        "body": (
            f"**来源**：{source_label(source, 'Antigravity')}\n\n"
            f"**工作区**：`{cwd}`\n\n"
            f"{session_line}\n\n"
            f"**任务概述**：{task_summary}\n\n"
            f"{summary}"
        ),
        "level": "success",
        "workspace": cwd,
        "sessionId": session_id,
        "agent": "antigravity",
        "source": source,
        "taskSummary": task_summary,
        "turnMarker": turn_marker,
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
        source = detect_codex_source(data)
        payload = build_codex_payload(data, source)
    if payload:
        session_id = str(payload.get("sessionId") or "").strip()
        marker = str(payload.get("turnMarker") or "").strip() or hashlib.sha1(
            str(payload.get("taskSummary") or "").encode("utf-8")
        ).hexdigest()[:16]
        turn_key = f"{args.agent}|{session_id}|{marker}"
        payload["turnKey"] = turn_key
        if os.environ.get("FEISHU_HOOK_DRY_RUN") or claim_notify(dedup_key(args.agent, payload, turn_key)):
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
