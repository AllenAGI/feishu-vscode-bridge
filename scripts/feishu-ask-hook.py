#!/usr/bin/env python3
"""Claude Code PreToolUse hook: route AskUserQuestion through a Feishu choice card.

When Claude Code asks the user to pick an option with the built-in AskUserQuestion
tool, this hook pushes the same question + options to Feishu as a clickable card
(via `feishu-bridge ask`), waits for the click, and blocks the local tool with a
`permissionDecisionReason` that contains the chosen option(s). The model receives
the selection as the tool result and continues, so the user can decide from Feishu
even when away from VS Code / the terminal.

Any failure, timeout, multi-select question or unavailable bridge prints nothing
and exits 0, so the normal local AskUserQuestion prompt is used as a fallback.
"""
import json
import os
import shutil
import subprocess
import sys

DEFAULT_WAIT_SECONDS = 180


def _find_cli():
    return shutil.which("feishu-bridge") or os.path.expanduser("~/.local/bin/feishu-bridge")


def _detect_source():
    entry = os.environ.get("CLAUDE_CODE_ENTRYPOINT") or ""
    return "vscode" if entry == "claude-vscode" else "terminal"


def _parse_questions(tool_input):
    if not isinstance(tool_input, dict):
        return None
    raw = tool_input.get("questions")
    if isinstance(raw, list):
        questions = raw
    elif isinstance(tool_input.get("question"), str):
        questions = [tool_input]
    else:
        return None
    parsed = []
    for item in questions:
        if not isinstance(item, dict):
            return None
        question = str(item.get("question") or "").strip()
        header = str(item.get("header") or "").strip()
        options = item.get("options")
        if not question or not isinstance(options, list) or not options:
            return None
        if item.get("multiSelect") is True or item.get("multi_select") is True:
            return None
        parsed_options = []
        for option in options:
            if isinstance(option, str):
                label, description = option.strip(), ""
            elif isinstance(option, dict):
                label = str(option.get("label") or option.get("text") or "").strip()
                description = str(option.get("description") or "").strip()
            else:
                continue
            if label:
                parsed_options.append((label, description))
        if not parsed_options or len(parsed_options) > 8:
            return None
        parsed.append((header, question, parsed_options))
    return parsed or None


def _ask_one(cli, header, question, options, cwd, session_id, timeout_seconds):
    title = question
    if header and header not in question:
        title = f"{header}：{question}"
    args = [
        cli,
        "ask",
        title,
        "--json",
        "--workspace",
        cwd or os.getcwd(),
        "--agent",
        "claude",
        "--source",
        _detect_source(),
        "--timeout",
        str(timeout_seconds),
    ]
    if session_id:
        args += ["--session-id", session_id]
    for label, description in options:
        args += ["--option", f"{label}|{description}" if description else label]
    try:
        result = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=timeout_seconds + 20,
            check=False,
        )
    except Exception:
        return None
    if result.returncode != 0:
        return None
    try:
        data = json.loads((result.stdout or "").strip())
    except Exception:
        return None
    if data.get("status") != "answered":
        return None
    selected = (data.get("ask") or {}).get("selected") or {}
    label = str(selected.get("label") or "").strip()
    return label or None


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        return 0
    if not isinstance(payload, dict):
        return 0
    tool_name = str(payload.get("tool_name") or payload.get("toolName") or "")
    if tool_name != "AskUserQuestion":
        return 0
    questions = _parse_questions(payload.get("tool_input") or payload.get("toolInput"))
    if not questions:
        return 0
    cli = _find_cli()
    if not cli or not os.path.exists(cli):
        return 0
    cwd = str(payload.get("cwd") or os.getcwd())
    session_id = str(payload.get("session_id") or payload.get("sessionId") or "").strip()
    try:
        wait_seconds = int(os.environ.get("FEISHU_ASK_HOOK_TIMEOUT") or DEFAULT_WAIT_SECONDS)
    except Exception:
        wait_seconds = DEFAULT_WAIT_SECONDS
    wait_seconds = max(5, min(1800, wait_seconds))
    answers = []
    for header, question, options in questions:
        selected = _ask_one(cli, header, question, options, cwd, session_id, wait_seconds)
        if not selected:
            return 0  # fall back to the regular local AskUserQuestion prompt
        answers.append((header or question, selected))
    lines = ["用户已在飞书选择卡片中点选，请直接按以下选择继续（不要再重复提出同一问题）："]
    for label, selected in answers:
        lines.append(f"- {label}：{selected}")
    reason = "\n".join(lines)
    sys.stdout.write(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
