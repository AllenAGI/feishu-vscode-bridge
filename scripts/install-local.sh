#!/usr/bin/env bash
# Build, package, and install the extension into the WSL VS Code Server,
# then link the feishu-bridge CLI into ~/.local/bin.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

npm run build
npx vsce package --no-dependencies --allow-missing-repository --out agent-feishu-bridge.vsix

CLI="$(ls "$HOME"/.vscode-server/bin/*/bin/remote-cli/code 2>/dev/null | head -1 || true)"
if [[ -n "$CLI" ]]; then
  active=""
  for sock in /run/user/"$(id -u)"/vscode-ipc-*.sock; do
    [[ -S "$sock" ]] || continue
    if VSCODE_IPC_HOOK_CLI="$sock" timeout 8 "$CLI" --list-extensions >/dev/null 2>&1; then
      active="$sock"
      break
    fi
  done
  if [[ -n "$active" ]]; then
    VSCODE_IPC_HOOK_CLI="$active" "$CLI" --install-extension "$ROOT/agent-feishu-bridge.vsix" --force
    echo "已安装到 WSL 的 VS Code Server；请在 VS Code 里执行「开发人员: 重新加载窗口」。"
  else
    echo "未找到正在运行的 VS Code 窗口；VSIX 已生成：$ROOT/agent-feishu-bridge.vsix" >&2
  fi
else
  echo "未找到 VS Code Server remote-cli；VSIX 已生成：$ROOT/agent-feishu-bridge.vsix" >&2
fi

mkdir -p "$HOME/.local/bin"
chmod +x "$ROOT/dist/cli.js"
ln -sf "$ROOT/dist/cli.js" "$HOME/.local/bin/feishu-bridge"
echo "CLI 已链接：$HOME/.local/bin/feishu-bridge"

chmod +x "$ROOT/scripts/feishu-codex-notify.py" 2>/dev/null || true
ln -sf "$ROOT/scripts/feishu-codex-notify.py" "$HOME/.local/bin/feishu-codex-notify"
echo "Codex 完成通知脚本已链接：$HOME/.local/bin/feishu-codex-notify"

chmod +x "$ROOT/scripts/feishu-agent-notify.py"
ln -sf "$ROOT/scripts/feishu-agent-notify.py" "$HOME/.local/bin/feishu-agent-notify"
echo "通用 Stop hook 通知脚本已链接：$HOME/.local/bin/feishu-agent-notify"

chmod +x "$ROOT/scripts/feishu-stop-notify.py" 2>/dev/null || true
if [[ -d "$HOME/.claude" ]]; then
  mkdir -p "$HOME/.claude/hooks"
  cp "$ROOT/scripts/feishu-stop-notify.py" "$HOME/.claude/hooks/feishu-stop-notify.py"
  cp "$ROOT/scripts/feishu_hook_common.py" "$HOME/.claude/hooks/feishu_hook_common.py"
  cp "$ROOT/scripts/feishu-ask-hook.py" "$HOME/.claude/hooks/feishu-ask-hook.py"
  chmod +x "$HOME/.claude/hooks/feishu-stop-notify.py" "$HOME/.claude/hooks/feishu_hook_common.py" "$HOME/.claude/hooks/feishu-ask-hook.py"
  echo "Claude Stop/Ask hook 脚本已更新：$HOME/.claude/hooks/"
fi
python3 "$ROOT/scripts/install-notify-hooks.py" --home "$HOME"
if [[ -d "$HOME/.claude" ]]; then
  mkdir -p "$HOME/.claude/hooks"
  cp "$ROOT/scripts/feishu-stop-notify.py" "$HOME/.claude/hooks/feishu-stop-notify.py"
  cp "$ROOT/scripts/feishu_hook_common.py" "$HOME/.claude/hooks/feishu_hook_common.py"
  cp "$ROOT/scripts/feishu-ask-hook.py" "$HOME/.claude/hooks/feishu-ask-hook.py"
  chmod +x "$HOME/.claude/hooks/feishu-stop-notify.py" "$HOME/.claude/hooks/feishu_hook_common.py" "$HOME/.claude/hooks/feishu-ask-hook.py"
  echo "Claude Stop/Ask hook 已更新：$HOME/.claude/hooks/feishu-ask-hook.py"
  # Terminal CLI delivery injects into the original Claude session through Claude
  # Code's local cc-socks peer channel; the target session accepts it only when
  # crossSessionInbound is "accept" (default "hold" waits for manual approval).
  python3 - "$HOME/.claude/settings.json" <<'PY'
import json, os, shutil, sys, time
path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("settings root is not an object")
except FileNotFoundError:
    data = {}
except Exception as exc:
    print(f"跳过 crossSessionInbound 设置：无法读取 {path}: {exc}", file=sys.stderr)
    sys.exit(0)
if data.get("crossSessionInbound") == "accept":
    print("Claude crossSessionInbound 已是 accept")
    sys.exit(0)
backup = f"{path}.bak-crosssession-{time.strftime('%Y%m%d-%H%M%S')}"
if os.path.exists(path):
    shutil.copy2(path, backup)
data["crossSessionInbound"] = "accept"
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
os.replace(tmp, path)
print(f"已设置 Claude crossSessionInbound=accept（原文件备份：{backup}）")
PY
fi
