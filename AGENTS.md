<!-- created by brain init on 2026-12-23 · project-local supplement to ~/.agents/brain/AGENTS.md -->
# feishu-vscode-bridge — Project Agent Notes

本文件是项目补充。全局契约 **`~/.agents/brain/AGENTS.md`** 优先；本文件不能放宽全局护栏。

## 开始与结束

1. 先读全局契约与全局状态：`~/.agents/brain/AGENTS.md`、`~/.agents/brain/.context/{PROJECT_STATE,DECISIONS,LESSONS}.md`。
2. 再读本项目状态：`.context/PROJECT_STATE.md`、`.context/DECISIONS.md`、`.context/LESSONS.md`。
3. 结束时更新本项目交接：`brain handoff --project . --agent <claude|codex|...> --did "..." --next "..."`。
4. 项目内决策/教训：`brain decision --scope project ...` / `brain lesson --scope project ...`。

## Project specifics

### 需要用户决策时推飞书选择卡片（v0.26.0）

- 需要 Allen 做选择/决策时，不要只在回复里列编号选项：用 `feishu-bridge ask "<问题>" --option "选项A" --option "选项B" [--option "选项C|说明"] --detail "补充说明"` 把可点选择卡片推到飞书并等待点选（Bash/Shell 超时建议 `600000ms`，`--timeout` 默认 540 秒）；命令返回 `用户已在飞书选择：<选项>`，超时退出码 3。
- Claude Code 的 `AskUserQuestion` 已通过 `~/.claude/hooks/feishu-ask-hook.py`（PreToolUse Hook，matcher `AskUserQuestion`）自动转到飞书选择卡片，点选结果作为工具拒绝原因返回模型继续，无需手工调用；多选/失败/超时静默回退本地 UI。
- 卡片由 daemon/扩展核心发送与接收按钮回调（`POST /ask` 等），选择记录持久化在 `~/.feishu-vscode-bridge/data/asks.json`；需要 `workspace` 已绑定通知群，或显式 `--workspace` / `--target`。任务进程内（带 `FEISHU_BRIDGE_TASK_ID`）会自动把卡片发到任务所在聊天。

- **任务收尾的提交确认：先发结果，再发是否提交卡片（v0.26.6）**：在飞书桥任务内（存在 `FEISHU_BRIDGE_TASK_ID`）的提交确认改用 `feishu-bridge ask "是否提交当前改动？" --option "提交并推送（git commit + git push）" --option "仅提交（git commit，不 push）" --option "暂不提交" --detail "…" --after-result`：命令立即返回，选择卡片会等本条任务的最终结果发送到飞书后再推送；点选后桥会自动以同一工作区/Agent/会话新建后续任务执行所选操作（提交/推送或暂不提交）。因此调用后直接输出最终结果即可，不要先阻塞问提交；也不要重复发起同一卡片。`feishu-bridge ask` 在任务内也会自动识别含「是否提交当前改动 / 暂不提交」的提交确认问题并同样延后（`AskUserQuestion` Hook / `--json` 不自动延后）。不在任务内或旧桥环境仍退回普通阻塞 `ask`。

### 热更新优先（hot-reload first，DR-021）

用户不希望为了生效而反复解锁/重载 VS Code。以后实现和修复按以下顺序处理：

1. **先落在热生效层**（无需重载 VS Code，改完当场验证）：
   - VS Code settings（扩展通过 `getSettings()` 实时读取，如 `feishuBridge.*`；写入 `~/.vscode-server/data/Machine/settings.json` 后看 `bridge.log` 的「检测到配置变更，正在应用…」）
   - Hook 脚本（`scripts/feishu-*-notify.py`、`~/.claude/hooks/`，每次调用都是新进程；注意 `~/.claude/hooks/feishu-stop-notify.py` 是拷贝，改后要同步）
   - CLI 与外部 helper（`dist/cli.js` 通过 `~/.local/bin/feishu-bridge` 符号链接、`scripts/*.py`）
   - `~/.feishu-vscode-bridge/data/` 下的配置/状态文件，以及扩展每次操作实时读取的数据
2. **必须改扩展宿主代码时**（`src/extension.ts` 及打包进 `dist/extension.js` 的 `src/core/*`）：明确告诉用户「这次必须重载窗口才生效」；把多个扩展改动**攒批**到一次重载，重载前尽量用热层兼容补丁先盖住问题（如 Hook 侧合并 + 配置热关闭重复提醒）。
3. **不要**用杀掉扩展宿主进程来冒充热启动（不保证自动恢复，会打断正在运行的会话）；也不要求用户解锁 Windows 才能操作，UI 自动化仅在用户明确同意且桌面已解锁时使用。
4. 长期方向：把核心逻辑下沉到可独立重启的 sidecar/daemon，扩展只保留 VS Code API 胶水，使核心功能以后可以热启动（需要一次初始重载来引入）。

<!-- fill: tech stack, build/lint/test commands, architecture constraints, directory conventions -->
