# DECISIONS.md — feishu-vscode-bridge

Project-scoped, append-only decisions. Cross-project decisions live in `~/.agents/brain/.context/DECISIONS.md`.
Append with `brain decision --scope project "<title>" --context "..." --decision "..." --tradeoffs "..."`; never rewrite history — supersede with a new entry that references the old one.

Entry format:

```markdown
## DR-NNN — <title> (YYYY-MM-DD)

**Status:** Accepted | Superseded by DR-MMM
**Context:** the situation and the options that were on the table.
**Decision:** what was chosen.
**Trade-offs accepted:** what this costs us, stated honestly.
```

## DR-001 — 群通知改为全量 + 引用任务消息按任务上下文续聊/控制 (v0.14.0) (2026-12-24)

**Status:** Accepted
**Context:** v0.12.0 曾按群 /ws 绑定工作区过滤群通知；用户希望在任何群都能看到所有工作区/Agent 的任务状态更新，并且不想切换聊天或 /agent、/ws，直接引用任务消息就能把后续指令发到该任务对应的聊天与上下文。
**Decision:** 去掉群通知的工作区过滤：所有 /notify on 的群、notifyChatIds 接收全部任务（含其他聊天/VS Code/CLI）的状态卡片并镜像 patch。IncomingMessage 捕获 parent_id 为 quotedMessageId；按 sourceMessageId/cardMessageId/cardMessageIds 反查任务。引用后发普通文字/语音走 enqueueQuotedFollowup：使用被引用任务的 workspace/agent/scope/session（Task.resumeSessionId 显式续接），Feishu 任务发回其原聊天（sourceMessageId/chatId/replyChatId），本地任务在当前聊天回复；其它通知群仍收到镜像。引用后 /stop /retry /log /status /new 及等价的停止/重试/日志/状态/新会话自然语言只作用于该任务；引用消息在群里可免 @。
**Trade-offs accepted:** 不再按工作区隔离通知（每个通知群信息量变大，由 /notify off 控制）；本地任务的 quoted 会话键使用 quoted:<taskId> 且只靠显式 resumeSessionId 串接；引用运行中尚未产出 sessionId 的本地任务时首次 follow-up 可能新建会话（依赖后续会话记忆）；跨聊天引用回复会挂在原任务消息下。

## DR-002 — 终端任务支持 + terminal-cli 虚拟工作区 (v0.15.0) (2026-12-24)

**Status:** Accepted
**Context:** v0.14 引用任务控制仅覆盖桥托管任务/卡片；用户要求终端（非 VS Code）的 Claude Code / Codex 任务也支持，并在 /ws 增加 terminal-cli 专门处理终端 CLI 任务。
**Decision:** Claude Stop hook 放开终端 entrypoint（仅跳过 FEISHU_BRIDGE_TASK_ID），携带 session_id/cwd/source 调 feishu-bridge notify；新增 scripts/feishu-codex-notify.py 供 Codex notify 配置调用（thread-id/cwd → source terminal）。Bridge 将带 sessionId 的通知卡片 ID 持久化到 data/quoted-contexts.json（workspace/agent/sessionId/source）；引用这类卡片发文字用 enqueueQuotedContextFollowup：按原 workspace/agent/sessionId（Task.resumeSessionId）以新任务续接，回复/镜像到所有通知群；引用后 /status 查上下文、/new 清会话，/stop /retry /log 给提示。source=terminal 的通知同时更新 data/terminal-workspace.json；扩展 getBridgeWorkspaces 末尾追加虚拟工作区 terminal-cli（virtual=true, windowId undefined, 目录=feishuBridge.terminalWorkspace → 最近终端 cwd → 主目录），TaskManager 对虚拟工作区本地执行且允许既有目录兜底；聊天绑定用稳定键 @terminal-cli 持久化，目录变化自动跟随；面板按钮和 /ws terminal-cli 均支持。
**Trade-offs accepted:** Codex 终端 notify 需在 ~/.codex/config.toml 顶层加 notify 配置（本机自动编辑被权限拦截，待用户确认/手动加，端到端未验证）；终端会话不是桥托管任务，引用后只能续聊/新会话，不能在飞书里停止/重试或看桥日志（会提示）；terminal-cli 与同名路径的 VS Code 工作区共路径时 resolve 可能落到 VS Code 工作区；新建虚拟工作区未随窗口注册，始终在主窗口运行。

## DR-003 — 每个群只接收并交互其 /ws 绑定工作区的所有 Agent / 任务 (v0.16.0) (2026-12-24)

**Status:** Accepted
**Context:** v0.14 曾让所有通知群接收所有工作区任务；用户现在要求一个群聊只支持对应工作区的所有 agent 所有任务提醒和交互，要接收另一个工作区必须在群里切换 /ws。
**Decision:** 恢复按群工作区过滤并统一交互范围：notificationTargets(workspacePath) 对每个 chat_id 群目标解析 workspacePathForChatBinding（显式 /ws 键含 @terminal-cli、话题唯一绑定或默认 workspaces[0]）；notify()/sendInitialCard 带工作区，只有绑定匹配的群收到镜像卡片/通知，不匹配则跳过（无群时才回退私聊）；/notify on 若群无显式 /ws 则锁定当前工作区，/ws 切换即时改变通知范围并在回复中提示；引用任务/终端通知卡片前校验 workspaceMismatch，跨工作区引用（续聊/停止/重试/日志/状态/新会话）回复「工作区不匹配」并提示先在当前聊天 /ws 切换，不创建任务；同工作区内跨聊天、跨 Agent 继续保持引用续聊/控制与镜像；扩展手动通知（test/sendMessage/VS Code task events）带 activeWorkspacePath 归属工作区。
**Trade-offs accepted:** 每个群只能看到/操作一个工作区，跨工作区需手动 /ws 切换（这是期望行为）；未显式 /ws 的群默认绑定 workspaces[0]，列表顺序变化前建议至少 /ws 一次；有群目标但均不匹配某工作区时 notify 返回 skipped 不发私聊；旧任务卡片若与当前群切换后的工作区不匹配将被拒绝引用。

## DR-004 — 表格兜底与手机可打开链接改写 (v0.17.0) (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈任务提醒无法正常显示表格，并希望任务输出中的本机网页手机端也能打开；terminal-cli 群未开启通知导致终端提醒被跳过。
**Decision:** ① convertTables 支持单横线分隔/对齐/无表头/截断网格/引用块表格，表格仍转 bullet；hook 摘要上限 1200→2600，notifyCard 截断 3500→5000；② 新增 core/mobileLinks.ts + data/mobile-lan.json（host + ports 映射），Bridge 对 taskCard 的 result/error/progress/steps 与 notifyCard body 改写 http(s)://127.0.0.1|localhost|0.0.0.0:PORT 为 LAN host:映射端口，未映射端口保持原样；③ /ws 在未开启通知的群提示先 /notify on（v0.16.1）。Windows portproxy/防火墙暴露尚未执行（auto-mode 拦截，待用户明确同意）。
**Trade-offs accepted:** 卡片 markdown 仍不是原生表格；手机访问依赖用户同意在 Windows 上配置 portproxy+LocalSubnet 防火墙并生成 mobile-lan.json；端口映射需按内网端口配置。

## DR-005 — 群通知默认开启 + 引用续聊卡片改顶层消息 (v0.18.0) (2026-12-24)

**Status:** Accepted
**Context:** v0.16 按群 /ws 隔离后新群要手动 /notify on 才收提醒（terminal-cli 群漏开）；引用续聊卡片用 reply 挂在被引用消息下，用户反馈对应聊天里看不到/不显眼。
**Decision:** 任何已授权用户在群里与机器人互动（通过 allowGroupChats/requireMention 校验后）自动把该 chat_id 加入通知目标并绑定当前工作区，无需 /notify on；/notify off 写入 data/notify-disabled.json 持久关闭且之后群消息不自动重加，/notify on 恢复并移除 disabled；notificationTargets 跳过 disabled 群。引用任务的 follow-up（enqueueQuotedFollowup / enqueueQuotedContextFollowup）不再设置 sourceMessageId，改为向目标聊天发送顶层 sendCard 新消息，其他同工作区通知群仍收镜像。
**Trade-offs accepted:** 未 /ws 显式绑定工作区前，新群自动绑定当前默认工作区；/notify off 后群消息仍可交互但不接收通知；引用续聊卡片不再挂在原引用消息线程下（场景里更显眼但失去回复链视觉关联）。

## DR-006 — 任务完成补发顶层提醒 + 运行中消息作 Side question + 手机 LAN 代理 (v0.19.0) (2026-12-24)

**Status:** Accepted
**Context:** 飞书原地 patch 卡片不会触发新消息提醒，用户收到 allen-studio 任务回复但无提醒；用户要求聊天有任务运行时发过去的普通文字作为 side question，不打断主任务也不排队；手机打开本机 Allen Studio 网页遇到 localhost Host/Origin 校验和前端硬编码 127.0.0.1 API 地址。
**Decision:** ① finished 事件中对 succeeded/failed 且运行时长达到 feishuBridge.notifyFinishMinSeconds（默认 10 秒，0 为全部）的任务，向匹配工作区的 chat_id 通知群发送新的顶层 notifyCard 完成/失败提醒（含任务摘要/耗时/错误，应用 mobile-lan 链接改写）；短任务只 patch 原卡片。② 普通文本（非命令/非切换/非引用）到达时若该聊天/话题已有 running 任务，则走 handleSideQuestion：回复 ack 卡片并异步启动独立只读 Agent 进程（Claude --permission-mode plan；Codex -s read-only；custom 用原 custom 命令），附主任务原请求、最近步骤与日志路径，结果 patch 到单独 Side question 卡片；不创建 Task、不占用队列、不共享主任务 session/进程。③ 新增 scripts/mobile-lan-proxy.mjs 反向代理（监听 127.0.0.1:(external+30000)，改写 Host/Origin、CORS ACAO 与 HTML/JSON 中 loopback URL），配合 Windows portproxy + LocalSubnet 防火墙；mobile-lan.json 映射 3978/8080/8791-8794 到 13978/18080/18791-18794。
**Trade-offs accepted:** Side question 使用独立只读会话，不能写入文件或修改主任务上下文，回答依赖主任务摘要/最近步骤/日志（看不到主任务未写入日志的内部状态）；完成提醒可能给长任务多一条消息（阈值可调 0 关闭距离）。Allen Studio 本地服务仍校验 localhost Host/Origin，手机访问依赖 mobile-lan-proxy 服务常驻；自动模式拦截了 systemd enable，尚未启用与端到端手机验证。

## DR-007 — 卡片更新抗卡顿与超时（v0.19.1） (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈任务完成消息很久才到飞书；排查发现旧版卡片进度 patch 无限排队（一次慢请求后最终 patch 可能延迟到 100s+），且飞书 SDK 默认请求无超时；同时本机时钟比标准时间慢约 30s，使任务时间与飞书消息 create_time 对比出现固定偏移，但主因是网络慢请求排队。另飞书引用续聊跑在独立 headless CLI 进程，无法注入已打开的 VS Code Claude/终端 TUI。
**Decision:** OpenApiTransport 自建 httpInstance 给所有飞书 API 请求加 12s 超时，并在 >=4s 或失败时记桥日志；doFlushCard 改为单飞合并（cardFlushing + cardDirty：进行中只标 dirty，完成后最多再以最新状态发一次），消除进度 patch 队列；sendInitialCard 的 replyCard 失败时回退顶层 sendCard；sendCompletionAlert 每目标失败重试一次。README 说明引用续聊会写入同一 session 记录但不会实时注入原生聊天界面。
**Trade-offs accepted:** 单次慢 patch 最多阻塞终态更新约 12s（随后重试/合并），并发多个群卡片时串行 patch 仍较慢；引用续聊在桌面聊天界面非实时可见是架构限制，只有重新打开/恢复会话或飞书卡片可见。

## DR-008 — 引用 VS Code Claude 通知卡投递到 VS Code 聊天界面 (v0.20.0) (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈通过引用发给桌面端的消息有的不出现在 VS Code/终端聊天界面；桥原先用 headless claude -p --resume 续接，只在磁盘追加 transcript，不注入已打开的 VS Code Claude chat UI。
**Decision:** 对 quotedContext 且 source=vscode、agent=claude、带 sessionId 的引用续聊，默认启用 feishuBridge.deliverQuotedToVsCodeChat：Bridge 调用 deliverClaudeChat 回调，由扩展按工作区找到持有它的 VS Code 窗口（本窗口直接执行，其他窗口经 WindowAgent 新端点 POST /claude-chat；remoteExec.invokeClaudeChatOnWindow 带 token 调用），在目标窗口执行 vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, prompt)，并在飞书回复『💻 已投递到 VS Code Claude 聊天』确认卡；不创建 headless task。投递失败/无目标窗口/未装扩展时回复橙色提示并回退原 enqueueQuotedContextFollowup；终端 Claude/Codex 通知卡仍走后台续接。设置 deliverQuotedToVsCodeChat=false 可关闭。
**Trade-offs accepted:** 依赖 Claude Code VS Code 扩展未公开命令 claude-vscode.editor.open 的参数行为（未重载端到端实测）；只能覆盖 VS Code Claude 会话；投递后该消息不进入桥任务列表/进度卡片（由 Claude 扩展与 Stop Hook 通知结果）。

## DR-009 — VS Code 投递改用 Claude 终端通道 (v0.20.1，取代 v0.20.0) (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈 v0.20.0 投递提示成功但 VS Code 没有返回任务消息。查证 claude-vscode.editor.open(sessionId, initialPrompt) 不会提交 prompt：webview 只把 initialPrompt 填进输入框不发送；且当会话已打开时 createPanel 直接提示『Session is already open. Your prompt was not applied — enter it manually.』并忽略 prompt（06:25 投递会话 6e9a8704 后 transcript mtime 仍是 06:22，无新条目；05:55 会话 8a030c8f 同理）。
**Decision:** deliverClaudeChatInThisWindow 改调用 Claude Code 扩展的终端打开命令：vscode.commands.executeCommand('claude-vscode.terminal.open', prompt, ['--resume', sessionId], 'bottom')，由扩展在目标窗口集成终端启动 并真正提交消息，终端中可见整轮对话，结束后 Stop Hook 推回结果通知卡；飞书确认卡改为『💻 已投递到 VS Code Claude 终端』，失败仍回退后台任务。同步测试在 hook 用例中清除父进程 FEISHU_BRIDGE_TASK_ID 保证桥任务内跑测试也隔离。
**Trade-offs accepted:** 消息显示在 VS Code 集成终端的 Claude Code 会话而非 Claude 聊天面板（面板无可用自动发送接口）；终端会话用同一 sessionId 独立进程 resume，若该会话同时打开在其他地方可能有并发写入；打开终端需要 Claude CLI 在 PATH 且 Claude 扩展已激活，失败自动回退后台任务。

## DR-010 — 终端完成通知卡也投递到对应终端会话 (v0.20.2) (2026-12-24)

**Status:** Accepted
**Context:** v0.20.1 只把 source=vscode 的 Claude 完成卡片投递到 VS Code 集成终端；引用 source=terminal 的 Claude/Codex 完成卡仍走后 headless resume，消息不出现在原终端里。用户要求也能投递到 terminal 对应聊天。
**Decision:** 扩展投递逻辑按 source/agent 分流：① source=vscode,agent=claude 保持 claude-vscode.terminal.open；② source=terminal,agent=claude 读取 ~/.claude/sessions/<pid>.json 找到该 sessionId 的活进程，若该进程是本窗口某个 VS Code 集成终端的后代且 status=idle，则 terminal.sendText(prompt, true) 直接输入原终端会话；否则（非 VS Code 终端/忙碌/已关闭）在 VS Code 集成终端用 claude-vscode.terminal.open（cwd 恰为打开的工作区根）或 createTerminal+claude --resume <id> <prompt> 恢复；③ source=terminal,agent=codex 用 createTerminal 在 cwd 运行 codex resume <threadId> <prompt>。新增 core/terminalDelivery.ts（会话查找、/proc 进程树匹配、prompt 单行化、shell 引号与恢复命令构建）；QuotedDeliveryRequest/Result 经 Bridge→扩展→WindowAgent 远程端点透传 agent/source/mode；终端源失败提示『⚠️ 终端会话投递失败，改走后台任务』并回退原 headless 续接；deliverQuotedToVsCodeChat 复用同一开关。
**Trade-offs accepted:** 只对 status=idle 的会话直接 sendText，避免在权限/信任弹窗上误按回车；忙碌或外部终端会走恢复终端（独立进程 resume 同一 session，可能有并发写入/占用冲突）。Codex 终端无进程↔threadId 映射，不能像 Claude 那样命中原终端，只能新开恢复终端；终端 live send 依赖 Linux /proc 与 ~/.claude/sessions 私有注册表，跨平台/版本变动会失败并回退。内部跨会话 UDS messaging 试过，消息会被 crossSessionInbound 策略 hold 等人工批准，不适合作自动投递。

## DR-011 — VS Code Claude 引用投递改为原聊天界面 stdin 注入 (v0.20.3) (2026-12-24)

**Status:** Accepted
**Context:** v0.20.0 调 claude-vscode.editor.open(sessionId,prompt) 只把文字填进输入框不发送；v0.20.2 改用 claude-vscode.terminal.open 投递到集成终端，用户明确要求投递到右侧/原 Claude 聊天窗口而不是 VS Code 终端。
**Decision:** VS Code Claude 完成通知卡的引用投递改为：目标窗口 WindowAgent 读取 ~/.claude/sessions/<pid>.json 列出同 sessionId 的 interactive 进程，过滤 entrypoint=claude-vscode，并在本扩展宿主 process._getActiveHandles() 的 ChildProcess 中按 pid 找到活跃聊天进程，直接向 child.stdin 写入 Claude Code 扩展同款 stream-json user 帧（type=user, session_id='', message.role=user, content=[{type:text,text:prompt}], parent_tool_use_id=null + 换行）；CLI 以 --replay-user-messages 启动会回显用户消息，聊天 UI 原界面显示并执行。无活跃进程时先 claude-vscode.editor.open(sessionId) 打开/聚焦并等待最多 5s 找子进程再注入；仍失败返回错误回退 headless，不再对 source=vscode 走终端。终端 source=terminal 的 Claude/Codex 投递保持 v0.20.2 终端逻辑。
**Trade-offs accepted:** 依赖 Claude Code 扩展未公开的 stream-json stdin 协议与 process._getActiveHandles 内部 API（版本升级可能变化）；必须在目标窗口扩展宿主内有活跃 claude-vscode 聊天子进程或可被打开；终端 source 仍走终端；同一 session 若另有终端 CLI 同时运行（如旧版误投递进程）可能并发写同一 transcript。

## DR-012 — 终端源引用续聊投递回原终端会话（v0.20.4） (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈飞书引用 terminal CLI 完成通知卡续聊时，消息被投递到 VS Code 集成终端和右侧插件栏会话，而原终端正在聊的 CLI 会话收不到（v0.20.2/0.20.3 的 fallback 会在 VS Code createTerminal 或调用 claude-vscode.terminal.open）。
**Decision:** source=terminal 分支不再 openResumedTerminal/claude-vscode.terminal.open：① Claude 会话 idle 且在 VS Code 集成终端时仍 terminal.sendText；② 外部终端/忙碌会话用 ~/.claude/sessions/<pid>.*.key 的 peerToken 连 messagingSocketPath（cc-socks/<pid>.sock），发 auth + user 帧，直接进入原终端 Claude CLI 会话，要求目标 settings crossSessionInbound=accept（install-local.sh 备份后自动写入）；③ Codex 用官方 codex queue --thread <id> --message <prompt> 排队到原终端会话；找不到活会话或失败返回错误，由 Bridge 回退后台 headless 续接。新增 terminalDelivery 的 peer token/settings 检查/帧构造/UDS 投递/codex queue 与单测（49 项通过）。
**Trade-offs accepted:** Claude 跨会话消息依赖未公开的 cc-socks 协议与 ~/.claude/sessions/*.key，版本升级可能变化；crossSessionInbound=accept 允许本机其它 Claude 会话免审批向本会话投递消息，安全性需接受（项目 settings 可 hold 收紧）；codex queue 需要 codex CLI 0.179+ 且有本地线程库；原会话已退出时不再新开 VS Code 终端，而是回退后台任务。

## DR-013 — 飞书终端投递在 TUI 中显示为 @飞书会话（v0.20.5） (2026-12-24)

**Status:** Accepted
**Context:** v0.20.4 通过 Claude Code 本地 cc-socks 通道投递到原终端会话后，TUI 把消息渲染为『Another Claude session sent a message』，用户反馈希望显示为『飞书会话』。抓包真实 peer 帧发现 Claude Code 会对 user 帧 content 里的 <cross-session-message from=... from-name=... from-mode=...> 信封按 from-name 渲染。
**Decision:** terminalDelivery.buildClaudePeerFrames 的 user 帧 content 改由 buildClaudePeerMessageContent 包一层 <cross-session-message from="feishu" from-name="飞书会话" from-mode="prompting">...</cross-session-message>（嵌套的 cross-session-message 标签做转义，from-name 清洗），TUI 显示为『› Message from @飞书会话: …』；实际发给模型的 transcript 外层仍由 Claude Code 标注为跨会话消息（安全提示保留）。版本 v0.20.5，测试与 README 同步。
**Trade-offs accepted:** 依赖 Claude Code 对 cross-session-message 信封的未公开渲染规则（版本升级可能变化，失败时退回普通 peer 显示）；仅改变终端 TUI 的发送方显示，模型侧仍收到 Claude Code 的跨会话安全包装；未在 bypassPermissions 目标会话上重测信封显示（同一投递通道此前已由终端会话实测通过）。

## DR-014 — 飞书收发可靠性：统一重试+uuid 幂等、断线补拉、重连看门狗（v0.20.6） (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈与飞书通讯经常延迟或丢包。排查：飞书长连接断线期间事件不补发；SDK 重连间隔由服务端下发可能很长且无 pingTimeout；notify/初始卡片无重试（曾有 503 丢卡）；send/reply 未用飞书 uuid 去重；卡片合并刷新遇慢请求最多延迟 ~12s。
**Decision:** ① 传输层统一 runWithRetry（网络错误/超时/429/5xx/飞书限流码，0.6s+1.8s 重试两次），sendCard/replyCard 每次逻辑发送生成 32 位 uuid 交给飞书去重，patchCard 幂等重试；移除 bridge 层重复尝试。② last-seen.json 持久化 lastSeenMs 与最近 300 条已处理消息 ID；首次连接（含重载后主窗口）与断线重连后经 im.chat.list+本地已知会话（notification targets、chat-prefs、任务 chatId）逐会话 im.message.list 补拉最多回溯 30 分钟的用户 text/post/audio 消息，按 ID 去重后进入正常 handleIncomingMessage 流程。③ WSClient 加 handshakeTimeoutMs=10000、wsConfig.pingTimeout=30；断线/出错后 20s 未恢复则关闭旧 WSClient 重建；连接建立时日志记录服务端下发的 ping/重连间隔/随机延迟参数。
**Trade-offs accepted:** 补拉会重新执行断线期间用户发来的普通文字任务（这正是目的，但超过 30 分钟的旧消息不执行）；卡片按钮回调（card.action.trigger）断线期间无法补拉；自动重连看门狗重建连接可能在服务端短暂抖动时多建一次连接；sendCard 依赖飞书 uuid 去重时间窗；重试采用固定 0.6s/1.8s 退避不是指数级。

## DR-015 — Codex/Antigravity 终端完成通知：接入 Stop hook（v0.20.7） (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈飞书只能收到 Claude 的完成通知，收不到工作区里 Codex / Antigravity 的。排查：Claude 有 ~/.claude/hooks/feishu-stop-notify.py Stop hook；Codex 只有旧 notify 配置（未观察到生效，且当前 Codex Plus 账号额度用尽无法完成成功回合验证）；Antigravity 完全没有通知 hook；另外 Bridge 的 TaskManager 不支持 agent=antigravity，引用 Antigravity 卡片续聊会落到 custom 命令。
**Decision:** ① 新增 scripts/feishu-agent-notify.py（--agent codex|antigravity）：读 Stop hook stdin JSON，取 cwd/session_id/conversationId 与最终回复（Codex 用 last_assistant_message/transcript；Antigravity 用 transcriptPath 的 PLANNER_RESPONSE），调用 feishu-bridge notify --agent <agent> --source terminal --session-id <id> --workspace <cwd>；跳过 FEISHU_BRIDGE_TASK_ID；Antigravity 始终输出 {"decision":"allow","reason":""}。与旧 feishu-codex-notify.py 用 ~/.local/state/feishu-vscode-bridge/notify-dedup.json 按 session/turn 去重。② 新增 scripts/install-notify-hooks.py 并接入 install-local.sh：Claude Stop 缺 feishu-stop-notify 时补、Codex ~/.codex/hooks.json Stop 追加 feishu-agent-notify --agent codex、Antigravity ~/.gemini/config/hooks.json 命名 hook feishu-bridge-notify.Stop 追加 --agent antigravity；幂等、保留已有 hook、改前备份。③ TaskManager/agentParsers 新增 antigravity：agy --output-format stream-json --dangerously-skip-permissions [--conversation <id>] -p=prompt，解析 init/step_update/result；side question 用 agy --mode plan。版本 0.20.7；57 项测试通过。
**Trade-offs accepted:** Codex Stop hook 与旧 notify 并存靠文件去重（90s window，session/turn 缺失时用摘要兜底）；Codex hooks.json 改动后不走 brain switch 的手动启动可能弹一次 Hooks 信任确认；Antigravity Stop hook 依赖 CLI 的 hooks Stop 事件（1.6.4 已实测能触发并已收到 allen-studio 的真实通知）；Codex 成功回合因额度用尽未能实机端到端验证；Antigravity 续聊走 headless agy 而非投递原 TUI。

## DR-016 — 区分 VS Code 内 Antigravity/Codex 与终端来源，修复 VS Code 消息漏进 terminal-cli 群 (v0.20.7) (2026-12-24)

**Status:** Accepted
**Context:** 用户反馈 VS Code 的 Antigravity 会话完成消息传到了飞书 terminal-cli 群。根因：feishu-agent-notify 对 Antigravity 一律把 source 写成 terminal，桥的 updateTerminalWorkspaceFile 把 terminal-cli 虚拟工作区路径改写成该会话 cwd（allen-studio）；同时 terminal-cli 群绑定 @terminal-cli 解析到该路径，于是后续/本次通知都匹配到了 terminal-cli 群，标题还错写为（终端）。
**Decision:** ① 脚本按 Antigravity payload 的 transcriptPath/artifactDirectoryPath（~/.gemini/antigravity/brain = VS Code 扩展 hub；~/.gemini/antigravity-cli/brain = 终端 CLI）和祖先 agy --hub 参数判断来源，Codex 按最近祖先 codex 进程是否 app-server 判断；VS Code 来源用 source=vscode、标题「完成 · 目录」、来源写 VS Code；终端来源保留（终端）并允许更新 terminal-workspace。② Bridge.notificationTargets(workspacePath, source) 对 source 存在且非 terminal 的通知跳过绑定 @terminal-cli 的群（即使虚拟路径与真实工作区路径相同）。③ 恢复被误写的 data/terminal-workspace.json 为 /home/allen；新增 3 个测试（来源判断、跨脚本去重、terminal-cli 过滤），共 60 项全过；版本维持 0.20.7 并重新安装。
**Trade-offs accepted:** 来源判断依赖 app_data_dir 路径与祖先进程参数（Antigravity/Codex 升级可能变化，兜底回退 terminal）；终端 CLI 恰好在某真实工作区目录运行时，该工作区的普通群与 terminal-cli 群都会收到终端通知（沿用原设计）；旧扩展 0.20.6 重载前仍无 terminal-cli 过滤（但脚本改为 vscode 且路径已恢复，通常不会误投）。

## DR-017 — 任务概述 + 额外虚拟工作区（v0.21.0） (2026-12-25)

**Status:** Accepted
**Context:** 用户要求所有回复给飞书的消息都增加任务概述（知道消息是干嘛的），并把 allen-agent-brain 与 feishu-bridge 加入桥的工作区列表。原 completion 通知只有来源/工作区/assistant 回复，任务卡只写“任务”；工作区列表只来自打开的 VS Code 窗口 + terminal-cli。
**Decision:** ① 统一任务概述：cards.ts 增加 taskOverview；taskCard/logCard/完成提醒/Side question/引用续聊与投递确认/停止回复/引用上下文 /status 都显示“任务概述”；notifyCard 支持 taskSummary，始终在正文顶部渲染一次“任务概述”（正文已有则不重复），并在标题追加简短概述；NotifyInput/HTTP /notify/CLI notify 增加 taskSummary / --task-summary。② Hook 提取本轮用户请求：Claude stop hook、Codex/Antigravity stop hook、旧 Codex notify 从 transcript / input-messages 提取最后真实用户文本（跳过 isMeta/tool_result、Codex 注入 AGENTS.md、Antigravity USER_REQUEST/ADDITIONAL_METADATA 包装），写入正文并传 --task-summary；QuotedContext 持久化 taskSummary。③ 新增 data/extra-workspaces.json 固定目录虚拟工作区（core/workspaces.ts loadExtraWorkspaces，支持字符串或 {name,path}、~、跳过缺失/重复/terminal-cli）；WorkspaceInfo 增加 virtualKey，terminal-cli 仍用 @terminal-cli，固定虚拟工作区用路径作绑定键；面板与 /ws 动作按 workspaceByKey 解析，任务无 windowId 在主窗口本地执行。已 seed allen-agent-brain 与 feishu-bridge 两项。版本 0.21.0，63 项测试通过并 install-local 到 VS Code Server。
**Trade-offs accepted:** 概述取自原始用户请求的首 300 字符（单行化），不做 LLM 总结；transcript 最多读末尾 16MB，超长会话或找不到用户文本时显示“未读取到任务内容”；旧版运行中的桥忽略 taskSummary 字段但 hook 已把概述写进正文；固定虚拟工作区需要在 data/extra-workspaces.json 维护且目录必须存在；VS Code 窗口重载后才会加载 0.21.0 的扩展侧卡片/工作区逻辑。

## DR-018 — VS Code Antigravity 引用投递走本地 hub Connect RPC，回退带 app_data_dir profile（v0.21.1） (2026-12-25)

**Status:** Accepted
**Context:** 用户引用 VS Code Antigravity 完成通知卡发『修掉存在的问题吧』，桥按 source=vscode/agent=antigravity 走后台 headless agy --conversation 162066de… 报 failed to send message: not_found: trajectory not found；根因是 VS Code 扩展 hub 使用 ~/.gemini/antigravity（--app_data_dir=antigravity），而 headless CLI 默认 ~/.gemini/antigravity-cli。
**Decision:** ① 新增 src/core/antigravityDelivery.ts：扫描 ~/.gemini/antigravity/daemon/hub_*.json，按 hub 进程 cmdline 的 --add-dir 匹配工作区（仅 --hub 且 --app_data_dir=antigravity），通过本地 Connect JSON RPC 调 SendUserCascadeMessage（与 Antigravity 聊天输入框同接口）；发送前用 GetConversationMetadata 取步数、GetCascadeTrajectorySteps(FULL) 从末尾分批反向找上一轮 userInput.userConfig/userAgentSpec，沿用原模型/planExecute 配置（缺失时 GetCascadeModelConfigData 默认模型）。② Bridge.canDeliverQuotedContext 允许 source=vscode+agent=antigravity；extension deliverClaudeChatInThisWindow 对 antigravity 调 hub 投递，成功回复「💻 已投递到 VS Code Antigravity 聊天」，失败回复「⚠️ VS Code 聊天投递失败，改走后台任务」并回退。③ Task/TaskInput 增加 sessionSource（quoted context/retry 传递）；TaskManager antigravity 在 sessionSource=vscode 时给 agy 加 --app_data_dir=antigravity（终端仍默认 antigravity-cli）。版本 0.21.1，新增 3 项测试共 66 项全过，tsc/build/install-local 完成。
**Trade-offs accepted:** 依赖 Antigravity 本地 hub 的未公开 Connect RPC 与 daemon 注册文件格式，Antigravity 升级可能变化；hub 仅在对应 VS Code 窗口打开过 Antigravity 面板时存在，否则回退 headless；发送沿用上一轮完整 userConfig（约 4KB），会话无历史用户 config 时退回默认模型；回退路径 headless --app_data_dir=antigravity 尚未实机端到端验证。

## DR-019 — v0.22.0 — 完整日志、去重通知、自检与安全加固 (2026-12-25)

**Status:** Accepted
**Context:** 用户反馈：① 日志被截断；② 经常重复收到同样的消息（核查发现 Antigravity 同一用户轮次的多个 Stop 事件会连续发多张相同任务概述的卡片，Claude Stop hook 无去重，入站事件在重载/补拉后也可能重复执行；task.result 截到 20000、Hook 回复截到 2600、/log 只显示末尾 3500 字符）；③ 按 Gemini 桌面端调研实施优化。调研确认现有 HTTP API 已有 Bearer token、长连接由主窗口独占，故不重复实现；采用可落地的 P0/P1 项。
**Decision:** ① 完整日志：Hook 移除 2600 截断；Bridge 通知/完成提醒按 9000 字节分卡最多 4 条、超过 36KB 自动上传文件消息（OpenApiTransport.sendFile 经 im.file.create + message.create msg_type=file，MockTransport 记录 file）；/log、GET /tasks/:id/log、feishu-bridge log 返回完整日志（小日志分卡、大日志预览+附件），任务 result 不再截 20000，getLog 默认全文，maxResultChars 默认 2500→6000 且按 16KB UTF-8 预算裁剪。② 去重：入站事件对持久化 recentIds(1000) 判重后再处理；Hook 传 --turn-key（Claude 用户消息 uuid / Antigravity USER_INPUT step+时间 / Codex turn_id 或用户消息哈希），Bridge 持久化 notify-turns.json 并在同 turn-key 后续通知时 patch 原卡片而非新发消息，完全相同的重复 Hook 额外本地内容去重；完成提醒每任务只发一次。③ 自检/优化：/doctor + GET /doctor + feishu-bridge doctor，/diff [任务号] 显示 git status/diff --stat，Claude Side question 带 --resume+--fork-session，Windows 停止/超时用 taskkill /T（force 加 /F）清理进程树。④ 安全：本地 API 校验 Host 仅允许 127.0.0.1/localhost/::1；通知/文本卡片/日志文本统一 redactSecrets 脱敏常见密钥。版本 0.22.0，73 项测试通过，已 install-local 到 VS Code Server 并更新 ~/.claude/hooks/feishu-stop-notify.py。
**Trade-offs accepted:** 入站判重先记 ID 再处理，处理前异常会丢失该消息（与既有 Bridge seen 行为一致）；同 turn-key 的最终更新只 patch 卡片不触发新的飞书消息提醒（每轮只提醒一次）；超过卡片上限的日志/内容以预览卡片+文件附件发送，文件上传接口未对真实飞书端到端验证；脱敏只覆盖高置信度密钥模式；/diff 反映工作区当前全部未提交变更而非仅本任务改动；CardKit 流式卡片、远程权限审批、Reaction/折叠面板、Daemon+SQLite、Worktree、截图多模态等调研项尚未实施。

## DR-020 — v0.22.1 热修复：不重载旧扩展时用设置+Hook 侧合并消除重复消息 (2026-12-25)

**Status:** Accepted
**Context:** 用户不想解锁/重载 VS Code，但运行中的仍是 v0.21.1 扩展。需在不重载扩展的前提下立即消除两类重复：① 长任务完成时任务卡片 patch + 顶层完成提醒重复；② Antigravity/Claude/Codex 同一用户轮次多次 Stop 通知。
**Decision:** ① 通过 VS Code Machine settings（~/.vscode-server/data/Machine/settings.json，备份 .bak-feishu-*）把 feishuBridge.notifyFinishMinSeconds 设为 9999999；bridge.log 确认热应用『检测到配置变更，正在应用…』，旧扩展 sendCompletionAlert 不再发顶层重复提醒。② 新增 scripts/feishu_hook_common.py 并接入三个 Stop Hook：检测 runtime.json 版本 <0.22.0 时，首次仍调用 feishu-bridge notify 并从 stdout 解析 message_id（om_...）存入 ~/.local/state/feishu-vscode-bridge/hook-turns.json；同一 turnKey 的后续通知直接用凭据（~/.feishu-vscode-bridge/credentials.json，经 tenant token）PATCH 原卡片更新内容，不再发新消息；等 runtime ≥0.22.0 自动改交桥的 --turn-key 合并处理。已同步 ~/.claude/hooks/ 副本并更新 install-local.sh 拷贝 helper；73 测试通过。
**Trade-offs accepted:** 依赖 credentials.json 存在且 PATCH 接口可用，失败会回退 CLI 发送（可能产生重复）；多目标通知只保存首个 message_id；直接 PATCH 不更新 bridge quoted-contexts 的标题/概述（续聊仍可用）；notifyFinishMinSeconds 极大值会同时抑制未来 v0.22.1 的无卡片群兜底提醒，重载后可按需恢复为 10；hook 侧补丁是旧桥期间的兼容层。

## DR-021 — 后续变更优先热生效（热启动），扩展宿主改动攒批重载 (2026-12-25)

**Status:** Accepted
**Context:** 用户明确要求：以后需要重载 VS Code 的都用热启动，不想解锁/重载窗口；本次通过 Machine settings 热应用配置 + Hook 侧脚本合并实现了旧扩展不重载修重复消息。
**Decision:** 以后优先把改动放在无需重载即可生效的层：Hook 脚本（~/.claude/hooks、~/.local/bin 符号链接，每次调用新进程）、feishu-bridge CLI/外部 helper 脚本、VS Code settings（通过 getSettings + onDidChangeConfiguration 热读，如 notifyFinishMinSeconds）、~/.feishu-vscode-bridge/data 下状态/配置；能热修的先热修并验证日志。确实必须改扩展宿主代码（src/extension.ts 与打包进 dist/extension.js 的 src/core/*）时：明确告知无法真正热重载（VS Code 无官方扩展热重载），把多个扩展改动攒批到一次重载，未重载期间尽量用 Hook/CLI/settings 兼容层先盖住问题；不要通过 kill 扩展宿主冒充热启动。长期方向：把核心逻辑下沉到可独立重启的 sidecar/daemon，扩展只保留 VS Code API 胶水，以便以后核心逻辑热启动。
**Trade-offs accepted:** 扩展宿主内代码改动在重载前不生效；兼容热修可能产生额外维护层（如 hook patch fallback）；攒批 reload 意味着修 bug 可能延迟到用户方便时；sidecar 架构需要一次初始重载与更多迁移工作。

## DR-022 — v0.23.0 — 独立执行核心 daemon/sidecar（长期方向首期） (2026-12-25)

**Status:** Accepted
**Context:** 按 AGENTS.md/DR-021 长期方向，把核心逻辑下沉到可独立重启的 sidecar，使以后核心更新可热启动、无需重载 VS Code；当前运行扩展仍为旧版，首次启用新增 daemon 模式需要一次重载来引入。
**Decision:** ① 新增 src/core/daemonHost.ts（DaemonHost：加载 daemon-settings.json+credentials.json、构造并启动 Bridge、从 registry 构建多窗口/extra/terminal-cli 工作区、execRemote 经 WindowAgent、deliverClaudeChat 经 WindowAgent /claude-chat、POST /admin/settings 热更新、/admin/restart-transport、orphan 60s 无窗口且空闲退出、写 handoff.request 让旧内嵌窗口释放锁/不回抢）。② 新增 src/core/daemonClient.ts（DaemonClient：轮询 /status + /tasks 缓存、任务详情/日志/停止/重试/派发/notify/mock incoming/设置同步/重启连接；spawnDaemonProcess 用 ELECTRON_RUN_AS_NODE+detached）；src/daemon.ts 为独立进程入口（写 bridge.log，SIGTERM 优雅退出）。③ Bridge 增加 daemon 标记、/status 的 daemon/canNotify、/admin/settings 与 /admin/restart-transport、runtime.json daemon 标记；TaskManager 在 localWindowId 为空（daemon）时把带 windowId 的任务路由到对应窗口。④ extension.ts：feishuBridge.useDaemon 默认 true，启动时 ensureDaemonRunning（lock 互斥、探测复用、失败回退内嵌），桥客户端统一走 Bridge|DaemonClient；UI 状态/树/命令改为 async 调用并优先适配 daemon；新增命令 agentFeishuBridge.restartDaemon；fs.watchFile(dist/daemon.js) 在空闲时自动热重启 daemon（任务运行中则等待空闲），deactivate 不停止 daemon；showLog 读取 bridge.log 尾。⑤ esbuild 增加 dist/daemon.js；package 0.23.0；新增 3 项 daemon 测试（独立核心 HTTP/任务/通知/设置、WindowAgent 路由、真实子进程启动+SIGTERM），共 76 项全过；已 install-local 0.23.0（含 dist/daemon.js）。
**Trade-offs accepted:** 扩展宿主 UI/胶水（extension.ts/daemonClient 接口）变化仍需重载；首次引入 daemon 需一次重载；daemon-settings.json 含 App Secret 以 0600 写入本地数据目录（与现有 credentials.json 同级权衡）；旧版内嵌窗口与 daemon 并存时依赖 handoff.request/超时迁移，切换瞬间可能短暂双连接/任务被中断；daemon 测试删除/旧锁清理为 best-effort；Windows 非 WSL 的 detached daemon 生命周期未实机验证。

## DR-023 — 任务卡片与投递确认标注会话是新建还是续接（v0.24.0） (2026-12-25) (2026-12-25)

**Status:** Accepted
**Context:** 用户询问引用续聊到底是同一会话还是重开了会话；原任务卡片只在启动后显示会话 id，投递确认卡也只写会话 id，没有说明本次是新建会话还是续接已有会话。
**Decision:** Task 新增 sessionMode（new|resume）与 resumedSessionId：enqueue 按显式 resumeSessionId 或当前 chat/scope+workspace+agent 记住的会话预测，startTask 启动前按实际会话记忆重新判定。taskCard/logCard、任务完成提醒、引用续聊路由卡均渲染“会话：🆕 新建会话”或“♻️ 续接会话 <id>…（未新建会话）”；引用 VS Code/终端完成通知卡的直接投递确认固定写“♻️ 续接会话 …（未新建会话）”；任务日志开头与任务摘要 API 同步暴露 sessionMode/resumedSessionId。版本 0.24.0。
**Trade-offs accepted:** 标注只反映飞书桥自身决策（是否带 --resume 或投递到既有会话），不能保证底层 Agent/VS Code 扩展内部没有另行打开新 UI 会话；旧版持久化任务没有 sessionMode，卡片显示“未记录是否新建”；该改动位于扩展宿主打包代码，当前运行窗口仍是 v0.21.1，需要重载窗口一次到 v0.24.0（同时首次启用 v0.23.0 daemon 模式）才生效。

## DR-024 — v0.25.0 — 电脑侧网页/视频可在飞书打开（文件网关 + file:// 链接改写） (2026-12-25)

**Status:** Accepted
**Context:** 用户反馈电脑侧生成的网页和视频需要能从飞书打开。核查：网页 loopback URL 已由 mobile-lan.json ports 映射改写（13978/18080/18791-18794 经 Windows portproxy 可达）；但任务结果/通知里的本地交付物是 file:///home/allen/videos/...（如 film.mp4、shots-*.jpg），飞书无法打开；/log 原始日志也未改写。
**Decision:** ① 扩展 data/mobile-lan.json 增加 files 配置：{enabled:true, externalPort:18793, prefix:'/_files/', roots:['~/videos']}。② scripts/mobile-lan-proxy.mjs 在已映射的 18793 代理入口拦截 /_files/：白名单 roots 内静态文件服务，支持 HEAD/Range 206 视频流、MIME/inline 下载头、中文/空格路径；拒绝 .. 穿越/白名单外（404）、无目录列表；并将 HTML/JSON 响应里的 file:// 与 markdown 绝对路径改写为网关 URL。③ src/core/mobileLinks.ts 增加文件链接改写（file://、markdown 中带字面空格的 file 链接、指向 roots 的 markdown 绝对路径），rewriteLoopbackUrls 统一调用；任务卡片/通知/完成提醒自动生效；Bridge.buildLogPayload 对 /log 文本也应用 rewriteMobile。④ scripts/feishu_hook_common.py 新增 rewrite_mobile_links 并接入 Claude/Stop、Codex/Stop、Codex legacy 通知（热生效层，旧扩展运行期间即可把通知中的视频/网页链接改写），同步 ~/.claude/hooks；install-local.sh 拷贝 helper。⑤ 版本 0.25.0，新增 mobileLinks 文件网关单测，总 77 项全过；build/install-local 完成；smoke 验证：Windows 访问 http://192.168.1.5:18793/_files/.../film.mp4 HEAD 200 video/mp4、Range 206 100B，穿越/越界 404，原有 18793 页面仍 200。
**Trade-offs accepted:** 文件网关复用已放行的 18793 端口（位于 Allen Studio 页面映射上，前缀 /_files/ 拦截），无需新增 Windows 端口转发/防火墙；仅暴露 mobile-lan.json files.roots 白名单目录（默认 ~/videos），加入新目录需重启代理服务；手机需与电脑同局域网（沿用现有 mobile-lan 前提）；任务卡片/日志改写需重载到 v0.25.0 才生效，Hook 通知改写已热生效；大视频直接经 WSL/Windows 代理流式传输，未做鉴权（与现有 LAN 页面一致）；未做云隧道/公网访问。

## DR-025 — v0.26.0 — Agent 决策选项推送飞书可点选择卡片（ask + AskUserQuestion Hook） (2026-12-26)

**Status:** Accepted
**Context:** 用户提出：中间需要我决策选择的可以给我选择框；agent需要我决策的选项需要推送到飞书给我选项卡选择。现状：飞书桥 headless 任务未暴露 AskUserQuestion，助手只能在文字里列编号选项；飞书卡片按钮回调（card.action.trigger）和鉴权已有。需要让任意 Agent（Claude Code/Codex/Antigravity/headless 任务）需要用户决策时，把选项推成飞书可点选择卡片并拿回点选结果。
**Decision:** ① 核心（src/core/types.ts、cards.ts、bridge.ts）：新增 Ask 领域模型与 askCard（pending 显示问题/说明/选项+按钮，answered/expired/cancelled 原地更新为结果卡）；Bridge 新增 ask()（校验选项 1–8、目标按 --target / 任务所在聊天 + 工作区绑定通知群解析、发送卡片、持久化 data/asks.json，默认最长等待 1800s 超时后过期并 patch 所有镜像卡片）、answerAsk（卡片回调 act=ask，沿用 allowedOpenIds 鉴权，记录选项/操作人/时间，唤醒等待请求并同步更新其它卡片副本）、cancelAsk、summarizeAsk，/doctor 显示待选择数量；新增 HTTP API POST /ask、GET /ask/:id、GET /asks、POST /ask/:id/cancel。② CLI：feishu-bridge ask <问题> --option "标签|说明"（可多次）[--detail] [--timeout 540] [--workspace] [--target] [--agent] [--session-id] [--source] [--no-wait] [--json]，任务内自动带 FEISHU_BRIDGE_TASK_ID 定位聊天；阻塞至点选并输出『用户已在飞书选择：<标签>』（超时退出码 3、取消退出码 4），ask-status 查询状态。③ Claude Code 集成：新增 PreToolUse Hook scripts/feishu-ask-hook.py（matcher AskUserQuestion），把 questions/options 调 feishu-bridge ask 推送到飞书，点选后以 hookSpecificOutput.permissionDecision=deny + permissionDecisionReason 返回所选答案让模型继续；默认等待 180s，多选/失败/超时静默回退本地 UI；install-notify-hooks.py 幂等写入 ~/.claude/settings.json（保留已有 hook、备份），install-local.sh 复制脚本。④ /help 与 README 更新，项目 AGENTS.md 与全局 AGENTS.md 写入『需要用户决策时优先推选择卡片』规则。⑤ 版本 0.26.0，新增 3 项测试共 80 项全过，typecheck/build/py_compile/install-local 完成。
**Trade-offs accepted:** 需要工作区已绑定通知群或显式 --target，否则报错；等待请求为单次 HTTP 长连接，daemon 重启会让等待中的请求返回取消（未完成选择在重启后标记过期，旧卡片点击提示已过期）；不提供多选与自由文本输入（多选会由 Hook 回退本地 UI）；选择卡片由 daemon/扩展核心处理按钮回调，旧 daemon 需热重启后 /ask 才生效（Hook/CLI 热生效）；卡片按钮真实飞书客户端点选尚待新核心上线后实机确认；AskUserQuestion Hook 依赖 Claude Code PreToolUse 拦截语义（未能在 headless 模式实测，需新开交互会话验证）。

## DR-026 — v0.26.1 — 工作区路由用稳定 workspaceKey，修复 terminal-cli 与真实工作区串消息 (2026-12-26)

**Status:** Accepted
**Context:** 用户反馈：在 Terminal CLI 群发的消息会在 Legbot 工作区显示；且多个工作区的消息同步显示在 Terminal CLI 工作区。排查确认 terminal-cli 虚拟工作区 path 跟随最近终端 cwd（当前=legbot_3D_Nav），与真实 Legbot 工作区同路径：① TaskManager.enqueue 只按 workspacePath 解析且真实工作区排在 terminal-cli 前，terminal-cli 群的任务被解析成 legbot_3D_Nav（windowId=Legbot 窗口）并镜像卡片到 Legbot 群（任务 #65/#66 实证）；② notificationTargets 仅按 path 匹配且 source 缺省时跳过 terminal 守卫，导致 terminal-cli 群把当前同路径真实工作区的任务卡片/通知都镜像进去（allen-agent-brain 任务 #55-57 卡出现在 terminal-cli 群实证）。
**Decision:** ① Task/TaskInput 新增 workspaceKey；workspaces.ts 增加 workspaceBindingKey(workspace)（@terminal-cli / virtualKey / path）。② TaskManager.resolveWorkspace(workspacePath, workspaceKey) 优先按稳定 key 精确命中，terminal-cli 群任务正确解析为 terminal-cli 虚拟工作区（无 windowId、本机执行、workspaceName=terminal-cli）；enqueue 持久化 workspaceKey；retry/payload 透传 key。③ Bridge 新增 workspaceKeyForInput / workspaceKeyForChatBinding；notificationTargets(path, source, key) 按群绑定 key 匹配：terminal-cli 群只接收 workspaceKey=@terminal-cli 的任务或 source=terminal 且 cwd 匹配的终端通知；真实/固定工作区群只按同 key 匹配，非 terminal 任务/通知不再漏进 terminal-cli 群。notify/sendInitialCard/sendCompletionAlert/ask/retry/引用续聊/命令任务全部传 workspaceKey；workspaceMismatch 按 key 比较并保留 terminal-cli 按当前 cwd 续接终端上下文的能力。④ 新增回归测试：同路径 alpha 真实工作区 + terminal-cli 群双向不串卡，终端完成通知仍到两群；共 81 项测试通过。版本 0.26.1，typecheck/build/install-local 完成；已把新 dist/daemon.js 拷入运行中的 0.25.0 扩展目录，watcher 记录『检测到执行核心新版本；当前有任务运行，等待空闲后热重启执行核心』。
**Trade-offs accepted:** 任务/旧卡片没有 workspaceKey 的旧数据按路径回退，历史已发出卡片不追溯；同一 chat 在两个同路径工作区间切换时历史 session 记忆仍按 scope|path|agent 可能共用；terminal 来源通知仍按设计同时进所在工作区群与 terminal-cli 群（test 已锁定）；需等待当前/排队任务空闲后 daemon 热重启（或之后重载窗口）才在 daemon 生效，CLI 已链接新 dist。

## DR-027 — v0.26.2 — 飞书消息在任务描述之前显示会话 id (2026-12-26)

**Status:** Accepted
**Context:** 用户要求：每次发送消息给飞书在任务描述之前都带上会话 id，便于在多 Agent/多会话场景下从卡片直接识别对应会话。
**Decision:** ① Hook 完成通知（Claude Stop / feishu-agent-notify / feishu-codex-notify）与 feishu_hook_common._card_for 兜底：标题在任务概述前加「· 会话 <session_id 前 8 位>」，正文在「**任务概述**」前加「**会话**：」（缺失显示（未知））。② notifyCard 接受 sessionId：正文已有**会话**行不重复，否则在**任务概述**前插入；标题在 taskSummary 后缀前加「· 会话 <8位>」；bridge.notify/buildNotifyPayload 透传 sessionId。③ taskCard/logCard/sendCompletionAlert 把「**会话**：...」行移到「**任务概述**」前，任务卡标题加「· 会话 <8位>」；引用投递失败/Side question/停止任务回复同样在任务概述前加会话行，停止全部按任务列出会话短 id。④ askCard 在问题/状态前显示「**会话**：」（移除底部 meta 里的重复短 id），标题加「· 会话 <8位>」。⑤ CLI ask/notify 未显式传 --session-id 时自动读取环境变量 CLAUDE_CODE_SESSION_ID / CLAUDE_SESSION_ID / CODEX_THREAD_ID / ANTIGRAVITY_CONVERSATION_ID，保证 Agent 直接调用 feishu-bridge ask 也带会话 id。
**Trade-offs accepted:** 标题用 8 位短 id 保持可读，正文/选择卡片给完整 id 便于复制续接；Hook 层（热生效）与 daemon 卡片层都改，旧桥兜底也覆盖；daemon 卡片层需热重启 daemon 后生效，Hook/CLI 立即生效。

## DR-028 — v0.26.3 — 引用旧会话卡片自动重定向到上下文切换后的新会话 (2026-12-26)

**Status:** Accepted
**Context:** 用户反馈：在 Legbot 群引用之前的会话通知卡片发消息时，旧会话 Hook 提示上下文超限并已自动切到新会话，但飞书桥仍用旧 session id 投递/续接（日志：找不到正在运行的原终端 Claude Code 会话 0075701d…；回退后台任务后又被旧会话 UserPromptSubmit Hook 拦截），用户希望以后引用旧会话卡片时直接调到新会话。
**Decision:** ① 新增 `src/core/sessionAliases.ts`：从 Agent transcript 开头切换提示（`你是接手 … 会话` / `旧会话完整记录：<旧 transcript>`，同时含旧 session id）识别旧会话的直接后继；用 `~/.local/state/agent-brain/switch.json` 的 `auto_switched[].at` 作为切换时间窗（优先切换时间 ±2min..+30min 内最早匹配，缺失/失败时回退任意同引用后继），并按会话链递归解析到最新会话（防环，最多 6 层）；覆盖 Claude（`~/.claude/projects/<slug>/<id>.jsonl`）、Codex（`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`）、Antigravity（`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl`），均校验工作区 cwd 防误匹配。② `Bridge` 收到引用上下文/引用任务时实时解析重定向：`redirectQuotedContextIfSwitched` 原地更新 `quoted-contexts.json` 中同工作区同 Agent 的旧 session 卡片（保存 `redirectedFrom`，不污染新会话自身卡片），`enqueueQuotedFollowup` 对引用任务同样改用新 session；投递确认/失败卡补充「旧会话 → 新会话，本条消息已自动投递到新会话」说明并写日志；`clearQuotedContextSession` 清空时同时清 `redirectedFrom`。③ 新增 2 项测试：链式 Claude + Codex 切换解析；Bridge 引用旧卡片后 `deliverClaudeChat` 收到新 session id、卡片持久化重定向且新会话卡片不被误标；总 83 项全过，typecheck/build 通过，版本 0.26.3（顺带修正 v0.26.2 只改了 package.json 未同步 BRIDGE_VERSION/CLI 版本常量的遗漏）。
**Trade-offs accepted:** 仅识别切换提示中带旧 session/transcript 引用的后继（正常 brain 开关均会带）；不做盲目“按工作区取最新会话”回退，避免把旧卡片误投到完全无关的新对话；Antigravity 提示不含 cwd 时仅按旧 session id 唯一引用匹配；解析在引用发生时进行（不后台轮询扫描），旧卡片无需重发；需要 daemon 热重启/重载后生效，无需重载 VS Code 窗口（CLI 走新 dist）。

## DR-029 — v0.26.4 — 手机飞书视频无声修复：文件网关按需将非 AAC 音轨转为 AAC 缓存 (2026-12-27)

**Status:** Accepted
**Context:** 用户反馈电脑端视频在手机飞书打开能播放画面但没声音。排查 `~/videos/studio5-Jwq4rU/director/7b0307b2f3e149/film.mp4`：`ffprobe` 为 h264 + mp3（codec_tag=mp4a），`ffmpeg volumedetect` 均值 -18.3 dB / 峰值 -1.7 dB，说明文件本身有声音；手机端原生播放器（iOS/Feishu）通常按 mp4a 解 AAC，MP3-in-MP4 无音轨解码支持，导致画面正常但无声。网关 HTTP HEAD/Range 头本身正常（video/mp4、Accept-Ranges、206）。
**Decision:** ① `scripts/mobile-lan-proxy.mjs` 的 `/_files/` 文件服务在提供 `.mp4`/`.m4v` 前调用 `ffprobe` 检查音频编码（导出 `ensureMobileCompatibleMp4` 便于测试）。② 若存在非 AAC 音轨，使用 `ffmpeg -c:v copy -c:a aac -b:a 192k -ac 2 -ar 44100 -movflags +faststart` 仅转码音频并做 faststart 原子写入 `~/.cache/feishu-bridge/media/<sha1(path)>-<mtime>-<size>.mp4`（可用 `FEISHU_BRIDGE_MEDIA_CACHE` 覆盖），之后同文件 Range/HEAD 请求直接走缓存；进程内按 path|mtime|size 记忆判断结果，并发请求共享同一转码 Promise；已是 AAC/无音轨/探测失败/转码失败均回退原文件并记录日志；内容文件名仍用原始文件名。③ 新增测试（真实 ffmpeg 生成 MP3-in-MP4，验证输出音频为 aac 且 AAC 原文件直出），总 84 项全过；node --check/typecheck 通过。④ 代理服务 systemd 重启使热生效（脚本直接由仓库运行，无需重载扩展/daemon）；实测真实 film 首次请求 2.7s 生成 83.5MB AAC 缓存，后续请求 60–80ms；缓存文件 ffprobe=h264+aac、音量与原文件一致。⑤ 版本 0.26.4。
**Trade-offs accepted:** 首次打开非 AAC MP4 需要等待 2–3 秒（长片可能更久，之后走缓存）；缓存目录只增不自动清理（目前每次请求一个文件约 80MB，可手动清理 `~/.cache/feishu-bridge/media`）；视频流复制（不重编码），若视频本身是手机不支持的编码仍需另行转码；只处理 `.mp4/.m4v`，`.mov/.mkv/.webm` 未转换；上游 `allen-director/scripts/direct.py` 仍用 libmp3lame 生成 MP3-in-MP4（网关已兜底，如需可另改上游为 AAC）。

## DR-030 — v0.26.5 — Codex VS Code 聊天来源识别与引用投递文案修复 (2026-12-27)

**Status:** Accepted
**Context:** 用户反馈引用/投递到 VS Code Codex 聊天的消息却回复「已投递到终端会话」。核查日志 03:30Z 实际成功通过 `codex queue --thread` 把消息写入 VS Code Codex 会话 transcript（`01a2b4fc…` 03:30:26Z 出现用户消息），但该会话 `session_meta` 为 `originator=codex_vscode, source=vscode`；`scripts/feishu-agent-notify.py::detect_codex_source()` 靠祖先进程名判断，先遇到 `codex-code-mode-host` 之类非 `app-server` 的 cod* 进程就判成 terminal；legacy `feishu-codex-notify.py` 也硬编码 source=terminal。桥接层 `canDeliverQuotedContext` 也未允许 `vscode+codex`。
**Decision:** ① Hook 来源改为 transcript 首行 `session_meta` 优先：`source=vscode` 或 originator 含 vscode → vscode；`cli/exec/terminal`、originator 含 cli/tui/exec → terminal；仅在无 `session_meta` 时回退祖先链，并扫描整条链找 `app-server` 才判 vscode。两个 Codex 通知脚本共用相同分类规则（各自本地实现），按来源生成标题/来源行/`--source`。② `localSessions.ts` 新增 `codexSessionOrigin(sessionId, {homeDir, codexRoot})` 从 `~/.codex/sessions/**` 匹配 transcript 读取 session_meta。③ Bridge：允许 `source=vscode, agent=codex` 走引用投递；引用时若 Codex 上下文source 与 transcript 不符则自动纠正并持久化 `quoted-contexts.json`；对 Codex 调用扩展的 `deliverClaudeChat` 仍传 `source=terminal`（旧版扩展只在该分支支持 `codex queue --thread`，保持热兼容无需重载 VS Code），但日志/确认卡按真实 `ctx.source` 显示「VS Code Codex 聊天」/「终端」。④ 新增 2 项回归测试，共 86/86 通过，typecheck/py_compile/build 通过；真实会话 01a2b4fc dry-run 输出 source=vscode；版本 0.26.5，dist/daemon.js 已热拷等待空闲重启。
**Trade-offs accepted:** 旧版扩展宿主代码未改（需重载才能支持 vscode+codex 直传），因此桥接层在传输层继续用 terminal source 触发同一 `codex queue` 路径，UI/日志用真实来源；历史卡片标题无法改写，但后续确认卡与来源判断正确；Codex transcript 无 session_meta 的极端旧文件仍回退祖先进程判断；daemon 侧改动需空闲热重启后生效（Hook 侧立即生效）。

## DR-031 — v0.26.6 — 任务结果先发、提交确认选择卡片后发（--after-result 延后提问） (2026-12-27)

**Status:** Accepted
**Context:** 用户反馈发往飞书的消息顺序总是「先发是否提交选择卡片，再发任务结果」。根因：Agent 在任务运行中调用会阻塞的 `feishu-bridge ask`，卡片立即发出；任务最终结果只在 Agent 进程结束、TaskManager 触发 finished 后由 Bridge patch/alert 发出。用户要求先发结果再发提交确认卡片。
**Decision:** ① `AskInput/AskRecord/AskSummary` 增加 `deferUntilResult`（API）与 `taskId/targets/timeoutSeconds/followUpOnAnswer/followUpStarted/deferred`。② `Bridge.ask` 在任务运行/排队且 `deferUntilResult=true` 时只登记记录并立即返回 `status:'deferred'`（不发卡片、不阻塞）；`sendAskCardToTargets` 复用发卡逻辑；任务 `onTaskEvent('finished')` 依次等待初始卡片初始化、再次 `flushCard` 最终结果（新增 `cardFlushRuns` 让并发 flush 返回同一 Promise）、`sendCompletionAlert`，最后 `sendDeferredAsks(task)` 发送延后卡片并按 `timeoutSeconds` 起算超时；任务停止时取消未发送卡片。③ 延后卡片点选后 `answerAsk` 通过 `enqueueDeferredAskFollowUp` 自动以原任务工作区/workspaceKey/Agent/chatId/scopeId/会话（`resumeSessionId`）入队后续任务，提示语包含所选标签与原问题，供 Agent 执行 commit/push 或确认暂不提交；`followUpStarted` 防重复。④ CLI 新增 `--after-result`（必须任务内，立即返回并提示直接输出最终结果）；任务内未带该参数但问题匹配「是否提交当前改动/提交当前改动」且含「暂不提交」选项时自动延后（排除 `--json` 与 AskUserQuestion Hook，以免破坏需要同步返回的调用）。⑤ 项目/全局 AGENTS 更新提交确认规范为 `--after-result` 先结果后卡片。⑥ 新增 2 项测试，共 88/88 通过，typecheck/build 通过；版本 0.26.6，daemon dist 已热拷等待空闲重启。
**Trade-offs accepted:** 延后卡片点选后是一次新的续接任务（会在飞书出现新的任务卡片），不是原任务进程继续；延后卡片若 daemon 重启/任务被中断会取消或过期；结果先发对已有任务卡是原地 patch（不产生新消息提醒），需要新消息提醒时仍依赖完成提醒规则；非任务环境下的提交确认仍为阻塞 ask；自动识别仅覆盖中文提交确认问法，其它收尾提问需显式 `--after-result`。

**补记 (2026-12-27):** CLI 对 `--after-result`/自动提交延后增加 `runtime.json` 版本检查：daemon < 0.26.6 时自动回退为普通阻塞 ask（stderr 提示），避免旧核心忽略 `deferUntilResult` 造成卡片提前发送或点选后无后续任务；等待执行核心空闲热重启到 0.26.6 后自动启用新顺序。

## DR-032 — v0.26.7 — 飞书 /quota 查看各 Agent 剩余额度与重置时间 (2026-12-27)

**Status:** Accepted
**Context:** 用户询问有没有办法在飞书显示各个 Agent 的剩余额度和重置时间等信息。本机已有 `ai-capacity --json`（agent-capacity 项目，约 0.09s）输出 Codex 多账号、Claude 5h/周/月、Antigravity 分组、Gemini/Qwen/Copilot/Cline 状态与 `resets_at`；此前只在额度 ≤5% 时由 agent-brain watcher 推告警，没有主动查询入口。
**Decision:** ① 新增 `src/core/quota.ts`：`fetchCapacity()` 执行 `ai-capacity --json`（`FEISHU_BRIDGE_CAPACITY_BIN` 可覆盖，execFile 25s 超时/2MB），`buildQuotaReport(data, now)` 生成飞书 markdown，包含各窗口剩余%、本地重置日期时间+相对倒计时、Codex 账号 active/plan/limit_reached、Claude 5h/周/月、Antigravity Gemini/Claude 分组、Gemini/Qwen 未登录错误、Copilot 说明、Cline 余额与周期结束；不展示账号 email；≤5% 标红且 hasLow=true，≤20% 标橙。② BridgeOptions 增加 `quotaProvider` 便于测试；新增 `buildQuotaCard`（失败时返回橙色错误卡并提示检查 `ai-capacity`）；`/quota` 命令 + 别名 `/额度`、`/余量`、`/用量`；`/panel` 增加「📊 查看额度」按钮（`act=quota` 返回额度卡）；`helpCard`、语音 `normalizeVoiceCommand`（查看额度/剩余额度/quota 等）更新。③ 新增 quota 单测+Bridge `/quota`/`/panel`/别名测试，总 89/89 通过，typecheck/build 通过，真实 `ai-capacity --json` 验证解析与渲染成功；版本 0.26.7，daemon dist 已热拷。
**Trade-offs accepted:** 依赖本机 `ai-capacity` 已安装且能拿到登录态；每次查询实时执行命令（当前 <0.2s，网络慢时最多等 25s，无缓存）；`ai-capacity` 输出字段变化时未知 provider/窗口只做基础渲染；不展示邮箱等隐私信息；`/quota` 在 daemon 空闲热重启到 0.26.7 后才生效（无需重载 VS Code）。

## DR-033 — 任务运行中再发消息默认排队，显式 /btw 或 btw 才走 Side question (v0.26.8) (2026-12-27)

**Status:** Accepted
**Context:** 用户要求：给进行中的任务会话再发消息默认进入任务排队，只有显式触发 btw 时才进入 side chat。旧逻辑在聊天有运行中任务时会把所有普通文字当成只读 Side question，不会排队。
**Decision:** ① src/core/bridge.ts 新增 sideQuestionFromText：仅 /btw <问题> 或 btw <问题>（支持 :/：/,/， 分隔）触发 side question；在 handleText 最前面处理，支持当前聊天运行中任务或引用的运行中任务，无运行中任务时回复提示不建任务。② 删除 runningTaskForChat 普通消息分支：运行中再发普通文字走正常 tasks.enqueue 排队（沿用同 scope/workspace/session，当前任务结束后执行）。③ 更新 helpCard 与 README 说明；测试改为默认排队测试 + /btw 和 btw：显式触发 Side question 不排队测试；版本 0.26.8，npm test 90/90、typecheck、build 通过；dist/daemon.js 热拷到已安装扩展目录，等待任务空闲后自动热重启 daemon。
**Trade-offs accepted:** 无运行中任务时 /btw 只回复提示不执行；带 btw 前缀的普通任务意图必须改写消息开头（前缀被移除后作为提问）；daemon 侧改动需等空闲热重启后生效（CLI 已链接 dist）。

## DR-034 — 飞书卡片表格改为原生 table 组件 (v0.26.10) (2026-12-28)

**Status:** Accepted
**Context:** 用户反馈发到飞书的表格显示不正常（旧逻辑把管道表格转成 - 列名：值 项目符号，多列长表在手机上难读且无法横向查看），要求长表格支持横屏和拖动查看。飞书卡片 markdown 不支持表格，但卡片 JSON 1.0 原生支持 table 组件（v7.4+，列宽 px 触发横向滚动、可冻结首列、每页最多 10 行、每卡最多 5 个）。
**Decision:** ① cards.ts 新增 feishuMarkdownElements：保留管道表格并拆分为 markdown 段 + 原生 table 元素；列宽按内容估算固定 96–260px（整数 px）、首列冻结、表头加粗灰底、lark_md 单元格、page_size<=10；宽表（总宽>=480px）追加一次「左右拖动查看完整列 · 手机横屏可看更多列」提示；单表<=10KB、单卡表格总预算 12KB，超长表格截断行数并提示（任务卡提示 /log <id>）；超过 5 个表或异常网格回退项目符号。② splitTableRow 支持内联代码 与 \| 转义；taskCard/notifyCard/textCard/askCard 均改用该函数，Bridge side question 不再提前把表格转项目符号；保留 sanitizeFeishuMarkdown 作为纯 markdown 回退。③ 新增 6 项测试，typecheck/build 通过，npm test 100/101（唯一失败为既有 quota 日期敏感测试，与本次无关）；版本 0.26.10，dist/daemon.js 已热拷，等待任务空闲热重启。
**Trade-offs accepted:** 表格组件要求飞书客户端 >=7.4（lark_md >=7.10），旧客户端显示升级占位；卡片最多 5 个表、单表行数受 30KB 卡片限制会截断并提示；每页最多 10 行由飞书表格自带翻页；手机横屏依赖系统旋转，卡片仅提示不强制。

## DR-035 — 运行中任务进度询问走 Side chat + VS Code/终端引用中间回复实时推飞书 (v0.26.11) (2026-12-28)

**Status:** Accepted
**Context:** 用户反馈：飞书引用 VS Code Claude 正在跑的长任务（LIO 矩阵与跨层重定位）询问进度时，Claude 中间回复只留在 VS Code，不推飞书；且运行中任务收到进度询问默认排进任务队列，无法即时得到进度。用户要求：只要用户问的（含中间回复）都要推送飞书；还在跑的任务里用户中间询问进度可以当 Side chat 并返回进度到飞书。
**Decision:** ① 新增 src/core/replyWatcher.ts：增量读取 Claude/Codex JSONL transcript（只消费完整行、保留 offset）、提取 assistant 文本、解析 Claude/Codex transcript 路径；localSessions 导出 findClaudeTranscript。② Bridge 对引用投递到 VS Code/终端的 Claude/Codex 会话启动回复监听：投递前记录 transcript 基线 offset，轮询新增 assistant 文本并逐条以「中间回复」卡片回复到用户发消息的聊天/话题（含会话主标题、链接改写、引用上下文登记）；Stop Hook 完成通知到达时停止监听；若最终摘要与最近推送的中间回复一致，则原地 patch 该卡片为完成卡片并记录 turnKey，不重复发消息；监听 2h 无活动自动过期。③ handleText 新增 isProgressQuestion：运行中任务（当前聊天或引用任务）收到进度/状态类问句（进度怎么样、跑完了么、什么状态、啥情况等）自动转 handleSideQuestion，不排队不打断主任务；ack 卡片立即返回当前进度与最近步骤，最终回答卡片也带最新进度；其他普通消息仍按 DR-033 默认排队；显式 /btw 不变。④ 更新 helpCard、README；版本 0.26.11；新增 3 项测试（replyWatcher、中间回复推送/去重停止、进度询问 Side chat），typecheck/build 通过，npm test 103/104（唯一失败为既有 quota 日期敏感测试）；dist/daemon.js 已热拷等待空闲热重启。
**Trade-offs accepted:** 中间回复监听基于本地 transcript 文件轮询（默认 1s，daemon 重启会丢失未结束监听）；依赖 transcript 格式（Claude assistant/Codex response_item）；同一轮多次推送中间卡片，最终完成卡片可能以 patch 最近一张中间卡片呈现（不新发通知）；进度询问识别采用关键词启发式，极少数含进度词的非询问任务句可能误判为 Side chat；quota 日期敏感测试仍待单独处理。

## DR-036 — 上下文自动切换后新会话结果回传飞书（v0.26.16） (2026-12-28)

**Status:** Accepted
**Context:** 用户反馈 multi_agent_cooperation 任务上下文达到阈值自动切换新会话后，飞书任务卡没有新会话的新反馈，只显示 Operation stopped by hook。根因：TaskManager 把旧 claude 的 hook-stop result 当最终结果；brain agent-run 包装器原地重启的新会话输出纯文本而非 stream-json，未成为任务结果；新会话标题兜底还把 handoff 引导词当主标题。
**Decision:** ① agentParsers 新增 hook_stop：识别 Claude result 的 prompt_ending.kind=stopped_by_hook / Operation stopped by hook 文本及 system informational 的 stopped_by_hook；② TaskManager 收到 hook_stop 不写 task.result，保持运行，记录「🔄 上下文切换：…」进度/步骤；同一包装器后续非 JSON 纯文本累积到 continuationText 并更新进度（新会话若输出 stream-json 则仍按原逻辑解析 result）；任务退出时优先 task.result，其次 continuationText，其次 finalText，避免把 hook 文案当结果；③ localSessions 标题兜底跳过「你是接手 … 工作的 … 会话」handoff 引导词；④ 新增 parser 与 TaskManager 切换测试，typecheck/build 通过，npm test 107/107；README、版本 0.26.16；dist/daemon.js 已热拷等待空闲重启。
**Trade-offs accepted:** 旧任务 #143/#144 已发出的错误结果卡片不会自动回填；新会话纯文本若含大量中间行会全部作为结果（上限 200KB 收集）；目前主要覆盖 Claude headless + brain agent-run 路径，其他 Agent 同类 hook 切换尚未适配。

## DR-037 — 提交确认选择卡片永不过期（v0.26.17） (2026-12-28)

**Status:** Accepted
**Context:** 用户要求提交指令不要设置过期时间；此前默认 540 秒过期导致稍晚无法点选提交/推送。
**Decision:** 提交确认类选择卡片不设置过期时间：CLI 与执行核心强制 timeoutSeconds=0/expiresAt=0，卡片不显示截止；ask --timeout 0 可让任意卡片不过期；已发出的不过期提交卡片在 daemon 重启后保持待选择。
**Trade-offs accepted:** 提交确认卡片会长期留在聊天里直到用户点选或手动取消；仅提交确认类与显式 --timeout 0 适用，其他提问仍默认 540 秒过期。

## DR-038 — 需要用户选择的选择卡片发飞书加急强提醒（v0.26.19） (2026-12-29)

**Status:** Accepted
**Context:** 用户反馈需要选择的消息没有强提醒，否则在飞书收不到。
**Decision:** 所有选择卡片（ask / AskUserQuestion / 提交确认）发送后自动对卡片消息发起飞书加急：默认 feishuBridge.askUrgentMode=phone，按 phone→sms→app 逐级回退；群内加急全部失败时补发同样的选择卡片到每个 allowedOpenIds 用户单聊并再次尝试加急；askUrgentMode 可设 off/sms/app。
**Trade-offs accepted:** 电话/短信加急消耗企业额度且默认会来电；当前飞书应用尚未开通 im:message.urgent 相关权限，实测 99991672，需在开放平台开通并发布后加急才生效；在开通前所有选择卡片会走单聊补发兜底（普通消息通知）。

## DR-039 — 任务完成恢复顶层新消息提醒（v0.26.20） (2026-12-29)

**Status:** Accepted
**Context:** 用户反馈任务完成只有状态变化，没有任何消息提醒；根因是 v0.26.3 为避免重复只在通知群未收到卡片时补发顶层提醒，而飞书 patch 卡片不触发新消息通知。
**Decision:** sendCompletionAlert 不再因为任务卡片已在同群而静默：任务运行达到 notifyFinishMinSeconds（默认 10s，0=全部）后，完成/失败时向匹配工作区的通知目标发送新的顶层提醒卡片（会话/概述/耗时/结果摘要），保留任务卡原地状态更新。
**Trade-offs accepted:** 长任务完成后同群会先更新原任务卡再发一条顶层提醒消息（多一条消息）；短任务仍只更新卡片；如需全部任务都提醒可把 feishuBridge.notifyFinishMinSeconds 设为 0。

## DR-040 — 同工作区同会话运行中消息改为 Side question（v0.26.21） (2026-12-30)

**Status:** Accepted
**Context:** 用户纠正：之前把同会话消息改成排队不符合预期，用户要求同工作区同会话前面有任务时，后面新任务当做 Side question；不同工作区/会话保持当前逻辑。
**Decision:** 同一工作区+同一会话（同 scope/会话，或共享同一 Agent 会话）已有任务运行时，后续普通消息（含进度/状态询问）不再排队，而是作为只读 Side question 立即回答；不同工作区/不同会话保持原任务队列与并发调度逻辑。
**Trade-offs accepted:** Side question 为只读独立进程，不能修改主任务或文件，回答依赖主任务请求/进度/最近步骤；运行中同会话消息不再入队，若用户想追加执行指令需等主任务结束或换会话/工作区。

## DR-041 — 引用运行中任务卡片发普通消息也走 Side question（v0.26.22） (2026-12-31)

**Status:** Accepted
**Context:** 用户在 multi_agent_cooperation 引用运行中的任务卡片发普通消息，期望按 v0.26.21 规则走 Side question，但实际走了 `enqueueQuotedFollowup` 变成排队任务；根因是 `handleText` 的 `quotedTask` 分支只对 `isProgressQuestion` 走 Side question，绕过了新增的同工作区/同会话 Side question 判断。
**Decision:** 在 `handleText` 引用任务分支中，完成工作区校验与控制命令后，若 quoted 任务正在运行，或 quoted 任务所在/当前工作区+会话存在运行中任务（`runningTaskInSameSession`），直接调用 `handleSideQuestion`，不再 `enqueueQuotedFollowup`；无运行中任务时保持原引用 follow-up 队列行为；不同工作区/会话保持原逻辑。
**Trade-offs accepted:** 引用运行中任务卡片发普通消息不再入队执行而是只读 Side question；需要追加执行指令需等任务结束或另起会话/工作区。本次改动因环境只读尚未 build/test/热拷，待恢复后验证。

## DR-042 — Side question 旧会话上下文超限时改用只读新会话重试（v0.26.23） (2027-01-01)

**Status:** Accepted
**Context:** 用户反馈 multi_agent_cooperation 群里 Side question 一直没回复结果；复现发现主任务会话上下文 620840 tokens 超过 600000 阈值，Side question 继承父会话被 UserPromptSubmit Hook 拦截，旧代码忽略 context_overflow 并把 init 文案当回答。
**Decision:** runSideQuestion 识别 context_overflow/blocked_by_hook：先用 --resume/--fork-session 失败后自动去掉 resume 用全新只读 plan 会话重试；parseAgentLine 标记 init 事件，不再把「会话已启动」当回答；只有真实无输出才提示无输出。
**Trade-offs accepted:** Side question 在父会话已超阈值时丢失父会话完整上下文，只依赖 prompt 中的主任务请求/进度/最近步骤/日志路径和只读文件访问；首次 resume 尝试仍会短暂启动一次。

## DR-043 — Side question 仅用于简单提问，改任务消息正常排队（v0.26.24） (2027-01-02)

**Status:** Accepted
**Context:** 用户反馈引用会话时如果不仅是简单问题、还需要更改任务，需要能正常更改任务，而不是被当成只读 Side question。
**Decision:** 同工作区/同会话运行中或引用运行中任务卡片发消息时，只有简单提问/进度询问（isSimpleSideQuestion）走只读 Side question；需要修改任务/文件/代码的指令走正常任务排队（引用则 enqueueQuotedFollowup，普通消息正常 enqueue），等当前任务结束后执行。
**Trade-offs accepted:** 意图识别采用启发式：显式动作请求/把字句/祈使开头判为改任务；带问号或疑问词的简单问题判为 Side question；极少数混合句可能判断不准，可用 /btw 强制只读或把指令写得更明确。
