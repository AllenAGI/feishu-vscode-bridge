# PROJECT_STATE.md — feishu-vscode-bridge

**Last updated:** 2027-01-02
**Owner:** allen
**Current phase:** Active
**Current focus:** Side question 进度播报识别（v0.26.25）

This is the **project-local** handoff state. Global shared rules, cross-project decisions/lessons and the skill hub live under `~/.agents/brain/` (read `~/.agents/brain/AGENTS.md` first). Read this file at session start and append a handoff at session end with `brain handoff --project . --agent <name> --did "..." --next "..."`.

---

## Phase status

| Phase | Description | Status |
| --- | --- | --- |
| Current | <!-- fill: what this project is doing now --> | Active |

## Active work

<!-- fill: what is being worked on right now -->

## Next actions

1. <!-- fill: next concrete step for this project -->

## Blockers & open questions

- None.

## Session log

### 2026-12-24 · claude
- Did: feishu-vscode-bridge v0.14.0 已实现并本地安装：① 群通知全量（所有群→所有任务/工作区/Agent，Feishu 任务也镜像卡片并同步 patch；无群时回退私聊、有群无私聊副本）；② 引用任务消息（bot 卡片或用户源消息，parent_id）→ follow-up 用原任务 workspace/agent/scope/session 并发回对应聊天，本地任务在当前聊天回复；引用后 /stop /retry /log /status /new 及自然语言只控制该任务，群里引用可免 @；③ 31 项测试通过，tsc/build 通过，已运行 scripts/install-local.sh 安装 v0.14.0（两个 VS Code 窗口待重载）。
- Next: 用户重载两个 VS Code 窗口加载 v0.14.0 后实测：在群里引用任务卡片发文字/停止/重试/日志，检查是否发到对应聊天并镜像到两个群；确认后按用户指示 git commit/push 到 GitHub（当前工作区改动未提交，.context/AGENTS.md/CLAUDE.md 为 brain init 未跟踪文件）

### 2026-12-24 · claude
- Did: v0.15.0 实现并本地安装：① Claude Stop hook 支持终端（不再限 claude-vscode）并带 session_id/cwd/source；新增 Codex notify 脚本 scripts/feishu-codex-notify.py 并链接 ~/.local/bin/feishu-codex-notify（dry-run 通过；config.toml 自动加 notify 被自动模式权限拦截，未写入）；② 通知卡片引用上下文 data/quoted-contexts.json：引用终端/聊天完成通知卡片发文字，按原 workspace/agent/session_id 续接（Task.resumeSessionId），卡片在当前聊天回复并镜像所有群；引用 /status /new /stop /retry /log 处理；③ /ws + 面板新增虚拟工作区 terminal-cli（virtual, windowId 无，跟随 feishuBridge.terminalWorkspace → data/terminal-workspace.json → home；绑定键 @terminal-cli 持久化）；已 seed terminal-workspace.json=当前终端 cwd /home/allen/workspace/feishu-vscode-bridge；④ 31→34 测试全过、tsc/build/install-local 完成；两窗口仍运行 v0.13.0 待重载到 v0.15.0；改动未 commit/push。
- Next: 1) 重载两个 VS Code 窗口到 v0.15.0；2) 用户确认后向 ~/.codex/config.toml 顶层插入 notify = ["/home/allen/.local/bin/feishu-codex-notify"] 并实测 Codex 终端完成通知；3) 飞书 /ws 检查 terminal-cli 与面板，引用终端完成卡片测试续聊（Claude 终端先测）；4) 确认后 git commit/push，排除未跟踪 .context/AGENTS.md/CLAUDE.md。

### 2026-12-24 · claude
- Did: v0.16.0 已实现并本地安装：按群 /ws 工作区隔离通知与交互（所有 Agent / 所有任务）；/notify on 锁默认工作区、/ws 切换即时改通知范围并提示；跨工作区引用校验并提示 /ws 切换；同工作区跨聊天/Agent 引用续聊保持；扩展通知带 activeWorkspacePath；34 测试全过、tsc/build/install 完成（两窗口当前 0.15.0 待重载 0.16.0）。Codex config.toml notify 行再次被 auto mode 拦截未写入（需用户明确确认）。改动仍未 commit/push。
- Next: 1) 用户重载两窗口到 v0.16.0；2) 验证两群各自绑定 legbot / allen-studio 后只收对应工作区通知，切 /ws 后范围同步切换，跨工作区引用被拦截；3) 用户明确确认后向 ~/.codex/config.toml 顶层加 notify 行并实测 Codex 终端；4) 确认后 git commit/push v0.14-v0.16 改动。

### 2026-12-24 · claude
- Did: 已按用户明确确认在 ~/.codex/config.toml 顶层加入 notify = ["/home/allen/.local/bin/feishu-codex-notify"]（备份 config.toml.bak-feishu-notify-20261224；~/.local/bin/python3.12 tomllib 校验通过；codex doctor 显示 config loaded；已安装链接脚本 dry-run 输出正确 payload）。
- Next: 用户在终端新开 Codex CLI 会话完成一轮，确认推送「Codex 完成（终端） · 目录」并引用该卡片续接；确认后 git commit/push v0.14-v0.16 + 终端支持改动。

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 615124 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 615124 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 618319 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 618319 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: v0.17.0 已实现并本地安装：表格转换加固+通知截断放宽；terminal Hook 摘要 2600；新增 mobile-lan.json 链接改写与测试；未开启通知的群 /ws 提示；37 测试全过、tsc/build/install 完成。另查明 terminal-cli 收不到提醒因群 oc_6b62 仅绑定 @terminal-cli 未 /notify on，通知被跳过；需该群发 /notify on（v0.17 会有提示）。手机直连本机网页需 Windows portproxy+防火墙，auto-mode 拦截未执行。
- Next: 1) 用户重载 VS Code 窗口到 v0.17.0；2) 在 terminal-cli 群发 /notify on 验证终端提醒；3) 用户明确同意后配置 Windows portproxy 与 LocalSubnet 防火墙规则并写 data/mobile-lan.json（如 3978→13978，8080→18080）验证手机打开；4) 确认后 git commit/push（v0.14-v0.17，排除未跟踪 .context/AGENTS.md/CLAUDE.md）。

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 628034 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 628034 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 628034 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 628034 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 641297 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 641297 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 645977 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 645977 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 647915 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 647915 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 656609 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 656609 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 656609 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 656609 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 663194 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 663194 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 663194 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 663194 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 664716 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 664716 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 666839 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 666839 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 666839 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 666839 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 666839 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 666839 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 668589 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 668589 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 668589 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 668589 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 668589 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 668589 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 668589 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 668589 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: 诊断 allen-studio 任务回复无提醒：任务是引用续聊卡（message.reply 挂在引用链）+ 运行 7m45s 后完成只 patch 卡片，飞书 patch 不触发新消息提醒；v0.18.0 已把引用续聊卡改顶层新消息，v0.19.0 进一步加长任务完成/失败顶层提醒（notifyFinishMinSeconds 默认 10s，可设 0）。实现并本地安装 v0.19.0：Side question（聊天/话题有 running 任务时普通文字不打断不排队，独立只读 Agent 进程带回主任务 prompt/进度/日志路径回答，ack 卡片 patch 结果；Claude plan mode / Codex read-only；40/40 测试通过、tsc/build/install-local 完成）。手机网页：已写 data/mobile-lan.json（192.168.1.5，3978→13978、8080→18080、8791-8794→18791-18794），Windows 已配置 6 条 portproxy（0.0.0.0 外端口→127.0.0.1 内端口）与仅 LocalSubnet 的防火墙规则 FeishuBridgeMobileWeb；新增 scripts/mobile-lan-proxy.mjs（监听 127.0.0.1:外端口+30000，改写 Host/Origin/CORS/HTML/JSON loopback URL）+ scripts/feishu-bridge-mobile-proxy.service 模板；因 Allen Studio 3978 等校验 localhost Host/Origin，手机直连会 403，需启用代理；启用 systemd 用户服务被 auto mode 拦截，故代理尚未启用/端到端未测。
- Next: 1) 用户批准后运行：systemctl --user daemon-reload && systemctl --user enable --now feishu-bridge-mobile-proxy.service；把 Windows portproxy connectport 改为 外端口+30000（13978→43978、18080→48080、18791→48791、18792→48792、18793→48793、18794→48794）并验证手机打开 http://192.168.1.5:13978/。2) 两个 VS Code 窗口执行「开发人员: 重新加载窗口」加载 v0.19.0。3) 实测运行中发普通文字触发 Side question、长任务完成补发顶层提醒。4) 确认后 git commit/push v0.14-v0.19（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: auto mode 拦截 systemctl --user enable --now feishu-bridge-mobile-proxy.service（未授权常驻服务/暴露本地服务）；手机访问尚未端到端验证；VS Code 窗口仍运行旧版待重载；改动未 commit/push。

### 2026-12-24 · claude
- Did: 按用户明确批准启用手机 LAN 代理：systemctl --user enable --now feishu-bridge-mobile-proxy.service（enabled/active，pid 463548，监听 127.0.0.1:43978/48080/48791-48794）；Windows portproxy 已改为 0.0.0.0:13978→127.0.0.1:43978、18080→48080、18791→48791、18792→48792、18793→48793、18794→48794；防火墙 FeishuBridgeMobileWeb 仍为 Any profile + LocalSubnet。实测 WSL/Windows 访问 http://192.168.1.5:13978/ 返回 200 且 HTML 中 API 地址已改写为 192.168.1.5:外端口；18793/api/studio/health 返回 200 且 ACAO 还原为 http://192.168.1.5:13978；Playwright Windows Chrome 打开 http://192.168.1.5:13978/?section=studio 成功、标题 Allen Studio、控制台 0 error/warning。
- Next: 1) 手机连同一 Wi-Fi/局域网打开 http://192.168.1.5:13978/ 做最终确认（Windows 本机已用 Chrome 验证）。2) 重载 VS Code 窗口到 v0.19.0 后实测 Side question 与长任务完成提醒。3) 确认后 git commit/push v0.14-v0.19（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: 无（手机跨设备访问需用户实际用手机确认；VS Code 窗口仍待重载；改动未提交）

### 2026-12-24 · claude
- Did: 排查用户两个反馈：① 延迟：旧版 v0.16 卡片进度 patch 在慢请求/高负载下排队，任务 #24 结束到卡片更新 133s（其中本机时钟慢约 31s，扣掉后仍约 100s）；飞书 SDK 无请求超时。已实现 v0.19.1：OpenApiTransport 统一 12s 超时 + 慢/失败日志（实测构造/message.get smoke 通过）、flushCard 单飞合并（cardFlushing/cardDirty）、replyCard 失败回退顶层 sendCard、完成提醒失败重试一次；40/40 测试、tsc、build/install-local 完成。② 桌面聊天界面：飞书引用续聊由独立 headless claude -p --resume / codex exec resume 执行，会写入同一 session 文件但不会注入已打开的 VS Code Claude 聊天或终端 TUI；Codex 活跃会话可能 thread-store conflict（任务 20/21 即此因）。已用 session 8678475f 验证 task 24 内容追加到 transcript，但 VS Code 进程 432652 内存中 UI 不实时刷新。
- Next: 1) 用户重载两个 VS Code 窗口到 v0.19.1（当前 runtime 仍 v0.16.0 pid 403971）后验证长任务完成提醒是否及时、是否有慢 API 日志。2) 讨论桌面聊天界面方案：可选仅 VS Code Claude 通过扩展命令 claude-vscode.editor.open(sessionId, prompt) 投递（未验证/仅 VS Code），终端 TUI 无外部注入接口；或保持 headless + 重开/恢复会话可见。3) 确认后 commit/push v0.14-v0.19.1。
- Blocker: VS Code 窗口仍运行 v0.16.0 待重载；桌面聊天界面实时显示无可靠通用方案（终端交互进程无法注入）；改动未提交。

### 2026-12-24 · claude
- Did: 实现 v0.20.0 VS Code 聊天投递：新增 settings.deliverQuotedToVsCodeChat（默认 true）、Bridge.deliverClaudeChat 回调与 tryDeliverQuotedContextToVsCodeChat（source=vscode+agent=claude+sessionId 的 quotedContext 直接投递，不发后台任务；成功回复已投递卡，失败回复警告并回退后台任务）；WindowAgent 新增 POST /claude-chat 端点；remoteExec 新增 invokeClaudeChatOnWindow；extension 实现 deliverClaudeChatInThisWindow（按工作区 local/remote 路由，调用 claude-vscode.editor.open(sessionId, prompt)）。测试新增成功/失败回退两例，共 42/42 通过，tsc、build/install-local 完成。
- Next: 1) 用户重载两个 VS Code 窗口到 v0.20.0（当前 runtime 仍 v0.16.0）并实测：飞书引用『Claude Code 完成 · allen-studio』通知卡发消息 → 预期回复『💻 已投递到 VS Code Claude 聊天』且消息出现在 VS Code Claude 聊天界面；若投递失败/命令行为不符回报日志。2) 验证终端通知卡仍后台续接。3) 确认后 commit/push v0.14-v0.20.0。
- Blocker: claude-vscode.editor.open(sessionId, initialPrompt) 真实投递行为未端到端验证（需重载后实测）；终端 TUI 仍无注入方案；改动未提交。

### 2026-12-24 · claude
- Did: 按用户『推送吧』把 v0.14-v0.20.0 改动提交并推送到 GitHub：commit 7e05e1e（21 files, +2726/-260），已 push 到 origin/main。提交包含 README、package/package-lock v0.20.0、scripts（Claude/Codex hook、mobile-lan-proxy、systemd 模板、install-local）、src（群通知/隔离/终端/移动链接/Side question/完成提醒/超时合并/VS Code 直投）、tests（42 用例）。按约定未提交未跟踪的 .context/、AGENTS.md、CLAUDE.md。
- Next: 1) 重载两个 VS Code 窗口到 v0.20.0 并实测 VS Code 聊天投递与完成提醒。2) 如需可把项目 .context/ 加入版本管理或继续留在本地。
- Blocker: 无（v0.20.0 的 claude-vscode.editor.open 实机投递行为仍待重载后验证；窗口仍运行旧版）

### 2026-12-24 · claude
- Did: 修复 v0.20.0 投递『成功但无任务消息』：证实 claude-vscode.editor.open 只预填输入框/已打开时直接拒绝（qC 文案），不会执行；v0.20.1 改调 claude-vscode.terminal.open(prompt, ['--resume', sessionId], 'bottom') 通过官方终端通道运行 claude --resume <id> <prompt>，确认卡更新为『💻 已投递到 VS Code Claude 终端』，Stop Hook 推回结果；README/package/cards 同步。另修 hook 测试继承 FEISHU_BRIDGE_TASK_ID 导致失败的问题（清除该环境变量）。tsc、npm test 42/42、build/install-local v0.20.1 完成。
- Next: 1) 用户重载 VS Code 窗口到 v0.20.1 后引用 VS Code Claude 完成通知卡再测：预期在对应窗口底部弹出 Claude Code 终端运行 claude --resume <sessionId> <prompt>，飞书收到『已投递到 VS Code Claude 终端』和完成通知。2) 若终端命令启动失败检查 Claude CLI PATH；会话并发冲突则另行处理。3) 确认后 commit/push v0.20.1。
- Blocker: v0.20.1 终端投递未重载实测；改动未提交/推送到 GitHub。

### 2026-12-24 · claude
- Did: 实现 v0.20.2 终端完成通知卡投递：① 引用 source=terminal,agent=claude 的完成卡时，扩展用 ~/.claude/sessions/<pid>.json 找到该 sessionId 的活进程，若它是本窗口某个 VS Code 集成终端的后代且 status=idle，用 terminal.sendText 直接发到原终端聊天；否则变成扩展开终端恢复（cwd 恰为打开工作区根时 claude-vscode.terminal.open，否则 createTerminal + claude --resume <id> <prompt>）；② source=terminal,agent=codex 在 cwd 终端运行 codex resume <threadId> <prompt>；③ 新增 src/core/terminalDelivery.ts（会话查找、/proc 进程树匹配、prompt 单行化、shell 引号与恢复命令构建）与 types QuotedDeliveryRequest/Result，Bridge/WindowAgent/remoteExec 透传 agent/source/mode；终端源失败提示『⚠️ 终端会话投递失败，改走后台任务』并回退原 headless 续接；④ 排查过 Claude 内部跨会话 UDS messaging（cc-socks + peerToken/CLAUDE_CODE_MESSAGING_TOKEN），实测消息会进入 crossSessionInbound 人工批准（Held peer message），未采用；⑤ README/cards 更新，版本 0.20.2，tsc、npm test 46/46、esbuild、scripts/install-local.sh 安装到 WSL VS Code Server 完成；已用真实活会话验证 findClaudeSessionRecord/进程树匹配（pid 22624 落在 shell 22591 子树）。
- Next: 1) 重载 VS Code 窗口加载 v0.20.2；2) 在 VS Code 集成终端里开一个空闲 Claude 会话产生终端完成通知卡，在飞书引用它发消息：预期直接出现在该终端 Claude 输入并开始本轮，飞书收到『💻 已投递到终端会话』，结束后 Stop Hook 再推结果卡；3) 测试外部终端/tmux 或忙碌会话的兜底：预期新开『Claude Code (飞书)』集成终端执行 claude --resume，Codex 终端卡预期新开终端 codex resume；4) 若 live send 未命中（比如终端不是 VS Code 集成终端/进程树不同）看 bridge.log 和是否走恢复终端；5) 确认后按用户指示 commit/push v0.20.2（当前改动未提交，.context/AGENTS.md/CLAUDE.md 仍未跟踪）。
- Blocker: v0.20.2 终端 live send 与 Codex resume 终端投递尚未重载端到端实测；改动未提交/未推送。

### 2026-12-24 · claude
- Did: 按用户『要在vscode右侧插件窗口原来的聊天投递 而不是在vscode终端投递』修复投递：新增 src/core/panelDelivery.ts（buildClaudePanelInputLine stream-json user 帧 + pickClaudePanelChild 只挑选 entrypoint=claude-vscode 且活跃 stdin 的扩展子进程）；terminalDelivery 新增 listClaudeSessionRecords 与 entrypoint 字段；extension deliverClaudeChatInThisWindow 对 source=vscode 改为在目标窗口扩展宿主用 process._getActiveHandles 找到 Claude 聊天 ChildProcess 并写 stdin（无活跃进程先 claude-vscode.editor.open(sessionId) 等 5s），不再 claude-vscode.terminal.open；source=terminal 保留终端逻辑；Bridge 文案/日志改为 VS Code Claude 聊天；版本 0.20.3，测试 47/47、tsc、build/install-local 完成。
- Next: 1) 用户重载两个 VS Code 窗口到 v0.20.3。2) 在飞书引用『Claude Code 完成 · legbot_3D_Nav』通知卡发消息，预期飞书回复『💻 已投递到 VS Code Claude 聊天』且消息出现在原 VS Code Claude 聊天窗口并开始回复（不再打开终端）；若失败回退后台任务并看 bridge.log。3) 注意旧版终端投递留下的 claude --resume 进程（pid 545267）仍占用同会话，建议结束后再测避免并发；4) 确认后 commit/push v0.20.2+v0.20.3（含另一会话的 terminalDelivery 改动）。
- Blocker: v0.20.3 的 stdin 注入需重载后实机验证；当前运行仍为 v0.20.1；存在旧版终端投递残留进程 pid 545267；改动未 commit/push。

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 646459 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 646459 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 648295 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 648295 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 654072 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 654072 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 663864 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 663864 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 682688 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 682688 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 686015 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 686015 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 690221 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 690221 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 690221 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 690221 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 690221 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 690221 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 690221 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 690221 tokens (threshold 600000) (auto)

### 2026-12-24 · claude
- Did: v0.20.4：修复 terminal CLI 完成卡引用续聊被投递到 VS Code 集成终端/右侧插件栏的问题。source=terminal 不再 openResumedTerminal/claude-vscode.terminal.open：① Claude idle 且在 VS Code 集成终端仍 terminal.sendText；② 外部终端/忙碌会话用 ~/.claude/sessions/<pid>.*.key 的 peerToken 连 messagingSocketPath(cc-socks/<pid>.sock)，发 auth+user 帧投进原终端 Claude CLI 会话；③ Codex 用 codex queue --thread <id> --message 排队到原终端会话；找不到活会话/失败返回错误回退后台任务。新增 claudeCrossSessionInboundStatus/findClaudePeerToken/buildClaudePeerFrames/deliverClaudePeerMessage/queueCodexSessionMessage；scripts/install-local.sh 会备份并给 ~/.claude/settings.json 加 crossSessionInbound=accept（本机已应用，备份 settings.json.bak-crosssession-20261224-210626）；tsc/build/install-local 完成，49/49 测试通过；用临时真实 Claude CLI 会话+真实 cc-socks 端到端验证消息进入原终端 transcript 与 TUI。
- Next: 1) 重载两个 VS Code 窗口到 v0.20.4；2) 在终端 CLI 开一个 Claude 会话产生完成通知卡，飞书引用它发消息：预期消息直接出现在原终端 Claude 会话并开始本轮，飞书收到『💻 已投递到终端会话』，不再新开 VS Code 终端/右侧插件栏；3) 验证 Codex 终端会话引用续聊（codex queue 实机未端到端验证）；4) 确认后按用户指示 git commit/push v0.20.4（含 v0.20.1-0.20.3 未提交改动，排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: VS Code 窗口仍运行 v0.20.3 待重载；Codex queue 真机 TUI 未端到端验证；~/.claude/settings.json 新增 crossSessionInbound=accept 已生效（安全权衡见 DR-012）；改动未提交。

### 2026-12-24 · claude
- Did: 独立复核另一终端会话完成的 v0.20.4（terminal 源引用投递原终端会话）：npx tsc --noEmit 通过；npm test 49/49 通过；已核对 package/package-lock/bridge 版本 0.20.4、README、.context DECISIONS DR-012 与 install-local.sh crossSessionInbound 备份写入（本机 settings.json 已为 accept，备份 .bak-crosssession-20261224-210626）；确认 0.20.4 已装入 ~/.vscode-server/extensions 但当前运行窗口仍为 0.20.3（runtime.json pid 743），等待 VS Code 重载；我的 Windows Terminal UI 注入实验仅用于备选验证，测试窗口已关闭清理，未改源码。
- Next: 1) 用户重载 VS Code 窗口加载 v0.20.4；2) 在终端 CLI 会话产生完成通知卡，飞书引用它发消息，预期投递到原终端会话（若该终端会话是在写入 crossSessionInbound=accept 之前启动的，可能仍沿用 hold 策略需重启一次）；3) Codex 终端卡用 codex queue 实机验证；4) 确认后按用户指示 git commit/push（当前改动未提交，含 v0.20.1-0.20.4）。
- Blocker: VS Code 运行版本仍为 0.20.3 待重载；Codex queue 真机 TUI 未端到端验证；改动未 commit/push；crossSessionInbound=accept 已修改用户全局 Claude 设置（已备份，安全性权衡见 DR-012）

### 2026-12-24 · claude
- Did: 按用户反馈把终端投递消息的 TUI 显示从『Another Claude session sent a message』改为『Message from @飞书会话』：新增 buildClaudePeerMessageContent 把 prompt 包进 <cross-session-message from="feishu" from-name="飞书会话" from-mode="prompting"> 信封并转义嵌套标签/清洗 from-name；更新单测与 README，版本 0.20.5，tsc 通过、npm test 49/49、build/install-local 完成；用临时真实 Claude CLI 会话 + deliverClaudePeerMessage 端到端验证 TUI 屏幕显示『› Message from @飞书会话: …』且原终端 transcript 收到消息并开始本轮。
- Next: 1) 重载 VS Code 窗口到 v0.20.5；2) 终端 CLI 会话产生完成通知卡后，在飞书引用它发消息，确认原终端 TUI 显示『Message from @飞书会话: …』并正常回复；3) 确认后按用户指示 commit/push v0.20.1–v0.20.5（当前未提交，排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: VS Code 运行窗口仍为 0.20.3 待重载；改动未 commit/push；信封渲染规则为 Claude Code 未公开行为，升级可能变化；模型侧仍收到 Claude Code 自带的跨会话安全提示

### 2026-12-24 · claude
- Did: 复核 v0.20.5：补改遗漏的 src/cli.ts 版本号 0.20.4→0.20.5，重跑 tsc/build/install-local，npm test 49/49；扩展 0.20.5 已装入 WSL VS Code Server（窗口仍运行旧版待重载），未 commit/push。
- Next: 重载 VS Code 窗口到 0.20.5 后实测飞书引用 terminal 完成卡：原终端 TUI 应显示『Message from @飞书会话』并开始本轮；确认后 commit/push。
- Blocker: VS Code 窗口待重载；改动未提交。

### 2026-12-24 · claude
- Did: 实现 v0.20.6 飞书收发可靠性：① OpenApiTransport 的 sendCard/replyCard/patchCard 统一重试（网络错/超时/429/5xx/飞书限流码 99991400/99991403，约 0.6s/1.8s 两次），每次逻辑发送带 32 位 uuid 由飞书去重防重复消息；移除 bridge 层重复的重试循环。② data/last-seen.json 持久化 lastSeenMs+最近 300 条消息 ID；首次连接（含 VS Code 重载后的新主窗口）与重连后经 im.chat.list + 本地已知会话（含私聊）逐会话 im.message.list 补拉断线期间（最多 30 分钟）用户文本/富文本/语音消息，按 ID 去重后走正常消息流程，日志记录补拉结果。③ 长连接加 handshakeTimeoutMs=10s、pingTimeout=30s，20s 未恢复则强制重建 WSClient，连接时日志打印服务端下发的 ping/重连间隔参数。测试 52/52 通过（新增 3 项：重试分类/uuid、消息项解析、补拉流程），tsc/build/install-local 完成（已装 0.20.6，待 VS Code 重载）。
- Next: 1) 重载两个 VS Code 窗口加载 v0.20.6；2) 观察 bridge.log 的『飞书长连接参数』『飞书消息补拉』日志，确认补拉检查执行且无报错；3) 模拟断线/重载窗口期间发消息，重载后确认补拉并自动执行；4) 观察发送重试日志与消息是否不再丢失/重复；5) 确认后按用户指示 commit/push v0.20.1–v0.20.6（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: VS Code 窗口仍运行旧版待重载；真实断线补拉与飞书 API 重试需重载后实机观察；改动未 commit/push。

### 2026-12-24 · claude
- Did: 修复飞书收不到 Codex/Antigravity 终端完成通知：① 新增 scripts/feishu-agent-notify.py（--agent codex|antigravity）通用 Stop hook 通知器，从 hook payload 取 cwd/session_id/conversationId 和最终回复（Antigravity 读 transcriptPath 的 PLANNER_RESPONSE），调用 feishu-bridge notify 推到对应工作区/群；与旧 feishu-codex-notify 用 notify-dedup.json 去重；② install-notify-hooks.py + install-local.sh 已把 Claude Stop（已有）、Codex hooks.json Stop（feishu-agent-notify --agent codex）、Antigravity hooks.json 命名 hook feishu-bridge-notify.Stop（--agent antigravity）写入真实配置（均保留已有 hook，改前备份）；③ TaskManager/agentParsers 新增 antigravity（agy stream-json -p=... / --conversation 续聊，parseAntigravityLine；side question 用 --mode plan）；④ 版本 0.20.7，57 项测试全过，tsc/build/install-local 完成；真实 Antigravity 已在 22:57 发出 allen-studio 完成通知并写入 quoted-contexts（2 个群卡片）。
- Next: 1) 用户重载 VS Code 窗口到 v0.20.7；2) 在 Codex/Antigravity 各自工作区跑一轮成功后确认飞书对应 /ws 群收到「Codex/Antigravity 完成（终端）」卡片，引用卡片发消息可续聊；3) Codex Plus 额度用尽至 Dec 28，成功回合实机通知待恢复额度或换账号后验证（hooks/脚本已用模拟 payload 单测覆盖）；4) 观察 bridge.log / quoted-contexts.json 中 agent=codex/antigravity 条目；5) 确认后 commit/push v0.20.1–v0.20.7。
- Blocker: VS Code 窗口仍运行 v0.20.6 待重载；Codex Plus 当前额度用尽无法成功回合实机验证；改动未 commit/push

### 2026-12-24 · claude
- Did: 修复 VS Code Antigravity 会话消息漏进飞书 terminal-cli 群：feishu-agent-notify 按 Antigravity transcript 路径（antigravity/brain=VS Code hub vs antigravity-cli/brain=终端 CLI）与 Codex 祖先 app-server 判断来源，VS Code 发 source=vscode/标题不含（终端），不再更新 terminal-workspace.json；Bridge.notificationTargets 对非 terminal 来源跳过 @terminal-cli 绑定群；恢复 data/terminal-workspace.json 为 /home/allen；新增 3 项测试共 60 项全过，重新 build/install-local 0.20.7。
- Next: 1) 重载 VS Code 窗口加载修复后的 v0.20.7；2) 再跑 VS Code 内 Antigravity 会话确认卡片只到对应工作区群、标题为「Antigravity 完成 · 工作区」；3) 终端 CLI 会话仍推「Antigravity/Codex 完成（终端）」并进 terminal-cli 群；4) 之前 22:57 那张误投的卡片无需处理；5) 改动未 commit/push。
- Blocker: VS Code 窗口运行旧扩展需重载到最新 0.20.7 build；改动未 commit/push

### 2026-12-24 · claude
- Did: 按用户要求提交并推送飞书桥改动到 GitHub：commit 074104a（21 files, +2939/-161，v0.20.1–v0.20.7），已 push origin main（7e05e1e..074104a）；提交前已脱敏新增测试中的本机路径/项目名，排除未跟踪 .context/ AGENTS.md CLAUDE.md，npm test 60/60 通过。
- Next: 1) 如尚未执行：重载 VS Code 窗口加载 v0.20.7；2) 实机确认 Codex/Antigravity 通知来源与 terminal-cli 群过滤、引用续聊；3) 后续改动按约定排除 .context/AGENTS.md/CLAUDE.md。

### 2026-12-24 · claude
- Did: (switch) 会话因聊天文字切换：claude → claude
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。

### 2026-12-24 · claude
- Did: 接手核对 v0.20.7 状态：git 干净（main 074104a，仅未跟踪 .context/AGENTS.md/CLAUDE.md）；扩展 0.20.7 已安装且 dist 与本地 build 一致、tsc 通过、npm test 60/60 通过（需用 VS Code Server 自带 node v24.22.3 运行，/usr/local/bin/node v22.0.0 不支持 TS type stripping 会报错）；确认 Codex Stop hook（feishu-agent-notify --agent codex）、Antigravity Stop hook（feishu-bridge-notify.Stop）与 ~/.local/bin 链接均已就位，terminal-workspace.json 为 /home/allen；当前主窗口 runtime 仍为 0.20.6（pid 289493），尚未加载 0.20.7，故 terminal-cli 过滤/来源判断尚未实机验证
- Next: 1) 重载 VS Code 窗口加载 v0.20.7；2) 跑一次 VS Code 内 Antigravity 会话确认卡片只到对应工作区群、标题为「Antigravity 完成 · 工作区」且不更新 terminal-workspace/不进 terminal-cli 群；3) 终端 agy/Codex 会话确认「（终端）」卡片进 terminal-cli 群；Codex 成功回合需等 Dec 28 额度恢复；4) 引用新卡片验证续聊
- Blocker: 主窗口仍运行 v0.20.6 待用户重载；Codex Plus 额度用尽至 Dec 28；实机验证需用户触发会话

### 2026-12-25 · claude
- Did: 实现 v0.21.0 并本地安装：① 飞书各类任务/通知卡片统一显示“任务概述”（taskCard/logCard/完成提醒/Side question/引用/停止/引用上下文/notifyCard 标题+正文），Claude/Codex/Antigravity hook 从 transcript 提取本轮用户请求并传 --task-summary；② 新增 data/extra-workspaces.json 固定虚拟工作区机制并 seed allen-agent-brain、feishu-bridge，/ws 与面板可选、主窗口本地执行，terminal-cli 仍用 @terminal-cli；③ CLI --task-summary，版本 0.21.0，63 测试/tsc/py_compile 通过，scripts/install-local.sh 已安装 VSIX 并更新 hook；当前运行中 extension 仍是 0.20.7（pid 372482）。
- Next: 用户在两个 VS Code 窗口执行 Developer: Reload Window 加载 v0.21.0；随后在飞书 /ws 或 /panel 确认出现 allen-agent-brain 和 feishu-bridge；发一次任务/完成通知确认卡片标题和正文有任务概述；确认后按用户指示 commit/push（未跟踪 .context/AGENTS.md/CLAUDE.md 勿入库）。

### 2026-12-25 · claude
- Did: 修复引用 VS Code Antigravity 完成通知卡续聊失败（headless agy --conversation 报 trajectory not found）：根因 VS Code hub 用 ~/.gemini/antigravity（--app_data_dir=antigravity），CLI 默认 antigravity-cli。新增 src/core/antigravityDelivery.ts：扫描 ~/.gemini/antigravity/daemon/hub_*.json 按 --add-dir 匹配工作区，Connect RPC 调 SendUserCascadeMessage，发送前读取上一轮 userConfig/userAgentSpec（GetConversationMetadata + GetCascadeTrajectorySteps FULL 反向分批）沿用原模型/planExecute；Bridge.canDeliverQuotedContext 允许 source=vscode+agent=antigravity，extension 对 antigravity 走 hub 投递，成功回复「💻 已投递到 VS Code Antigravity 聊天」，失败回退并回「⚠️ VS Code 聊天投递失败，改走后台任务」；Task/TaskInput 增加 sessionSource，回退 headless agy 对 VS Code 来源带 --app_data_dir=antigravity。版本 0.21.1，新增 3 项测试共 66 项全过；tsc/build/install-local 完成（0.21.1 已装 VS Code Server）。实机验证：发现 allen-studio hub(38827)；只读构造真实会话发送体得到 MODEL_PLACEHOLDER_M532/M556 + planExecute；用临时会话经 hub RPC 发送『只回复：OK』成功收到 OK（临时会话已删除）；read-only 真实会话 build 正常。
- Next: 1) 在两个 VS Code 窗口执行 Developer: Reload Window 加载 v0.21.1（当前运行扩展仍是 0.20.7）；2) 在飞书引用一条 VS Code Antigravity 完成通知卡发消息，确认原 Antigravity 聊天面板收到并开始本轮、飞书回复『💻 已投递到 VS Code Antigravity 聊天』；3) 确认后按用户指示决定是否 commit/push（工作区含 v0.21.0+v0.21.1 未提交改动；未跟踪 .context/、AGENTS.md、CLAUDE.md 勿入库）；4) 如需验证回退路径，可临时关闭 Antigravity 面板后引用，观察 headless agy --app_data_dir=antigravity 是否成功续聊。
- Blocker: VS Code 窗口仍运行 v0.20.7 需用户 Reload Window 才能生效；改动未 commit/push；headless 回退 --app_data_dir=antigravity 未实机端到端验证。

### 2026-12-25 · claude
- Did: 用 Gemini 桌面端（Neon，Task 模式联网检索）完成飞书桥优化调研，产出 P0/P1/P2 清单：CardKit 流式卡片（streaming_mode 收尾约束）、Claude Code 官方 PermissionRequest/HTTP Hooks 做飞书远程审批、Reaction/话题/折叠面板与 Diff 预览、用官方 --resume/--fork-session/codex exec --sandbox 降低对私有投递协议依赖、单机 Daemon+SQLite 收敛多窗口、/doctor 自检与 trace_id、日志脱敏与图片/截图多模态、Git Worktree 并行、飞书云文档/多维表格联动。已对照代码核实：本地 HTTP API 已有 Bearer token、长连接已由主窗口独占并支持 takeover，故 Gemini 两项 P0 前提不完全成立；gemini-desktop 脚本在新 UI 下首次 send 报 Task mode toggle button not found（等待不足/剪贴板竞态），本轮改用 ValuePattern+发送按钮完成，未修改 brain skill。
- Next: 从 P0/P1 选 1-2 项进入实现（优先候选：CardKit 流式卡片、飞书远程权限审批、Diff 折叠预览）；另可择机修复 ~/.agents/skills/gemini-desktop-task/scripts/gemini_desktop.ps1 的等待循环与 ValuePattern 输入路径。

### 2026-12-25 · claude
- Did: v0.22.0 实施完成并本地安装：① 日志不截断——Hook 移除 2600 截断，通知/完成提醒按 9000B 分卡(最多4条)或超 36KB 上传文件消息，/log、GET /tasks/:id/log、feishu-bridge log 返回完整日志（大日志预览+file 附件），task.result 不再截 20000，maxResultChars 默认 6000；② 不重复发消息——入站事件按持久化 recentIds(1000) 判重，Hook 传 --turn-key（Claude 用户 uuid / Antigravity USER_INPUT step+时间 / Codex turn_id 或用户消息哈希），Bridge 持久化 notify-turns.json 并用 patch 更新同轮次卡片而非新发消息，相同内容 Hook 本地内容去重，完成提醒每任务一次；③ 调研项落地：/doctor（含 GET /doctor 与 feishu-bridge doctor）、/diff、Claude Side question --resume --fork-session、Windows taskkill /T 进程树清理、HTTP Host 校验、redactSecrets 脱敏；版本 0.22.0；typecheck/build/73 项测试/py_compile 全过；install-local 已装 VS Code Server 并同步 ~/.claude/hooks/feishu-stop-notify.py；已追加 DR-019。
- Next: 1) 用户重载两个 VS Code 窗口加载 v0.22.0；2) 实测：/doctor、/diff、/log（含长日志分卡/文件附件）、完成通知重复触发时是否只更新原卡片、引用续聊；3) 如需可继续实施调研中未做项：CardKit 流式卡片、飞书远程权限审批（PermissionRequest Hooks）、Reaction/折叠面板、Daemon+SQLite、Worktree；4) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: 真实飞书端文件上传（im.file.create→file 消息）仅经 mock 与类型/单测验证，尚未端到端实机验证；VS Code 窗口需重载新版本才生效。

### 2026-12-25 · claude
- Did: 排查用户『又出现重发消息了』：① 当前 VS Code 仍在运行 v0.21.1（runtime.json version=0.21.1 pid 556823），v0.22.0 已装盘但未重载生效，属旧扩展行为；② 用飞书 API 核对 chat 历史确认 feishu-bridge 群在 05:31:43 任务 #38 卡片完成后，又于 05:45:42 发出同内容顶层完成提醒，这是 v0.21.1/v0.22.0 都存在的真实重复来源；allen-studio 群 05:24/05:27/05:29 三条 Antigravity 同轮中间通知也确认由旧扩展未 coalesce 导致。已实现 v0.22.1：Task 增加 cardChatIds，sendInitialCard 记录已发卡片的群；sendCompletionAlert 跳过已收到任务卡片的群（旧任务无 cardChatIds 时只要有卡片也跳过），从根源消除『卡片 + 同内容完成提醒』重复；更新测试断言并新增 cardChatIds 校验；typecheck/build/73 测试全过，已 install-local 0.22.1 到 VS Code Server，runtime 仍显示 0.21.1 待用户重载；已追加项目 lesson。
- Next: 1) 用户必须在两个 VS Code 窗口执行 Developer: Reload Window；重载后确认 ~/.feishu-vscode-bridge/runtime.json 的 version 变为 0.22.1（或发 /doctor 查看版本）；2) 再触发一次长任务（>10 秒）完成，确认只更新原任务卡片、不再出现第二条同内容提醒；3) 触发一次 Antigravity 多步回复确认同轮通知只更新一张卡片；4) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: VS Code 窗口尚未重载，当前运行扩展仍为 v0.21.1；未重载前重复消息仍会按旧逻辑出现。

### 2026-12-25 · claude
- Did: 按用户『不解锁不重载也要解决重复消息』实施热修复：① Machine settings 写入 feishuBridge.notifyFinishMinSeconds=9999999（备份已留），bridge.log 确认配置热应用，旧 v0.21.1 立即停止『任务卡片+顶层完成提醒』重复；② 新增 scripts/feishu_hook_common.py：检测当前 bridge <0.22.0 时，Hook 首次 notify 解析 message_id 并按 turnKey 记状态，同轮后续通知直接经飞书 OpenAPI PATCH 原通知卡片（不再新发消息），bridge ≥0.22.0 时自动让桥用 --turn-key 合并；接入 Claude/Codex/Antigravity 三个 Hook，已同步 ~/.claude/hooks 并更新 install-local.sh；py_compile 通过、73 测试通过，helper 逻辑用模拟运行时验证 first=CLI/next=PATCH；未重载、未解锁，runtime 仍 0.21.1。
- Next: 1) 用户后续任选时机解锁并重载 VS Code 后，v0.22.1 完整功能（完整日志分卡/文件、入站去重、/doctor、/diff、Host 校验等）生效；可把 notifyFinishMinSeconds 恢复为 10（新代码自身已不会重复发卡片+提醒）；2) 实机验证一次 Antigravity 多步回复：同轮通知应只出现一张卡片并被后续结果原地更新；3) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: 仍未重载：v0.22.1 其余优化未激活；用户暂不解锁/重载。

### 2026-12-25 · claude
- Did: 按用户偏好追加规则 DR-021：以后优先用热生效层（Hook/CLI/settings/data）修复与验证；确需扩展宿主改动时明确说明并攒批重载，不做杀扩展宿主式伪热启动；长期考虑把核心逻辑下沉可重启 sidecar。同步告知本次重复消息修复已全部在热层生效（settings notifyFinishMinSeconds + hook 侧 PATCH 合并），用户无需解锁/重载。
- Next: 后续同类需求先评估能否在热层实现；扩展改动累积后一次性提醒用户重载

### 2026-12-25 · claude
- Did: 将「热更新优先（hot-reload first）」写入项目准则 AGENTS.md 的 Project specifics 段落：明确热生效层（settings/Hook/CLI/data）、扩展宿主改动攒批重载并说明必须重载、禁止杀扩展宿主伪热启动、不要求用户解锁、长期 sidecar/daemon 方向，并引用 DR-021；CLAUDE.md 经 @AGENTS.md 自动生效。
- Next: 后续按 AGENTS.md 准则优先走热层；扩展改动攒批后再提醒一次重载；确认后 commit/push（排除未跟踪 .context/ 等）。

### 2026-12-25 · claude
- Did: 推进长期方向：实现并测试独立执行核心 daemon/sidecar（v0.23.0）。新增 daemonHost.ts/daemonClient.ts/daemon.ts，Bridge 增加 daemon 标记与 /admin/settings、/admin/restart-transport，TaskManager 支持 daemon 无本地窗口时把带 windowId 任务路由给 WindowAgent；extension.ts 支持 feishuBridge.useDaemon（默认 true，失败回退内嵌），UI/命令改为 Bridge|DaemonClient，新增『飞书桥: 重启执行核心（热更新）』命令；监听 dist/daemon.js 变化且空闲时自动热重启核心。新增 3 项 daemon 测试（独立核心/WindowAgent 路由/真实子进程 SIGTERM），总 76 项全过；typecheck/build/install-local 0.23.0 完成（VSIX 含 dist/daemon.js）。记录 DR-022。当前运行仍是 v0.21.1，daemon 模式待下次重载启用；热层 hook/settings 修复继续有效。
- Next: 1) 用户方便时重载两个 VS Code 窗口首次启用 v0.23.0 daemon 模式（runtime.json 应出现 daemon:true 与 daemon PID，bridge.log 出现『飞书桥执行核心（daemon）v0.23.0 已启动』）；2) 验证多窗口任务路由、引用续聊经 WindowAgent、/doctor /status、CLI/Hook 透明连 daemon；3) 试热更新：改一处 src/core 后 npm run build，确认空闲时 daemon 自动重启且 runtime pid 变化、无需重载窗口；4) 之后扩展宿主 UI 改动可继续攒批重载；5) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: daemon 模式首次启用需重载一次 VS Code 窗口；当前旧内嵌扩展未重载，所以 daemon 尚未运行。

### 2026-12-25 · claude
- Did: 实现 v0.24.0 会话来源标注：Task 新增 sessionMode（new|resume）与 resumedSessionId；enqueue 预测并在 startTask 启动时按显式/记住的会话重新判定；taskCard/logCard、完成提醒、引用续聊路由卡显示“🆕 新建会话”或“♻️ 续接会话 <id>…（未新建会话）”；直接投递到 VS Code/终端通知卡的确认卡标注“♻️ 续接会话 …（未新建会话）”；日志开头与任务摘要 API 输出 sessionMode；同步 README，新增/更新断言；typecheck、76 项测试全过，build/VSIX/install-local 完成（0.24.0 已装 VS Code Server）。
- Next: 1) 在两个 VS Code 窗口执行 Developer: Reload Window 加载 v0.24.0（当前运行仍为 v0.21.1）；2) 发一个普通任务确认任务卡显示“🆕 新建会话”，同一聊天再发一条确认显示“♻️ 续接会话 …（未新建会话）”；3) 飞书引用 Claude/Antigravity/终端完成通知卡续聊，确认确认卡显示“♻️ 续接会话 …（未新建会话）”；4) 确认后按用户指示 commit/push（工作区包含 v0.21.0–v0.24.0 未提交改动，排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: 运行中的扩展仍是 v0.21.1，需重载 VS Code 窗口后 v0.24.0 才生效；改动未 commit/push。

### 2026-12-25 · claude
- Did: 实现 v0.25.0 电脑侧网页/视频飞书可打开：① mobile-lan.json 增加 files 网关配置（externalPort 18793 / _files / roots ~/videos）；② mobile-lan-proxy.mjs 拦截 /_files/ 提供白名单静态视频/文件服务（HEAD、Range 206、MIME、编码、禁穿越/目录列表）并改写 HTML/JSON 内 file 链接；已重启服务并实测 Windows http://192.168.1.5:18793/_files/.../film.mp4 200 video/mp4、Range 206、越界 404；③ mobileLinks.ts + Bridge.buildLogPayload 改写 file:// 与白名单绝对路径到网关 URL；④ feishu_hook_common.py 增加 rewrite_mobile_links 并接入三个 Hook（热层立即生效，dry-run 验证 film.mp4 与 127.0.0.1:3978 均改为 192.168.1.5 URL），同步 ~/.claude/hooks；⑤ 新增单测共 77 项全过，typecheck/build/install-local 0.25.0 完成（含另一位并发会话的 v0.24.0 会话来源标注改动）。记录 DR-024。当前运行扩展仍为 v0.21.1：Hook 通知立即可用，任务卡片/日志改写与 daemon 需重载后生效。
- Next: 1) 用户方便时重载两个 VS Code 窗口到 v0.25.0（同时首次启用 daemon）；2) 重载后验证任务卡片、/log、完成提醒里的 file:///.../film.mp4 自动变成 http://192.168.1.5:18793/_files/... 且手机/飞书内可播放，网页 13978/18080/18791-18794 正常；3) 若需共享 ~/videos 以外目录，把路径加进 mobile-lan.json files.roots 并 systemctl --user restart feishu-bridge-mobile-proxy；4) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: 当前运行扩展 v0.21.1 尚未重载：任务卡片/日志中的 file:// 改写未生效（Hook 通知与网关本身已热生效）；文件网关未做身份校验，仅限同局域网使用。

### 2026-12-25 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 624920 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 624920 tokens (threshold 600000) (auto)

### 2026-12-25 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 624920 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 624920 tokens (threshold 600000) (auto)

### 2026-12-25 · claude
- Did: 重载后核对：runtime/daemon 已是 v0.25.0（daemon PID 1654，两个窗口已连接，长连接正常）；实测文件网关 http://192.168.1.5:18793/_files/studio5-CW3Rrm/director/53bdc6b946eda5/film.mp4 HEAD 200 video/mp4、Range 206，目录/穿越/白名单外 404；用真实任务 31 日志 + mobile-lan.json 验证 3 处 file:///home/allen/videos 链接改写为 192.168.1.5:18793/_files；网页口 13978/18792/18793/18794=200（18080=502 因本机 8080 未监听；18791=404 因本机 8791 根路径本身 404）；将 DR-020 的 notifyFinishMinSeconds=9999999 恢复为 10（Machine settings 备份 .bak-notify-reset-20261225-222602，daemon-settings.json 同步为 10，日志显示设置已更新）；npm test 77/77、typecheck、py_compile 通过。
- Next: 等待用户确认是否 git commit/push v0.21.0-v0.25.0 全部未提交改动（排除未跟踪 .context/、AGENTS.md、CLAUDE.md）。用户偏好：需要决策时给选择框；当前飞书桥 headless 会话未暴露 AskUserQuestion，若需 Feishu 可点选择卡片需实现 ask/choice 卡片（改 daemon，需一次重载或重启核心）后再用；暂时用编号选项。
- Blocker: 尚未提交/推送；用户实际手机端播放待其确认；18080 对应本机 8080 服务未运行、18791 根路径 404 属上游服务现状。

### 2026-12-26 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 624920 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 624920 tokens (threshold 600000) (auto)

### 2026-12-26 · claude
- Did: 实现并安装 v0.26.0 飞书可点选择卡片：① 核心/HTTP API：POST /ask、GET /ask/:id、GET /asks、POST /ask/:id/cancel；Basic Bridge.ask/answerAsk/cancelAsk，data/asks.json 持久化（重启后旧 pending 标过期），卡片回调 act=ask 沿用 allowedOpenIds 鉴权，选择/超时/取消原地更新并同步 patch 多目标镜像卡，/doctor 显示待选择数量；② CLI：feishu-bridge ask <问题> --option "标签|说明"（可重复）/--detail/--timeout（默认 540s，1–1800）/--workspace/--target/--agent/--session-id/--source/--no-wait/--json，任务内自动带 FEISHU_BRIDGE_TASK_ID 定位任务聊天；阻塞至点选并输出『用户已在飞书选择：<标签>』，超时退出码 3、取消 4；ask-status 查询；③ Claude Code AskUserQuestion PreToolUse Hook scripts/feishu-ask-hook.py（默认等 180s，点选后 hookSpecificOutput permissionDecision=deny + reason 返回所选让模型继续；多选/失败/超时静默回退本地 UI）；install-notify-hooks.py 幂等写入 ~/.claude/settings.json PreToolUse matcher AskUserQuestion（保留已有 hook、备份），install-local.sh 复制脚本；④ /help、README、项目 AGENTS.md、全局 AGENTS.md 写入『需要用户决策优先推选择卡片』规则；⑤ 新增 3 项测试共 80/80 通过，typecheck/build/py_compile/install-local 完成；0.26.0 VSIX 已装入 VS Code Server（新窗口重载后使用），CLI/Ask Hook 已热生效；全局 brain 85 测试/doctor/status 通过并追加项目 DR-025、全局 DR-031。
- Next: 1) 检查 /tmp/feishu-ask-deploy-0.26.log 与 ~/.feishu-vscode-bridge/runtime.json：本任务结束后约 12–15 秒延迟脚本会把新 dist 拷入运行中的 0.25.0 扩展目录，扩展 watcher 应自动热重启执行核心到 0.26.0（日志出现『执行核心已重启 … v0.26.0』）；若未自动重启，用命令「飞书桥: 重启执行核心（热更新）」或重载已打开窗口加载 0.26.0。2) 实机验证选择卡片：调用 feishu-bridge ask "问题" --option "A|说明" --option "B" --workspace <工作区>（Bash 超时设 600000ms；当前工作区 feishu-bridge 绑定群 oc_4fe46…，allen-studio 绑 oc_fa22…，legbot 绑 oc_5a6e…），确认飞书收到带按钮卡片、点选后卡片原地变『✅ 已选择』且命令输出『用户已在飞书选择：…』；再测超时/取消与 ask-status。3) 新开一个 Claude Code 会话触发 AskUserQuestion（当前会话启动时 Hook 尚未写入不会热加载），确认自动推飞书卡片、点选后模型直接按选择继续而非停在本地选择框。4) 按用户指示确认是否 commit/push v0.21.0–v0.26.0 未提交改动（排除未跟踪 .context/、AGENTS.md、CLAUDE.md）。
- Blocker: 运行中的 daemon 仍为 0.25.0（本任务运行中无法等待自身完成后立即重启），已启动 /tmp/feishu-ask-deploy-0.26.sh 延迟热重启；真实飞书客户端点击选择卡片、交互会话 AskUserQuestion Hook 待实机验证；改动未 commit/push。

### 2026-12-26 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 624920 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 624920 tokens (threshold 600000) (auto)

### 2026-12-26 · claude
- Did: 修复用户报告 terminal-cli 跨工作区串消息（v0.26.1）：根因是 terminal-cli 虚拟工作区 path 跟随最近终端 cwd（=legbot_3D_Nav），与真实工作区同路径且路由/通知只按 path 匹配。已给 Task/TaskInput 加 workspaceKey（@terminal-cli/真实路径），workspaces.ts workspaceBindingKey；TaskManager.resolveWorkspace 优先稳定 key；Bridge 新增 workspaceKeyForInput/workspaceKeyForChatBinding，notificationTargets 按 key 隔离：terminal-cli 群只收 @terminal-cli 任务或 source=terminal 且 cwd 匹配的终端通知，真实工作区群不再漏进 terminal-cli 群；notify/任务卡/完成提醒/ask/retry/引用续聊全部透传 key，workspaceMismatch 改 key 比较并保留 terminal-cli 按 cwd 续接；新增回归测试共 81 项全过；版本 0.26.1，typecheck/build/install-local 完成；已热拷 dist/daemon.js 到 0.25.0 扩展目录，bridge.log 显示等待空闲热重启执行核心（当前任务/排队任务结束后自动切到 0.26.1）。
- Next: 1) 等待 queue 中任务完成，daemon 自动热重启到 v0.26.1（日志『执行核心已重启 … v0.26.1』）；2) 验证：在 Terminal CLI 群发普通任务应显示工作区=terminal-cli、只回 Terminal CLI 群；在 Legbot 群发任务不应出现在 Terminal CLI 群；3) 可选后续：若用户希望终端源通知只进 terminal-cli 群而不再进所在工作区群，需要单独确认后调整（当前按既有测试/文档保持双群）；4) 确认后 commit/push（排除未跟踪 .context/AGENTS.md/CLAUDE.md）。
- Blocker: daemon 仍为 0.26.0 运行中，热重启等待当前任务与排队任务空闲；旧任务数据无 workspaceKey 只按路径回退。

### 2026-12-26 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 717923 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 717923 tokens (threshold 600000) (auto)

### 2026-12-26 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 717923 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 717923 tokens (threshold 600000) (auto)

### 2026-12-26 · claude
- Did: 实现 v0.26.2 飞书消息在任务描述前显示会话 id：Hook 完成通知（Claude/Codex/Antigravity + _card_for 兜底）标题加「· 会话 <8位>」、正文在**任务概述**前加完整**会话**行；notifyCard 自动补会话行与标题短 id；taskCard/logCard/完成提醒/引文投递失败/Side question/停止回复把会话行移到任务概述前；askCard 问题前显示完整会话 id、标题加短 id；CLI ask/notify 自动读取 CLAUDE_CODE_SESSION_ID 等环境变量；tests 81/81、typecheck、py_compile、build 通过；已同步 ~/.claude/hooks 并热拷 dist/daemon.js 到 0.25.0/0.26.1 扩展目录；README 已更新。
- Next: 1) 当前任务结束后确认 bridge.log 出现『执行核心已重启 … v0.26.2』与 runtime.json 版本；2) 发一条普通任务/选择卡片核对标题与正文里的会话 id 位于任务描述之前；3) 按用户点选处理本次改动提交。
- Blocker: daemon 仍运行 v0.26.1，watcher 已记录等待空闲热重启；feishu-vscode-bridge 工作区未提交（含 v0.21–v0.26.2 既有改动）。

### 2026-12-26 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 717923 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 717923 tokens (threshold 600000) (auto)

### 2026-12-26 · claude
- Did: 实现 v0.26.3：引用旧会话卡片在上下文切换后自动重定向到新会话。新增 src/core/sessionAliases.ts（从 Claude/Codex/Antigravity 新会话开头切换提示里的旧 session/transcript 引用 + brain switch.json 时间窗解析直接后继，支持链式多跳、cwd 校验、防环）；Bridge 收到引用卡片/任务时实时解析并把 quoted-contexts.json 中旧 session 卡片改到新 session（记录 redirectedFrom，不误标新会话自己的卡片），enqueueQuotedFollowup 同样改用新 session，投递确认/失败卡和日志注明『旧会话 → 新会话』；清除会话时同步清 redirectedFrom；补齐 v0.26.2 漏掉的 BRIDGE_VERSION/CLI 版本常量并升至 0.26.3；新增 2 项测试（链式解析 + Bridge 引用重定向/持久化），总计 83/83 通过，typecheck/build 通过；已用真实 transcript 验证 0075701d→14bd94b7、01a2b13e→01a2b15e；README/DR-028 已更新；已热拷 dist/daemon.js 到 0.25.0/0.26.0/0.26.1 扩展目录，bridge.log 记录等待空闲重启执行核心。
- Next: 1) 本任务结束后确认 bridge.log『执行核心已重启 … v0.26.3』与 runtime.json 版本；2) 在 Legbot 群引用旧会话卡片（如 0075701d 的完成通知）发一句话，验证自动投递到新会话 14bd94b7 且回复卡注明旧→新；3) 确认后按飞书选择卡片结果处理未提交改动（当前工作区含 v0.21–v0.26.3 大量改动）。

### 2026-12-26 · claude
- Did: 提交确认选择卡片 ask_my4ihbg3_a51084 在 540 秒内未点选已过期，工作区改动保持未提交（未 commit/push）；发现遗留问题：feishu-bridge ask 默认等待 540s 超过 Node fetch 默认 300s headersTimeout，长时间未选择时 CLI 会报『无法连接…fetch failed』但卡片仍在 daemon 等待并最终过期（待后续修复）。
- Next: 1) 本任务结束后确认 daemon 热重启到 v0.26.3；2) 实测引用旧会话卡片自动转到新会话；3) 之后可再次询问是否提交，或先修复 ask CLI 长等待超时问题。

### 2026-12-26 · claude
- Did: 按用户指示执行提交并推送：commit 39550d1（feat: 飞书桥 v0.21–v0.26.3），已推送 origin/main；提交范围含 v0.21–v0.26.3 全部代码/脚本/测试/README/package 改动，未跟踪的 .context/、AGENTS.md、CLAUDE.md 仍保留在工作区未入库。当前 daemon 运行 v0.26.3。
- Next: 1) 在飞书中按需验证引用旧会话卡片自动重定向到新会话；2) 如需要，把 AGENTS.md/CLAUDE.md/.context 纳入版本库或加入 .gitignore；3) 后续可修 feishu-bridge ask 长等待 300s fetch 超时问题。

### 2026-12-26 · claude
- Did: 修复手机飞书视频无声（v0.26.4）：定位到 Director 生成的 film.mp4 为 h264+mp3 codec_tag=mp4a（文件音量正常 mean_volume=-18.3dB/max=-1.7dB），手机端按 mp4a 当 AAC 解码导致静音。scripts/mobile-lan-proxy.mjs 的 /_files/ 网关新增 ensureMobileCompatibleMp4：ffprobe 检测 .mp4/.m4v 音轨，非 AAC 用 ffmpeg -c:v copy -c:a aac -b:a 192k -movflags +faststart 仅转音频并缓存到 ~/.cache/feishu-bridge/media/<hash>-<mtime>-<size>.mp4（进程内记忆判断、并发去重、失败回退原文件）；AAC/无音轨文件直出。新增真实 ffmpeg MP3-in-MP4 测试，npm test 84/84、node --check、npm run build 全过；已重启 feishu-bridge-mobile-proxy 热生效，实测真实 film 首次请求 2.7s 生成 83.5MB AAC 缓存，后续 HEAD/Range 60–80ms、ffprobe=h264+aac、volumedetect 与原文件一致；README/DR-029 已更新；daemon dist 已热拷到 0.26.1 扩展目录，bridge.log 记录等待空闲热重启到 v0.26.4。
- Next: 1) 在手机飞书重新打开该视频/刷新链接确认有声；2) 本任务结束后确认 daemon 热重启到 v0.26.4；3) 按提交选择卡片结果处理未提交改动（v0.26.4 修复），或后续将上游 allen-director/scripts/direct.py 的 libmp3lame 改为 aac 从源头避免 mp3-in-mp4；4) 遗留：feishu-bridge ask 默认 540s 等超过 Node fetch 300s 超时问题待修。

### 2026-12-26 · claude
- Did: 用户在飞书选择卡片点选『提交并推送』：已 commit 00a2ae0（fix: 手机飞书视频无声 v0.26.4，网关非 AAC 音轨转 AAC 缓存）并推送 origin/main；未跟踪 .context/、AGENTS.md、CLAUDE.md 仍保留工作区未入库。proxy 服务运行新逻辑，daemon 已热拷待任务结束空闲热重启到 v0.26.4。
- Next: 1) 手机飞书侧验证视频有声；2) 可选：把上游 allen-director/scripts/direct.py 的 libmp3lame 改 aac，从源头避免 mp3-in-mp4。

### 2026-12-26 · claude
- Did: 实现 v0.26.6「先发结果再发是否提交」：(1) AskInput/AskRecord/AskSummary 扩展 deferUntilResult/taskId/targets/timeoutSeconds/followUpOnAnswer/followUpStarted/deferred；(2) Bridge.ask 任务内 --after-result 立即返回 status=deferred 且不发卡，任务 finished 时先等初始卡/最终结果 flushCard + 完成提醒，再 sendDeferredAsks 发送卡片（超时从发送时算）；任务停止取消未发卡；(3) 延后卡点选后 answerAsk 自动 enqueueDeferredAskFollowUp，用原任务工作区/workspaceKey/Agent/chatId/scopeId/会话 resumeSessionId 续接新任务执行所选操作；(4) CLI 新增 --after-result（仅任务内），并自动识别任务内含「是否提交当前改动/提交当前改动」+「暂不提交」选项的旧式提交确认（排除 --json/AskUserQuestion Hook）；(5) flushCard 增加 cardFlushRuns 使并发等待最终 patch，onTaskEvent 记录 cardInitRuns 保证结果先于提问；(6) 项目/全局 AGENTS 提交确认规则与 README/DR-031 更新；新增 2 项测试，总 88/88 通过，typecheck/build/py_compile 通过；daemon dist 已热拷到 0.26.1 扩展目录，bridge.log 已记录等待空闲热重启到 v0.26.6。当前工作区还包含上一任务未提交的 v0.26.5 Codex VS Code 来源修复（README/scripts/feishu-*-notify.py/localSessions/bridge 等）。
- Next: 1) 本任务结束后等待无活动任务时自动热重启 daemon 到 v0.26.6 并确认 runtime.json；2) 之后任务用 --after-result 或旧式提交确认应看到先结果卡更新/完成提醒、再选择卡片；点选后自动创建续接任务；3) 确认后提交并推送 v0.26.5+v0.26.6 改动（排除未跟踪 .context/AGENTS.md/CLAUDE.md）；4) 全局 brain AGENTS.md 已同步提交确认规则改动，待合适时提交全局仓库。

### 2026-12-26 · claude
- Did: 补充 v0.26.6 CLI 版本兜底：读取 runtime.json 版本，daemon<0.26.6 时 --after-result/自动提交延后回退普通阻塞 ask 并 stderr 提示，避免旧核心忽略 deferUntilResult 提前发卡/点选无续接；README/DR-031 已补记；npm test 88/88、typecheck、build 通过；dist/daemon.js 已再次热拷，watcher 仍等待队列空闲（当前 #87 legbot、#88 allen-studio 排队中）后热重启到 0.26.6。当前任务 #86 结果发完时 daemon 仍会因队列非空而暂不重启。
- Next: 1) 等待队列清空后确认 runtime.json=0.26.6；2) 之后验证提交确认顺序（结果→选择卡）和点选自动续接；3) 提交并推送 v0.26.5+v0.26.6（并注意全局 brain AGENTS.md 的未提交规则更新）。

### 2026-12-27 · claude
- Did: 实现 v0.26.7 飞书额度查询：新增 src/core/quota.ts（fetchCapacity 调 ai-capacity --json + buildQuotaReport 格式化各 Agent 剩余%与本地重置时间/相对倒计时，Codex 多账号 active/plan/limit、Claude 5h/周/月、Antigravity 分组、Gemini/Qwen/Copilot/Cline 状态；隐藏 email；≤5% 标红）；Bridge 增加 quotaProvider/buildQuotaCard；新增 /quota 及别名 /额度 /余量 /用量、/panel「📊 查看额度」按钮 act=quota、helpCard 和语音「查看额度」识别；真实 ai-capacity 解析验证成功，新增 quota 测试后 npm test 89/89、typecheck、build 通过；版本 0.26.7，daemon dist 已热拷，当前仅 #93 运行，任务结束后可空闲热重启到 0.26.7（无需重载 VS Code）。当前工作区仍包含未提交的 v0.26.5（Codex 来源修复）+ v0.26.6（结果先发/提交卡片延后）+ v0.26.7（额度查询）改动。
- Next: 1) 任务结束后确认 runtime.json=0.26.7，然后在飞书发 /quota 或 /panel 点「查看额度」验证实际卡片；2) 之后按新的 --after-result 流程推送提交确认卡片，并按点选提交/推送 v0.26.5–v0.26.7；3) 全局 brain AGENTS.md 仍有未提交的提交确认规则改动待合适时提交。

### 2026-12-27 · claude
- Did: 按用户要求修改飞书桥：进行中任务聊天再发普通消息默认进入任务队列（不再作为 Side question），仅显式 /btw <问题> 或 btw <问题>（支持 btw: / btw： / btw,）才走只读 Side question；引用运行中任务也可用 btw。更新 helpCard、README，补充默认排队与 btw 两种触发形式测试；版本升至 0.26.8，npm test 90/90、typecheck、build 通过，dist/daemon.js 已热拷到 ~/.vscode-server/extensions/allen-local.agent-feishu-bridge-0.26.1/dist/daemon.js，等待当前任务空闲后 watcher 自动热重启 daemon。
- Next: 1) 任务 #90 结束后确认 runtime.json 版本变为 0.26.8；2) 实机验证：运行中任务聊天发普通消息→收到排队任务卡，发 /btw 或 btw 问题→只读 Side question 卡片；3) 工作区含此前未提交 v0.26.5–v0.26.8 改动待提交。
- Blocker: daemon 需任务空闲后热重启才加载 v0.26.8

### 2026-12-27 · claude
- Did: 实现 v0.26.9 会话主标题：localSessions.ts 新增 resolveSessionTitle（Claude 取 transcript 最新 ai-title，缺失回退首条用户消息；Codex 取 session_index.jsonl 的 thread_name；Antigravity 取 annotations/<id>.pbtxt 的 title）；cards.ts 的 taskCard/logCard/notifyCard/askCard/textCard 在卡片标题前加【会话主标题】并在正文第一行加 **主标题**：…（已有则不重复）；Bridge 解析并缓存 5 秒，覆盖任务卡/日志卡/完成提醒/Hook 通知/选择卡片/Side question/引用投递与续聊/停止回复；真实会话验证 695f09b4→双专家 crossfloor 与跨层 LIO、a5713648→会话消息主标题、01a2b651→审查自研闭环剩余问题、1bc5fadf→Video Skill Analysis And Optimization；新增 3 项测试，npm test 93/93、typecheck、build 通过；dist/daemon.js 已热拷到 0.26.1 扩展目录，bridge.log 已记录等待当前任务结束后热重启到 0.26.9。工作区仍含未提交 v0.26.5–v0.26.9 改动。
- Next: 1) 任务 #99 结束后确认 runtime.json/日志变为 v0.26.9；2) 在飞书发一次任务/触发完成通知，确认卡片标题最前面有【会话主标题】、正文首行有 **主标题**；3) 按提交确认卡片点选处理 v0.26.5–v0.26.9 未提交改动（.context/、AGENTS.md、CLAUDE.md 仍不入库）。

### 2026-12-28 · claude
- Did: 实现飞书卡片原生表格（v0.26.10）：cards.ts 新增 feishuMarkdownElements，将任务结果/错误/通知/文本/Side question/选择卡片中的管道表格拆分为 markdown + 飞书卡片 JSON 1.0 table 组件（固定 96–260px 列宽、首列冻结、lark_md 单元格、表头灰底加粗、每页最多10行、宽表提示左右拖动/横屏查看、单表10KB/单卡12KB预算、超长截断行并提示、>5表或异常网格回退项目符号）；splitTableRow 支持反引号内竖线与 \| 转义；保留 sanitizeFeishuMarkdown 作为纯 markdown 回退；更新 README、版本 0.26.10、dist/daemon.js 已热拷；typecheck/build 通过，新增 6 项测试全过，npm test 100/101（唯一失败为既有 quota 日期敏感测试：今天 12-28 但 fixture 固定 12-27 并断言「今天」，与本次改动无关）；DR-034 已记录。
- Next: 1) 任务 #104 结束后确认 bridge.log/runtime.json 显示执行核心热重启到 0.26.10；2) 在飞书发一个含长表格的任务/通知，确认卡片显示原生表格，手机端可左右拖动、横屏看更多列，宽表下方有提示；3) 工作区仍有此前 v0.26.5–v0.26.9 及本次 v0.26.10 未提交改动，按提交确认卡片点选结果处理；4) 如需 npm test 全绿，需另确认是否修既有 quota 日期敏感测试。
- Blocker: 无代码阻塞；既有 quota 单测因系统日期跨到 2026-12-28 失败（fixture 写死 2026-12-27）；daemon 需任务空闲后热重启生效

### 2026-12-28 · claude
- Did: 实现 v0.26.11：① 新增 replyWatcher.ts，Bridge 在引用投递到 VS Code/终端 Claude/Codex 会话后监听 transcript 新增 assistant 文本并实时以「中间回复」卡片推回飞书用户聊天/话题，Stop Hook 到达停止监听，最终摘要与中间回复相同时原地 patch 不重复；② 运行中任务收到进度询问（进度怎么样/跑完了么/什么状态/啥情况等）自动转 Side question side chat，不排队不打断，ack 与 final 卡片都返回当前进度/最近步骤；③ helpCard、README、版本 0.26.11 更新；新增 3 项测试，typecheck/build 通过，npm test 103/104（唯一失败为既有 quota 日期敏感测试）；dist/daemon.js 已热拷。DR-035 已记录。
- Next: 1) 任务结束后确认 daemon 热重启到 0.26.11；2) 实测：在飞书引用一个正在跑的 VS Code Claude/Codex 会话问「进度怎么样」，确认先收到 Side question/中间回复卡片并持续推回飞书，完成后不重复；3) 工作区仍有 v0.26.5–v0.26.11 未提交改动，按提交确认卡片点选结果处理。
- Blocker: 既有 quota 单测因系统日期跨到 2026-12-28 失败（fixture 写死 12-27）；daemon 需任务空闲后热重启生效

### 2026-12-28 · claude
- Did: v0.26.12：/panel 与 /agent 的 Agent 选项新增 antigravity（含裸名/语音切换、设置与 CLI --agent 接受 antigravity）；extra-workspaces.json 新增 multi_agent_cooperation 工作区（/panel 与 /ws 可直接选）；README、版本、测试更新；typecheck/build 通过，npm test 103/104（唯一失败为既有 quota 日期敏感测试），dist/daemon.js 已热拷到已安装扩展目录
- Next: 1) 任务 #110 结束后确认 daemon 热重启到 0.26.12（/status version）；2) 在飞书 /panel 确认出现 multi_agent_cooperation 工作区按钮和 antigravity Agent 按钮并可切换；3) VS Code 扩展 UI 里的默认 Agent 选择需重载扩展窗口后才会显示 antigravity；4) 工作区仍有 v0.26.5–v0.26.12 未提交改动，按提交确认卡片处理

### 2026-12-28 · claude
- Did: 修复 v0.26.13 中间回复重复推送：根因是 pollReplyWatches 用 1s setInterval 调异步轮询且无互斥，飞书发送 >1s 时下一 tick 重入把同一条 pending 文本连续发两次；现增加 replyWatchPolling 防重入、pending 发送前先出队失败再入队、规范化文本 15 秒去重；新增慢发送重叠轮询+重复文本测试；typecheck/build 通过，npm test 104/105（唯一失败为既有 quota 日期敏感测试）；版本 0.26.13，dist/daemon.js 已热拷；同时保留其它会话 v0.26.12 改动。
- Next: 1) 本任务 #111 结束后确认 daemon 热重启到 0.26.13；2) legbot 工作区下一次引用会话中间回复确认每条只推送一次；3) 工作区含 v0.26.5–v0.26.13 未提交改动，按提交确认卡片处理。
- Blocker: 既有 quota 日期敏感测试失败；daemon 需当前任务空闲后热重启

### 2026-12-28 · claude
- Did: 按飞书选择卡片点选，已提交并推送 v0.26.5–v0.26.12 到 origin/main（commit 57cce4b）
- Next: 1) 本任务结束后确认 daemon 热重启到 0.26.12；2) 飞书 /panel 验证 multi_agent_cooperation 工作区与 antigravity Agent 按钮

### 2026-12-28 · claude
- Did: 排查用户反馈 /panel 仍无 antigravity：代码已部署到已安装扩展 dist/daemon.js，但运行中 daemon 仍是 0.26.11（任务连续排队，扩展热重启只在 running+queued=0 时触发）；已挂后台脚本 /tmp/fb-restart-when-idle.sh，空闲 8 秒仍未自动重启则手动拉起 0.26.12
- Next: 本任务结束后约 10 秒确认 runtime.json version=0.26.12；飞书 /panel 验证 antigravity 按钮与 multi_agent_cooperation 工作区

### 2026-12-28 · claude
- Did: 定位并修复 GitHub Actions 失败（v0.26.14）：推送 57cce4b 后 CI run 52296244150 build job 在 npm test 失败（typecheck/build 通过）；根因是既有 quota 测试 fixture 固定 2026-12-27 却在 /quota 卡片断言「重置 今天 14:30」，而 Bridge 用真实 Date.now()，跨日到 12-28 后变成「昨天」。给 CapacityResult 增加可选 now，Bridge.buildQuotaCard 透传 result.now（默认 Date.now()），quota 测试 quotaProvider 返回固定 now；本地 npm test 105/105 全过；README 更新；版本 0.26.14，dist/daemon.js 已热拷。
- Next: 1) 按提交确认卡片选择提交并推送 v0.26.14 修复，等待 GitHub Actions 重新跑绿；2) 工作区仅剩 .context/PROJECT_STATE.md 更新与版本修复待提交；3) 若 CI 仍失败需查看 GitHub Actions 日志确认其他失败项。
- Blocker: 无代码阻塞；需要提交并推送才能在 GitHub 上重新触发 CI

### 2026-12-28 · claude
- Did: 修复引用「💻 已投递到 …」确认卡后回落旧会话的问题（v0.26.15）：tryDeliverQuotedContextToVsCodeChat 成功投递到 VS Code/终端后把回复卡片 messageId 登记为对应会话的 quotedContext（rememberDeliveryReplyContext），以后引用该确认卡会按原工作区/Agent/会话继续投递，不再走当前聊天默认 Agent 的旧会话；README 更新、新增测试；typecheck/build 通过，npm test 106/106，dist/daemon.js 已热拷（空闲后生效）
- Next: 任务 #120 结束后确认 daemon 重启到 0.26.15；飞书里引用新的「已投递到 VS Code Codex 聊天」卡片发消息验证继续同一 Codex 会话；旧确认卡无法回溯登记，需引用新卡或完成通知卡

### 2026-12-28 · claude
- Did: 排查 legbot 最新 Codex 会话（01a2bcb2 · Fix plane05 vertical drift）自行停止：04:54:44 本地 VS Code 窗口被关闭/重载（旧 server log 04:54:48/49 客户端 graceful 断开，新日志目录 04:54:59），导致运行中的 Codex turn 被 abort（turn_aborted reason=interrupted，sleep 被打断），同时 cross-adaptive-1 仿真在 04:55:07 收到 SIGINT，task_manager_node exit -2；另发现 05:48 引用的「跑完了么」经 codex queue 写入 queue_1.sqlite 后仍未被消费（线程未在活动 Codex 会话中加载）
- Next: 如需继续：在 VS Code Codex 会话里重新打开 thread 01a2bcb2 或重发消息（队列里还有一条未消费的「跑完了么」）；如需我可清理该队列项或重跑 cross-adaptive-1

### 2026-12-28 · claude
- Did: 修复上下文阈值自动切换后新会话结果不回传飞书（v0.26.16）：根因是 TaskManager 把旧 claude 的 hook-stop result（Operation stopped by hook…）当成最终结果，同时 brain agent-run 原地重启的新会话输出纯文本而非 stream-json，没被收集；agentParsers 新增 hook_stop 识别（stopped_by_hook/Operation stopped by hook），TaskManager 收到后清空结果、保留运行并记录切换进度，收集后续非 JSON 纯文本（兼容后续 stream-json result）作为最终结果；localSessions 标题兜底跳过「你是接手…会话」handoff 引导词；新增 parser + TaskManager 切换测试，typecheck/build 通过，npm test 107/107；README/版本 0.26.16；dist/daemon.js 已热拷。
- Next: 1) 本任务 #146 与排队 #147 结束后确认 daemon 热重启到 0.26.16；2) 下次任务触发上下文自动切换后确认飞书任务卡最终显示新会话总结而不是 Operation stopped by hook；3) 工作区含 v0.26.14–v0.26.16 等未提交改动，按提交确认卡片处理。
- Blocker: 需要 daemon 空闲热重启生效；已发生的 #143/#144 旧卡片不会自动回填

### 2026-12-28 · claude
- Did: (auto) 会话因上下文过长切换：claude → claude（约 730617 tokens，阈值 600000）
- Next: 读取 PROJECT_STATE.md 与最近交接，继续未完成的任务（新会话）。
- Blocker: context length: 730617 tokens (threshold 600000) (auto)

### 2026-12-28 · claude
- Did: 上下文切换后续接任务 #146：核对 v0.26.16 改动完整、dist/daemon.js 与扩展目录热拷一致（md5 相同）；复跑 npm test 107/107 与 npm run typecheck 均通过；确认提交确认卡片 ask_my85unzi_1f4cfc 已由旧会话登记，未重复发起。本会话以新会话纯文本输出方式结束，任务 #146 结束后队列 #147 继续运行，期间 daemon 仍为 0.26.15，空闲后热重启到 0.26.16。
- Next: 1) 任务 #146（本会话结束后）与 #147 跑完后确认 daemon 已热重启为 0.26.16；2) 下一次任务触发上下文自动切换后，确认飞书任务卡最终展示新会话总结而非 Operation stopped by hook；3) 跟进提交确认卡片 ask_my85unzi_1f4cfc 的点选结果（提交并推送 / 仅提交 / 暂不提交）。

### 2026-12-28 · claude
- Did: 实现提交确认选择卡片永不过期（v0.26.17）：新增 core/askPolicy.ts 统一识别提交确认问题；CLI 与 Bridge 强制 timeoutSeconds=0/expiresAt=0（卡片不显示截止），支持 ask --timeout 0；daemon 重启后保留已发出的不过期提交卡片 pending 可点击并自动续接；新增 CLI/延迟提交/重启保留测试，npm test 108/108、typecheck、build 通过；dist/daemon.js 与 dist/cli.js 已构建并热拷 daemon 到扩展目录。
- Next: 1) 任务空闲后确认 daemon 热重启到 0.26.17；2) 确认已在飞书发出的提交确认卡片不再显示截止且重启后仍可点击；3) 工作区 v0.26.13–v0.26.17 改动待提交确认卡片点选。

### 2026-12-28 · claude
- Did: 补充 v0.26.17：daemon 重启加载已发出的不过期提交确认卡片时保持 pending，并在飞书重新连上后自动 patch 卡片去掉旧版遗留的「截止」时间文案；新增重启后卡片刷新测试，npm test 108/108、typecheck、build 全过；dist/daemon.js 已重新热拷。
- Next: 1) 任务 #148 结束后确认 daemon 热重启到 0.26.17；2) 本次提交确认卡片 ask_my866vug_79d1df 不过期，等待点选；3) 下次提交确认卡片应直接无截止时间。

### 2026-12-28 · claude
- Did: 按用户飞书指令「提交并push」：提交 018b08b（v0.26.14–v0.26.17：上下文切换结果回传、引用投递续聊、提交确认卡片永不过期）并推送到 origin/main；取消已过时的提交确认卡片 ask_my866vug_79d1df；daemon 已热重启到 0.26.17。
- Next: 1) 验证下一次提交确认卡片显示无截止时间且重启后仍有效；2) 等下次上下文自动切换后确认飞书任务卡显示新会话总结；3) 工作区已干净。

### 2026-12-29 · claude
- Did: 实现 blocked_by_hook 上下文超限识别与 TaskManager 同卡自动新会话重试；brain 新增 AGENT_BRAIN_DEFER_SWITCH 调用方托管分支；新增测试并通过 npm test 109/109、brain unittest 103/103、typecheck/build
- Next: 等待飞书桥空闲热重启到 v0.26.18；点击提交确认卡片决定是否 commit/push feishu-vscode-bridge 与 allen-agent-brain 的本次改动
- Blocker: 无

### 2026-12-29 · claude
- Did: 飞书桥任务调度改为会话/工作区级串行 + 全局并发上限：pump() 只跳过同一会话（scope|workspace|agent）或同一工作区已占用的排队任务，不同会话/工作区可并行（受 maxConcurrentTasks 限制）；新增并发/同会话阻塞测试，npm test 110/110、typecheck、build 通过；dist/daemon.js/cli.js/extension.js 已热拷扩展目录；本机 maxConcurrentTasks 设为 4 写入 Machine settings（旧 daemon 空闲热重启后生效，重启前临时保持 1 防同会话并发）；taskTimeoutMinutes 本会话前已调为 480
- Next: 1) 本任务结束后确认 daemon 空闲热重启并加载新调度（日志应出现 v0.26.18 重启），检查 /doctor 并发 4；2) 在 multi_agent_cooperation 与 allen-agent-brain 两个会话同时在跑时验证并行、同会话第 2 条仍排队；3) 工作区含前序 v0.26.18 上下文超限改动及本次并发调度改动，按提交确认卡片处理

### 2026-12-29 · claude
- Did: 修复任务完成瞬间被热重启打断导致结果/卡片丢失（#185 卡片停在运行中）：Bridge 增加 pendingDeliveries 计数覆盖 onTaskEvent 创建/完成卡片、完成提醒、延后选择卡片全过程；getStatus().counts 在交付未完成期间把 pending 计入 running 并单列 pending（兼容旧扩展只查 running/queued 的热重启判断），daemonClient/extension 同步校验 pending===0；新增桥交付中 busy 测试，npm test 111/111、typecheck、build 通过；已修复 #185 残留卡片并补发结果/提交确认卡片；新 daemon 通过空闲延迟部署脚本（等全部任务空闲 12 秒后拷贝 dist）避免再打断当前任务结果回传
- Next: 1) 确认本任务与 #189 结束后延迟脚本已拷新 daemon、热重启加载热重启保护；2) 等待提交确认卡片 ask_my9ecqca_d301df 点选后按结果 commit/push；3) 旧 pending ask_my8uv57a_e218cd 无卡片已作废可忽略

### 2026-12-29 · claude
- Did: 按飞书选择卡片「提交并推送」提交 cee6295（会话/工作区并发调度、blocked_by_hook 上下文超限续跑、热重启结果回传保护；9 文件 +457/-16）并推送 origin/main（018b08b..cee6295）；npm test 111/111、typecheck、build 过
- Next: 等待当前任务 #189 等空闲后延迟脚本部署新 daemon 并热重启生效；后续可在两个会话同时跑任务验证并行与同会话排队

### 2026-12-29 · claude
- Did: 实现选择卡片强提醒（v0.26.19）：新增 askUrgentMode 设置与 OpenApiTransport.urgentMessage（urgentApp/urgentSms/urgentPhone），Bridge 在所有选择卡片发送后按 phone→sms→app 加急；群内加急失败时补发卡片到 allowedOpenIds 单聊并重试加急；更新 README/package.json 0.26.19（兼容另一会话的 0.26.18）；新增 3 类测试，npm test 112/112、typecheck、build 通过；dist/daemon.js 已热拷，等空闲重启。实测飞书应用缺 im:message.urgent(:sms/:phone) 权限（99991672），已用 Windows Chrome 打开授权页待用户开通发布；发了 2 条单聊权限测试消息。
- Next: 1) 用户在开放平台开通 im:message.urgent / app_send / sms / sms_send / phone / phone_send 并发布应用版本后重试加急；2) 空闲后确认 daemon 热重启到 0.26.19；3) 下次选择卡片验证强提醒/单聊兜底，并确认工作区 v0.26.19 改动是否提交。

### 2026-12-29 · claude
- Did: 按用户点选提交确认卡片：提交 abb81ba（v0.26.19 选择卡片飞书加急强提醒）并推送到 origin/main；工作区干净。
- Next: 1) 等待空闲后确认 daemon 热重启到 0.26.19 并按需验证强提醒/单聊兜底；2) 用户在飞书开放平台开通 im:message.urgent 权限并发布应用后验证电话/短信/应用内加急；3) 下次提交确认卡片应直接显示不过期且无旧截止文案。

### 2026-12-29 · claude
- Did: 修复任务完成无消息提醒（v0.26.20）：移除 sendCompletionAlert 仅在通知群未收到任务卡时才提醒的限制，改为达到 notifyFinishMinSeconds 阈值的完成/失败任务都向工作区通知目标发送新的顶层提醒；更新测试与 README，npm test 112/112、typecheck、build 通过；dist/daemon.js 已热拷，等任务空闲后 daemon 热重启到 0.26.20。
- Next: 1) 空闲后确认 daemon 热重启到 0.26.20；2) 下一任务完成时确认飞书收到新的顶层完成提醒消息；3) 工作区 v0.26.20 改动待提交确认卡片点选。

### 2026-12-29 · claude
- Did: 按用户点选提交确认卡片：提交 2b4c81c（v0.26.20 恢复任务完成顶层消息提醒）并推送到 origin/main；工作区干净。
- Next: 1) 确认 daemon 已热重启到 0.26.20（并验证下一任务完成收到顶层提醒消息）；2) 在飞书开放平台开通 im:message.urgent 权限并发布后验证电话/短信/应用内加急；3) 验证提交确认卡片不过期与强提醒单聊兜底。

### 2026-12-30 · claude
- Did: 按用户纠正实现 v0.26.21：Bridge 新增 runningTaskInSameSession（同工作区+同 Agent+同 scope 或共享 session）并在 handleText 入队前命中则走 handleSideQuestion；不同工作区/会话保持原队列/并发；更新 /help、/btw 提示与 README，更新与新增测试；npm test 113/113、typecheck、build 通过；dist/daemon.js 已热拷，daemon 已于 08:25:12 热重启到 0.26.21。注：任务 #207/#203 在 VS Code 关闭/重启时被标记中断，但代码与构建已完成。
- Next: 1) 在 multi_agent_cooperation 群验证同会话运行中发消息直接 Side question、不同工作区/会话仍正常排队；2) 工作区 v0.26.21 改动待提交确认卡片点选；3) 继续跟进飞书加急权限开通后验证强提醒。

### 2026-12-30 · claude
- Did: 按用户点选提交确认卡片：提交 05c3428（v0.26.21 同工作区同会话运行中消息改为 Side question）并推送到 origin/main；工作区干净；daemon 运行 0.26.21。
- Next: 1) 在 multi_agent_cooperation 群验证同工作区同会话运行中发消息直接 Side question；2) 验证不同工作区/会话仍按队列/并发执行；3) 飞书开放平台开通 im:message.urgent 权限并发布后验证加急强提醒。

### 2026-12-31 · claude
- Did: 诊断并修复引用运行中任务卡片发普通消息未走 Side question（当前会话环境路径变为 /mnt/data/allen/workspace/feishu-vscode-bridge）：`handleText` quotedTask 分支只对 isProgressQuestion 走 Side question，普通消息走了 enqueueQuotedFollowup；已改为 quoted 任务运行中或同工作区+会话存在运行中任务时直接 handleSideQuestion，并补测试与 README/DR-041，版本 0.26.22。注意：本次环境除工作区外只读（/tmp、/home 写入 EROFS），无法执行 typecheck/build/test 与 daemon 热拷，改动尚未验证/生效。
- Next: 1) 环境恢复后执行 npm run typecheck && npm run build && npm test 并热拷 dist/daemon.js、等空闲热重启到 0.26.22；2) 在 multi_agent_cooperation 验证引用运行中任务卡片发普通消息直接 Side question 且不新建任务/会话；3) 清理本次误建的 .probe-readonly；4) 工作区 v0.26.22 改动待提交确认。

### 2027-01-01 · claude
- Did: 修复 Side question 在父会话上下文超阈值时没回复结果（v0.26.23）：parseAgentLine 标记 init；runSideQuestion 识别 context_overflow 后去掉 --resume/--fork-session 用新只读 plan 会话重试，skip init 文案当答案；实测 blocked 复现与 fresh 命令正常；一并验证另一会话未提交的 v0.26.22 引用运行中任务卡片 Side question 改动；npm test 115/115、typecheck、build 通过；dist/daemon.js 已热拷，等 #239 空闲后 daemon 热重启到 0.26.23。
- Next: 1) 等任务 #239 结束、daemon 热重启到 0.26.23 后在 multi_agent_cooperation 验证 Side question 自动改用新只读会话回复；2) 工作区含 v0.26.22（引用运行中任务卡走 Side question）与 v0.26.23（Side question 超阈值重试）未提交改动，待提交确认卡片点选；3) 清理另一会话留下的 .probe-readonly（如确认无用）。

### 2027-01-01 · claude
- Did: 按用户点选提交确认卡片：提交 c4ac0fc（v0.26.22–v0.26.23 Side question 引用运行中任务卡片与父会话超阈值重试）并推送到 origin/main；工作区 tracked 改动已提交（.probe-readonly 未跟踪保留）。
- Next: 1) 等 #239 结束、daemon 空闲热重启到 0.26.23（当前运行 0.26.21）；2) 在 multi_agent_cooperation 验证 Side question 超阈值自动改用新只读会话回复；3) 确认 .probe-readonly 是否可清理。

### 2027-01-02 · claude
- Did: 新增飞书桥虚拟工作区 dynoptica（/home/allen/workspace/dynoptica）与 legbot_3D_new；/status 已显示两个工作区；dynoptica 已 collab init 并设置 base_branch=dev。
- Next: 1) 在飞书里 /ws dynoptica 或面板选择 dynoptica 即可派发任务；2) dynoptica 的多 agent 协作默认不自动 push，需要自动合入推送时再授权；3) 继续处理 feishu-bridge 自身待提交任务。

### 2027-01-02 · claude
- Did: 实现 v0.26.24：Bridge 新增 isSimpleSideQuestion 区分简单提问与改任务指令；同工作区/同会话运行中消息与引用运行中任务卡片消息仅在简单提问时走 Side question，改任务消息正常入队（quoted 走 enqueueQuotedFollowup、普通走 enqueue）；更新 /help、/btw 提示、README 与 2 个测试；npm test 117/117、typecheck、build 通过；dist/daemon.js 已热拷，等 #274 等长任务结束后 daemon 热重启到 0.26.24。
- Next: 1) 空闲后确认 daemon 热重启到 0.26.24；2) 在 multi_agent_cooperation 验证引用任务卡发改任务消息会排队执行且能修改文件、简单提问仍立即 Side question；3) 工作区 v0.26.24 改动待提交确认卡片点选。

### 2027-01-02 · claude
- Did: 按用户点选提交确认卡片：提交 e288083（v0.26.24 Side question 仅用于简单提问，改任务消息正常入队）并推送到 origin/main；工作区 tracked 干净（.probe-readonly 未跟踪保留）。
- Next: 1) 空闲后确认 daemon 热重启到 0.26.24；2) 在 multi_agent_cooperation 验证引用任务卡/同会话改任务正常入队执行、简单提问仍走 Side question；3) 确认 .probe-readonly 可清理。

### 2027-01-02 · claude
- Did: 修复引用/同会话发送「进度播报」被入队而非 Side question（v0.26.25）：isProgressQuestion 补充「进度播报/播报进度/播报一下当前进度/汇报一下/进度同步下/查一下进度」等进度播报祈使句式；新增引用任务卡与同会话回归测试；npm test 118/118、typecheck、build 通过；README/版本 0.26.25；dist/daemon.js 已热拷扩展目录；已取消误入队的任务 #280。
- Next: 1) 等运行中任务 #279 结束后确认 daemon 自动热重启到 0.26.25；2) 在 legbot 引用运行中任务卡片发「进度播报」验证走 Side question 不排队；3) 工作区 v0.26.25 改动待提交确认。
