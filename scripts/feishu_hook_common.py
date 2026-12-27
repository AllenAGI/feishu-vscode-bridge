#!/usr/bin/env python3
"""Shared helpers for the Feishu completion hooks.

The v0.22.0+ bridge coalesces repeated notifications for the same user turn via
`--turn-key` (patching the existing card instead of sending another message).
When the currently running bridge is older (e.g. v0.21.1 while VS Code has not
been reloaded yet), this helper performs the same patch locally so repeated
Stop events never spam duplicate messages.
"""
import json
import os
import re
import subprocess
import time
import urllib.parse
import urllib.request

STATE_TTL = 24 * 3600


def _runtime():
    home = os.environ.get("FEISHU_BRIDGE_HOME") or os.path.expanduser("~/.feishu-vscode-bridge")
    try:
        with open(os.path.join(home, "runtime.json"), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return data, home
    except Exception:
        pass
    return {}, home


def _parse_version(value):
    match = re.match(r"^(\d+)\.(\d+)\.(\d+)", str(value or ""))
    return tuple(int(x) for x in match.groups()) if match else (0, 0, 0)


def bridge_supports_turn_key():
    info, _ = _runtime()
    return _parse_version(info.get("version")) >= (0, 22, 0)


def _credentials(home):
    candidates = [os.path.join(home, "credentials.json"), os.path.expanduser("~/.feishu-vscode-bridge/credentials.json")]
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict) and data.get("appId") and data.get("appSecret"):
                return data
        except Exception:
            continue
    return None


def _state_path():
    return os.environ.get("FEISHU_HOOK_TURN_STATE") or os.path.expanduser(
        "~/.local/state/feishu-vscode-bridge/hook-turns.json"
    )


def _load_state():
    try:
        with open(_state_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_state(state):
    now = time.time()
    cleaned = {}
    for key, value in state.items():
        if isinstance(value, dict) and isinstance(value.get("messageId"), str):
            if now - float(value.get("updatedAt") or 0) < STATE_TTL:
                cleaned[key] = value
    try:
        path = _state_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(cleaned, fh)
        os.replace(tmp, path)
    except Exception:
        pass


def _card_for(payload):
    title = str(payload.get("title") or "来自 VS Code 的通知")
    body = str(payload.get("body") or "")
    if len(body) > 5000:
        body = body[:4999] + "…"
    summary = " ".join(str(payload.get("taskSummary") or "").split())
    overview = summary or " ".join(title.split())
    overview = overview if len(overview) <= 300 else overview[:299] + "…"
    short = summary if len(summary) <= 36 else summary[:35] + "…"
    suffix = f" · {short}" if short and short not in title else ""
    session_id = str(payload.get("sessionId") or "").strip()
    session_title = f" · 会话 {session_id[:8]}" if session_id and f"会话 {session_id[:8]}" not in title else ""
    level = str(payload.get("level") or "info")
    template = {"success": "green", "error": "red", "warning": "orange"}.get(level, "blue")
    emoji = {"success": "✅", "error": "❌", "warning": "⚠️"}.get(level, "🔔")
    session_line = f"**会话**：`{session_id}`" if session_id else "**会话**：（未知）"
    if "**任务概述**" in body:
        content = body if "**会话**" in body else body.replace("**任务概述**", f"{session_line}\n\n**任务概述**", 1)
    else:
        content = f"{session_line}\n\n**任务概述**：{overview}" + (f"\n\n{body}" if body else "")
    return {
        "config": {"wide_screen_mode": True, "update_multi": True},
        "header": {
            "template": template,
            "title": {"tag": "plain_text", "content": f"{emoji} {title}{session_title}{suffix}"},
        },
        "elements": [
            {"tag": "markdown", "content": content},
            {
                "tag": "note",
                "elements": [
                    {
                        "tag": "plain_text",
                        "content": f"Agent 飞书桥 · {time.strftime('%Y-%m-%d %H:%M:%S')}",
                    }
                ],
            },
        ],
    }


def _tenant_token(creds):
    data = json.dumps({"app_id": creds["appId"], "app_secret": creds["appSecret"]}).encode("utf-8")
    req = urllib.request.Request(
        "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    with urllib.request.urlopen(req, timeout=4) as resp:
        result = json.loads(resp.read().decode("utf-8"))
    token = result.get("tenant_access_token")
    if result.get("code") != 0 or not token:
        raise RuntimeError(f"token request failed: {result.get('code')} {result.get('msg')}")
    return token


def _patch_card(message_id, card, creds):
    token = _tenant_token(creds)
    data = json.dumps({"content": json.dumps(card, ensure_ascii=False)}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"https://open.feishu.cn/open-apis/im/v1/messages/{message_id}",
        data=data,
        method="PATCH",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=utf-8"},
    )
    with urllib.request.urlopen(req, timeout=4) as resp:
        result = json.loads(resp.read().decode("utf-8"))
    if result.get("code") != 0:
        raise RuntimeError(f"patch failed: {result.get('code')} {result.get('msg')}")


def send_or_update(payload, cli_args):
    """Send via feishu-bridge notify, or patch the existing card for the same turnKey
    when the running bridge does not yet support turn-key coalescing."""
    turn_key = str(payload.get("turnKey") or "").strip()
    if not turn_key or bridge_supports_turn_key():
        try:
            subprocess.run(cli_args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12, check=False)
        except Exception:
            pass
        return
    now = time.time()
    state = _load_state()
    entry = state.get(turn_key)
    if isinstance(entry, dict) and entry.get("messageId") and now - float(entry.get("updatedAt") or 0) < STATE_TTL:
        _, home = _runtime()
        creds = _credentials(home)
        if creds:
            try:
                _patch_card(str(entry["messageId"]), _card_for(payload), creds)
                entry["updatedAt"] = now
                state[turn_key] = entry
                _save_state(state)
                return
            except Exception:
                pass
    try:
        result = subprocess.run(
            cli_args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12, check=False, text=True
        )
        output = result.stdout or ""
    except Exception:
        return
    match = re.search(r"message_id:\s*(om_[A-Za-z0-9_-]+)", output)
    if match:
        state[turn_key] = {"messageId": match.group(1), "updatedAt": now}
        _save_state(state)


def _expand_home(raw):
    raw = str(raw or "").strip()
    if not raw:
        return ""
    if raw == "~":
        return os.path.expanduser("~")
    if raw.startswith("~/"):
        return os.path.join(os.path.expanduser("~"), raw[2:])
    return os.path.abspath(raw)


def _media_url_for_path(abs_path, config):
    files = config.get("files") if isinstance(config, dict) else None
    if not isinstance(files, dict) or files.get("enabled") is False:
        return None
    host = str(config.get("host") or "").strip()
    if not host:
        return None
    try:
        external_port = int(files.get("externalPort"))
    except Exception:
        return None
    if not (0 < external_port <= 65535):
        return None
    raw_roots = files.get("roots") if isinstance(files.get("roots"), list) and files.get("roots") else ["~/videos"]
    roots = [_expand_home(r) for r in raw_roots]
    roots = [r for r in roots if r]
    if not roots:
        return None
    resolved = os.path.abspath(abs_path)
    prefix_raw = str(files.get("prefix") or "/_files/").strip() or "/_files/"
    prefix = "/" + prefix_raw.strip("/") + "/"
    for root in roots:
        if resolved == root or resolved.startswith(root + os.sep):
            rel = os.path.relpath(resolved, root)
            if not rel or rel.startswith(".."):
                continue
            encoded = "/".join(urllib.parse.quote(seg, safe="") for seg in rel.split(os.sep))
            return f"http://{host}:{external_port}{prefix}{encoded}"
    return None


def rewrite_mobile_links(text, home=None):
    """Rewrite loopback URLs and local file media links for phone/Feishu viewing.

    Mirrors src/core/mobileLinks.ts using data/mobile-lan.json so Stop hooks can
    rewrite links even while an older bridge extension is still running.
    """
    if not text:
        return text
    info, runtime_home = _runtime()
    base = home or info.get("home") or runtime_home
    config_path = os.path.join(base, "data", "mobile-lan.json")
    try:
        with open(config_path, "r", encoding="utf-8") as fh:
            config = json.load(fh)
    except Exception:
        return text
    if not isinstance(config, dict):
        return text
    host = str(config.get("host") or "").strip()
    if not host:
        return text
    out = str(text)
    ports = config.get("ports") if isinstance(config.get("ports"), dict) else {}

    def repl_loop(match):
        scheme = match.group(1)
        port = match.group(2)
        internal = int(port) if port else (443 if scheme.lower() == "https" else 80)
        mapped = ports.get(str(internal))
        try:
            external = int(mapped)
        except Exception:
            return match.group(0)
        if not (0 < external <= 65535):
            return match.group(0)
        return f"{scheme}://{host}:{external}"

    out = re.sub(
        r"(https?)://(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::(\d+))?",
        repl_loop,
        out,
        flags=re.IGNORECASE,
    )
    files = config.get("files")
    if isinstance(files, dict) and files.get("enabled") is not False and files.get("externalPort"):
        def file_url(raw_path):
            try:
                decoded = urllib.parse.unquote(raw_path)
            except Exception:
                decoded = raw_path
            return _media_url_for_path(decoded, config)

        def repl_md_file(match):
            lead, url_raw, tail = match.group(1), match.group(2), match.group(3)
            url = file_url(re.sub(r"^file://(?:localhost)?", "", url_raw, flags=re.IGNORECASE))
            return f"{lead}{url}{tail}" if url else match.group(0)

        out = re.sub(
            r"(\]\(\s*)(file://(?:localhost)?[^)]+?)(\s*\))",
            repl_md_file,
            out,
            flags=re.IGNORECASE,
        )

        def repl_file(match):
            url = file_url(match.group(1))
            return url or match.group(0)

        out = re.sub(
            r"""file://(?:localhost)?([^\s()<>"'`\]，。；;]+)""",
            repl_file,
            out,
            flags=re.IGNORECASE,
        )

        def repl_md(match):
            lead, raw_path, tail = match.group(1), match.group(2), match.group(3)
            if raw_path.startswith("~/") or raw_path.startswith("/"):
                url = _media_url_for_path(_expand_home(raw_path), config)
                if url:
                    return f"{lead}{url}{tail}"
            return match.group(0)

        out = re.sub(r"(\]\(\s*)((?:~/|/)[^)\s]+)(\s*\))", repl_md, out)
    return out
