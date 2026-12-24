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
if [[ -d "$HOME/.claude" ]]; then
  mkdir -p "$HOME/.claude/hooks"
  cp "$ROOT/scripts/feishu-stop-notify.py" "$HOME/.claude/hooks/feishu-stop-notify.py"
  chmod +x "$HOME/.claude/hooks/feishu-stop-notify.py"
  echo "Claude Stop hook 已更新：$HOME/.claude/hooks/feishu-stop-notify.py"
fi
