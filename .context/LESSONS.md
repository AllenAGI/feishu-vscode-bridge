# feishu-vscode-bridge — Project Lessons Learned

Project-scoped corrections. Cross-project lessons live in `~/.agents/brain/.context/LESSONS.md`.
Append with `brain lesson --scope project "<title>" --mistake "..." --rule "..." --context "..."`.

Entry format:

```markdown
## [YYYY-MM-DD] Short title

**Mistake:** what went wrong, one sentence — the class of error, not the symptom.
**Rule:** the specific behaviour that prevents recurrence.
**Context:** where this applies (paths, layers, situations).
```

## [2026-12-24] terminal 源引用续聊不能回退到新开 VS Code 终端/聊天面板

**Mistake:** 引用终端 Claude/Codex 完成通知卡续聊时，原实现找不到 VS Code 集成终端就直接 claude-vscode.terminal.open / createTerminal --resume，消息进了 VS Code 终端或右侧面板，而不是用户正在聊天的原终端 CLI 会话。
**Rule:** source=terminal 的引用续聊必须优先注入原终端会话本身：VS Code 集成终端 idle 用 terminal.sendText，外部终端/忙碌用 Claude cc-socks peer（需 crossSessionInbound=accept）或 codex queue 排队到原线程；原会话不可达时明确报错并回退 headless 任务，不要新开 VS Code 终端假装已投递。
**Context:** feishu-vscode-bridge src/extension.ts deliverClaudeChatInThisWindow 与 src/core/terminalDelivery.ts；所有 completion card 引用投递路径

## [2026-12-25] VS Code Antigravity 与终端 CLI 的 app data dir 不同

**Mistake:** 把 VS Code 里的 Antigravity 会话当成终端 CLI 会话，直接 agy --conversation <id> 续聊，CLI 查的是 ~/.gemini/antigravity-cli 而不是 VS Code hub 的 ~/.gemini/antigravity，导致 trajectory not found。
**Rule:** VS Code Antigravity 会话优先投递到该窗口的本地 hub（SendUserCascadeMessage Connect RPC）；必须走 headless agy 时，source=vscode 要带 --app_data_dir=antigravity，终端 CLI 来源才用默认 antigravity-cli。判断来源看 transcript 路径或 hub 启动参数。
**Context:** feishu-vscode-bridge src/core/antigravityDelivery.ts、src/core/taskManager.ts resolveAgent、extension deliverClaudeChatInThisWindow；scripts/feishu-agent-notify.py 同样按 antigravity/brain 与 antigravity-cli/brain 区分来源。

## [2026-12-25] 任务完成只更新任务卡片，不要另发同内容顶层提醒

**Mistake:** v0.22.0 仍在任务完成时把结果 patch 到任务卡片，同时又向同一群（卡片已镜像到达）发送一条顶层完成提醒，导致飞书里出现两条内容/任务概述相同的消息；用户再次反馈『又出现重发消息了』。
**Rule:** 任务卡片已发送到某群时，完成/失败不要再向该群发重复的顶层提醒；只有该群没有收到任务卡片时才补发提醒。新增消息类型前先检查同一结果是否已经通过卡片 patch 呈现。
**Context:** feishu-vscode-bridge src/core/bridge.ts sendCompletionAlert / sendInitialCard / Task.cardChatIds；任务卡与通知消息去重

## [2026-12-28] 定时轮询里先 await 发送会被下一次 tick 重入导致重复发送

**Mistake:** v0.26.11 中间回复监听用 setInterval(1s) 调异步 pollReplyWatches，但没有防重入；飞书发送耗时 >1s 时下一 tick 再次从 pending 同一项发送，导致同一条中间回复在 legbot Codex 会话连续推两次。
**Rule:** 任何 setInterval 驱动的异步同步/发送逻辑必须加 in-flight 互斥标志；出队发送前先 shift，失败再 unshift 回队，避免重入重复发送。
**Context:** feishu-vscode-bridge v0.26.13，src/core/bridge.ts pollReplyWatches / drainReplyWatchPending

## [2026-12-28] CI 测试不要依赖真实当前日期

**Mistake:** quota 测试 fixture 写死 2026-12-27 并在 /quota 卡片中断言「重置 今天 14:30」，但 Bridge 渲染用真实 Date.now()；跨到 2026-12-28 后本地与 GitHub Actions 都失败（CI run 52296244150 在 npm test exit 1）。
**Rule:** 涉及“今天/明天/倒计时”的渲染测试必须通过显式注入的 now/时钟参数构造期望值，不要依赖 runner 当前日期；给 provider/渲染入口留可选 now 覆盖。
**Context:** feishu-vscode-bridge v0.26.14，CapacityResult.now + Bridge.buildQuotaCard

## [2026-12-28] hook 中断产生的 result 不是任务最终结果，新会话纯文本要继续收集

**Mistake:** 上下文阈值自动切换时，旧 claude 进程输出的 result "Operation stopped by hook: ...已自动切换..." 被 TaskManager 当成任务最终结果；同一 brain agent-run 包装器里原地重启的新会话输出纯文本（非 stream-json），没有成为任务结果，导致飞书任务卡显示旧 hook 文案而不是新会话总结。
**Rule:** 遇到 Claude hook 停止的 result（prompt_ending.kind=stopped_by_hook / Operation stopped by hook）不要写入最终结果而应保留运行态继续等待；在包装器原地重启场景下收集后续非 JSON 纯文本输出并作为最终结果（有 stream-json result 时优先）。
**Context:** feishu-vscode-bridge v0.26.16 agentParsers.ts hook_stop + taskManager.ts continuationText
