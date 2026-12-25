# Agent 飞书桥 (Feishu Bridge for VS Code)

飞书 ↔ VS Code 双向通信扩展：**在飞书里给机器人发一段文字，就能把 Agent 任务派发到 VS Code 当前工作区运行；任务进度、结果、错误实时回传到同一张飞书卡片**。也可以从 VS Code 或命令行把状态提醒推送到飞书。

- 扩展 ID：`allen-local.agent-feishu-bridge`（VS Code 侧边栏「飞书桥」）
- 命令行工具：`feishu-bridge`
- 本地数据目录：`~/.feishu-vscode-bridge/`（`tasks.json`、`logs/`、`bridge.log`、`runtime.json`）

## 功能

**飞书 → VS Code（任务分发）**

- 私聊机器人直接发一段文字 = 派发一个 Agent 任务（默认 Claude Code，可切 Codex 或自定义命令）。
- 任务卡片实时更新：⏳ 排队中 → 🟡 运行中（当前进度、已运行时长）→ ✅ 完成（结果摘要）/ ❌ 失败（错误）/ ⏹ 已停止。
- 卡片按钮：`停止`、`重试`、`查看日志`、`返回任务`。
- 聊天命令：`/help`、`/status`、`/ws`（切换工作区）、`/agent`（切换 Agent）、`/list`、`/log`、`/stop`、`/retry`、`/id`。
- 只接受 `allowedOpenIds` 里的用户；陌生人发消息会收到带自己 `open_id` 的授权提示，不会执行任何操作。

**引用 VS Code Claude 通知卡投递到原聊天界面（v0.20.3）**

- 在飞书里**引用来源为 VS Code Claude Code 的完成通知卡片**发文字时，桥会把消息投递到对应 VS Code 窗口里**正在运行的 Claude Code 聊天界面（右侧/侧边栏或已打开的聊天面板）**，不会另开 VS Code 集成终端：
  - 目标窗口的 `WindowAgent` 读取 `~/.claude/sessions/<pid>.json` 找到该 `sessionId` 对应的 Claude 会话进程（`entrypoint=claude-vscode`），并在本窗口扩展宿主进程的活跃子进程中按 pid 找到该聊天 CLI 的 stdin；
  - 直接写入 Claude Code 扩展同款的 stream-json 用户消息帧（`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"…"}]},...}`）；扩展以 `--input-format stream-json --replay-user-messages` 启动，CLI 会把用户消息回显给扩展，原聊天界面立即显示你的消息并执行本轮对话，完成后 Stop Hook 照常把结果通知推回飞书通知群；
  - 如果该会话当前没在 Claude 聊天界面打开（找不到活跃子进程），会先调用 `claude-vscode.editor.open(sessionId)` 打开/聚焦该会话，等聊天进程起来后再注入；仍失败则回复「⚠️ VS Code 聊天投递失败，改走后台任务」并回退 headless 续接，**不会投递到终端**。
  - 飞书侧成功回复「💻 已投递到 VS Code Claude 聊天」确认卡。
- **引用终端 Claude Code 完成通知卡投递到原终端会话（v0.20.4 / v0.20.5）**：桥读取 `~/.claude/sessions/<pid>.json` 找到该 `sessionId` 对应的活进程：
  - 如果它正跑在本窗口某个 VS Code 集成终端里且处于空闲状态，就通过 `terminal.sendText` 把消息直接输入到那个终端会话（不新开进程、不写重复会话）；
  - 其它情况（Windows Terminal / Orca / 外部终端 / 忙碌的 VS Code 终端）走 Claude Code 本地跨会话消息通道：用 `~/.claude/sessions/<pid>.*.key` 里的 `peerToken` 连接该会话的 `messagingSocketPath`（`$XDG_RUNTIME_DIR/cc-socks/<pid>.sock`），发送 auth + user 消息帧，消息会**直接出现在原终端正在聊的 Claude CLI 会话里**并开始本轮回复，不再新开 VS Code 集成终端，也不会跳到右侧 Claude 插件栏会话。v0.20.5 起消息内容包在 Claude Code 的 `<cross-session-message from-name="飞书会话">` 信封里，TUI 显示为 **`Message from @飞书会话: …`**，不再是「Another Claude session sent a message」。
  - 该通道要求目标 Claude 会话允许自动接收跨会话消息：在 `~/.claude/settings.json` 设置 `"crossSessionInbound": "accept"`（默认是 `hold`，消息会被扣在目标终端等待人工批准；项目 `.claude/settings*.json` 若设为 `hold/refuse` 会覆盖）。`scripts/install-local.sh` 会在备份后自动补上这一项。
- **引用终端 Codex 完成通知卡**时，使用官方 `codex queue --thread <threadId> --message <prompt>` 把消息直接排队到该终端正在运行的 Codex 会话（不再新开 VS Code 终端执行 `codex resume`）。
- 飞书侧成功回复「💻 已投递到终端会话」确认卡；原终端会话都已退出/找不到或投递失败时回复「⚠️ 终端会话投递失败，改走后台任务」并回退 headless 续接，不再擅自打开 VS Code 终端或右侧插件栏会话。
- 说明：VS Code 聊天投递依赖 Claude Code 扩展的会话进程与 stdin 协议（未公开接口），只支持 VS Code Claude；终端 Claude 原会话投递依赖 Claude Code 的本地跨会话消息协议（未公开接口，版本升级可能变化），终端 Codex 投递依赖 `codex queue`（v0.179+）。直接输入 VS Code 集成终端只在该 Claude 会话 `status=idle` 时进行，避免在权限/信任弹窗上误按回车。
- 支持主窗口和另一个注册的 VS Code 窗口（按通知记录的工作区找到持有该工作区的窗口；终端会话的 cwd 不是任何 VS Code 工作区时由主窗口执行跨会话投递）；仅处理带 `sessionId` 的 `source=vscode,agent=claude` 和 `source=terminal,agent=claude|codex` 引用上下文。
- 设置 `feishuBridge.deliverQuotedToVsCodeChat` 默认 `true`，设为 `false` 可关闭；目标窗口未打开/未找到聊天进程/投递失败时会回复「⚠️ VS Code 聊天投递失败，改走后台任务」或「⚠️ 终端会话投递失败，改走后台任务」并自动回退原来的 headless 续接，消息不会丢。

**收发可靠性：重试 + 断线补拉（v0.20.6）**

- **发送统一重试 + 幂等**：`sendCard` / `replyCard` / `patchCard` 对网络错误、超时、HTTP 429/5xx 和飞书限流码（99991400/99991403）自动重试 2 次（约 0.6s、1.8s 后）；每次逻辑发送生成 32 位 `uuid` 交给飞书消息去重接口，重试不会产生重复消息（桥自身的 flush/完成提醒不再叠加重复重试）。
- **断线漏消息补拉**：桥把已处理消息的 `lastSeenMs` 与最近 300 条消息 ID 持久化到 `data/last-seen.json`；首次连接（含 VS Code 重载后的新主窗口）和每次断线重连后，会调 `im.chat.list` + 本地已知会话（含私聊）逐会话用 `im.message.list` 补拉断线期间（最多回溯 30 分钟）的用户消息（文本/富文本/语音）并走正常消息处理，已处理过的消息按 ID 跳过。日志写「飞书消息补拉（连接建立/重连成功）：检查 N 个会话，补回 M 条」。
- **更快发现/恢复连接**：长连接握手 10s 超时、`pingTimeout=30s`；断线/出错后若 20s 内仍未恢复，桥会强制关闭旧连接并重建（不再等 SDK 默认的网络配置间隔 + 随机延迟）；连接建立时日志会打印服务端下发的 ping/重连间隔参数便于排查。
- **说明**：卡片按钮点击（`card.action.trigger`）在断线期间无法补拉；补拉窗口上限 30 分钟，超出窗口的旧消息不会自动执行。

**卡片更新抗卡顿（v0.19.1）**

- 飞书 OpenAPI 请求统一加 12 秒超时，并在耗时 ≥4 秒或失败时写入桥日志，避免一次网络/接口卡住让后续卡片更新无限排队。
- 同一任务的卡片刷新改为单飞合并（single-flight）：进度刷新正在发送时只用「dirty」标记，完成后最多再发一次最新状态；任务结束时直接以终态收尾，避免旧进度 patch 排队把完成卡片拖后几分钟。
- 首次任务卡片若 `replyCard` 失败/超时，自动改用顶层 `sendCard` 兜底；v0.20.6 起所有发送/更新由传输层统一重试并带 `uuid` 去重。
- 说明：引用续聊由独立 CLI 进程续接同一 session 时，它会把消息与回答写入对应 session 记录，重新打开/恢复该会话可见；VS Code Claude 通知卡自 v0.20.3 起投递到 VS Code Claude 原聊天界面（stream-json stdin 注入），终端 Claude 通知卡自 v0.20.4 起经本地跨会话消息通道投递到原终端会话（需设置 `crossSessionInbound: accept`；v0.20.5 起在 TUI 中显示为 `Message from @飞书会话`），终端 Codex 通知卡经 `codex queue` 投递到原终端会话。

**Side question + 长任务完成提醒（v0.19.0）**

- **Side question 不中断正在运行的任务**：如果对应聊天（或话题）已有任务在运行，直接再发普通文字不会打断主任务、也不会排在任务队列里，而是作为 **Side question**：主任务继续运行，桥另起一个只读的独立 Agent 进程（Claude `--permission-mode plan` / Codex `-s read-only`），带上主任务原始请求、最近进度与日志路径去回答你的问题，结果更新在单独的 Side question 卡片里。命令（`/stop`、`/log` 等）和切换 Agent / 工作区仍按原逻辑生效；引用任务卡片续聊也不变。
- **长任务完成/失败补发顶层提醒**：飞书原地更新卡片（`patch`）不会触发新消息提醒，所以任务运行达到 `feishuBridge.notifyFinishMinSeconds`（默认 `10` 秒，设为 `0` 表示每个结束任务都提醒）后，在匹配该工作区的通知群再发一条顶层完成/失败提醒卡片（含摘要，同样改写手机链接）；短任务只更新原卡片，避免每个任务双消息。

**群通知默认开启 + 引用续聊卡片直达对应聊天（v0.18.0）**

- **群聊默认 `notify on`**：允许的用户在任意群里和机器人说话（发任务、`/ws`、`/panel` 等）时，该群会自动加入通知目标并绑定当前 `/ws` 工作区，不需要先发 `/notify on`；`/notify off` 会持久记住关闭（`data/notify-disabled.json`），之后该群消息不会自动重新开启，`/notify on` 可恢复。
- **引用续聊 / 重试的新任务卡片改为对应聊天的顶层新消息**：不再挂在被引用消息下面的回复链里（之前 Feishu 会把它折叠在引用线程中不容易看到）。同工作区跨聊天引用时卡片直接发到原任务对应的聊天；本地任务引用时发在当前聊天；其他同工作区通知群仍收到镜像卡片。

**更稳的表格渲染 + 手机可打开链接（v0.17.0）**

- **表格兜底增强**：`sanitizeFeishuMarkdown` 现在兼容单横线分隔符（`| - | - |`）、对齐表头、无表头/截断的管道表格、引用块里的表格；终端 Claude / Codex 完成通知的摘要上限从 1200 提到 2600 字，减少表格被截断成残缺原始 `|` 的情况。Feishu 卡片 markdown 不支持原生表格，仍会转成 `- **列名**：值 · ...` 的可读列表。
- **手机打开本机网页**：新增 `data/mobile-lan.json` 配置（`{ "host": "192.168.1.5", "ports": { "3978": 13978, "8792": 18792 } }`）；任务卡片的结果/错误/进度、以及 `notify` 通知正文里的 `http://127.0.0.1:PORT/...` / `http://localhost:PORT/...` 会自动改写成 `http://<host>:<映射端口>/...`，保留原路径/参数/markdown 格式，未配置映射的端口保持不变。
  - 手机访问 WSL 里的本地服务时，在 Windows 上配置端口转发（`netsh interface portproxy` 0.0.0.0:外端口 → 127.0.0.1:代理端口）和仅 `LocalSubnet` 的防火墙放行；外端口不要直接转发到只接受 localhost Host/Origin 的服务。
  - `scripts/mobile-lan-proxy.mjs` 是配套的就近反向代理：监听 `127.0.0.1:(外端口+30000)`（例如 13978→本机代理端口 43978），把 Host/Origin 改写为对应本地端口，把响应里的 `Access-Control-Allow-Origin` 还原成手机页面的 origin，并把 HTML/JSON 里的 `127.0.0.1/localhost:内端口` 改成 `host:外端口`（支持 Allen Studio 这类单文件前端 + 多个本地 API 服务）。用 systemd 用户服务 `feishu-bridge-mobile-proxy.service` 常驻；Windows portproxy 的 `connectport` 填 `外端口+30000`。
- **非通知群提示**：v0.16.1 起在未 `/notify on` 的群切换 `/ws` 时，会提示“本群尚未开启通知：发 `/notify on` 后才会接收 X 工作区的任务提醒”。

**按群工作区隔离通知与交互（v0.16.0；群通知自 v0.18.0 起默认开启，`/notify off` 才关闭）**

- 每个开了 `/notify on` 的群只绑定一个工作区：只接收**该工作区所有 Agent（Claude / Codex / custom）的所有任务**状态更新（含该工作区的其他聊天、VS Code、终端 / CLI 发起的任务）和 `notify` 提醒，并原地更新镜像卡片。
- 想让一个群接收/交互另一个工作区：在该群发 **`/ws <工作区>`**（或 `/panel` 点工作区按钮）；切换后该群的**通知范围和交互范围一起切换**（`/ws` 回复会提示“只接收 X 工作区的所有 Agent / 任务提醒与交互”）。
- 跨工作区引用会被拦截：引用属于 A 工作区的任务/通知卡片时，如果当前群/聊天在 B 工作区，会回复「工作区不匹配」并提示先 `/ws A`，不会创建任务或执行控制；同一工作区内可以跨聊天、跨 Agent 引用续聊/控制。
- `/notify on` 时如果该群还没有显式 `/ws`，会锁定当前默认工作区并写入 `data/chat-prefs.json`；`/notify` 列表会显示每个群绑定的工作区。
- 私聊/无群配置时仍回退默认私聊通知；有群目标时不再单独私聊副本。

**终端任务支持 + terminal-cli 虚拟工作区（v0.15.0）**

- **终端 Claude Code / Codex CLI / Antigravity CLI 也能推送状态**：`scripts/feishu-stop-notify.py` 不再只限 VS Code 扩展（`CLAUDE_CODE_ENTRYPOINT=claude-vscode`），终端里运行的 Claude Code 每轮结束也会发「Claude Code 完成（终端） · 目录」（`FEISHU_BRIDGE_TASK_ID` 的桥任务照旧跳过）；`scripts/feishu-agent-notify.py`（v0.20.7）作为通用的 **Stop hook** 通知器：`--agent codex` 加到 `~/.codex/hooks.json` 的 `Stop`、`--agent antigravity` 加到 `~/.gemini/config/hooks.json` 的命名 hook `feishu-bridge-notify` 的 `Stop`，从 hook payload 取 `cwd`/`session_id`/`conversationId` 与最终回复（Antigravity 从 `transcriptPath` 的 `PLANNER_RESPONSE` 提取），推送「Codex / Antigravity 完成（终端） · 目录」；`scripts/feishu-codex-notify.py` 配合 `~/.codex/config.toml` 的 `notify` 保留为旧通道，两个脚本用 `~/.local/state/feishu-vscode-bridge/notify-dedup.json` 按 session/turn 去重，不会重复推送。`scripts/install-local.sh` 会链接脚本并幂等写入三家 hook 配置（保留已有 hook，改前备份）。
- **区分 VS Code 内 Antigravity/Codex 与终端 CLI（v0.20.7 修正）**：`feishu-agent-notify.py` 会按 Antigravity 的 transcript/artifact 路径（`~/.gemini/antigravity/brain` = VS Code 扩展 hub，`~/.gemini/antigravity-cli/brain` = 终端 CLI）或 Codex 祖先进程是否 `app-server` 判断来源：VS Code 来源推送「Antigravity/Codex 完成 · 目录」（`source=vscode`，不更新 terminal-workspace）；终端来源才推送「…（终端）」并更新 `terminal-workspace.json`。桥的 `notificationTargets` 对非 terminal 来源也会跳过绑定 `@terminal-cli` 的群，避免 VS Code 会话消息漏进 terminal-cli 群。
- **Antigravity CLI 也能作为续聊任务执行（v0.20.7）**：`TaskManager` 新增 `agent=antigravity`（`agy --output-format stream-json --dangerously-skip-permissions -p=...`，续聊带 `--conversation <id>`），`agentParsers` 新增 `parseAntigravityLine` 解析 `init` / `step_update` / `result`，引用 Antigravity 完成通知卡后回退的 headless 任务可以真正定位到原 Antigravity 会话。
- **终端完成通知也可引用续聊**：Hook 会把 `session_id` + `cwd` 一起发给桥；通知卡片记录为可引用上下文。在任意群**引用这张通知卡片**发文字 → 按该终端会话的工作区、Agent 和 `session_id` 续接执行（Claude `--resume` / Codex `exec resume`），回复卡片发在当前聊天并镜像所有群；引用后 `/status` 查看上下文，`/new` 清除记住的会话。终端会话不是桥托管任务，不能 `/stop`、`/retry`、`/log`（会提示原因）。
- **`/ws` 新增虚拟工作区 `terminal-cli`**：`/ws` 列表、快捷切换面板里会多一个 `terminal-cli` 工作区，专门处理终端 / 非 VS Code 的 CLI 任务：选中后发的任务在主窗口**以本机终端 CLI 方式**在终端目录执行（不路由到任何 VS Code 窗口/工作区），结果卡片工作区名显示 `terminal-cli`。
  - 目录优先级：设置 `feishuBridge.terminalWorkspace`（支持 `~`）→ 最近一次终端 Claude/Codex Hook 上报的 `cwd`（`data/terminal-workspace.json`，会随最新终端会话自动更新）→ 主目录。
  - 聊天里绑定 `terminal-cli` 用稳定键 `@terminal-cli` 持久化，所以终端目录更新后同一个群的任务会自动跟随最新目录。
  - 引用终端完成通知的续聊任务也会命中 `terminal-cli`（当目录匹配时），无需先手动切工作区；通知只推给当前 `/ws` 绑定到该目录（或 `terminal-cli`）的群。

**全量群通知 + 引用任务控制（v0.14.0；群通知范围已由 v0.16.0 改为按群 `/ws` 工作区隔离）**

- `/notify on` 开启群通知（v0.16.0 起每个群只接收该群 `/ws` 当前工作区的所有 Agent / 所有任务状态更新，其他工作区需在群里 `/ws` 切换；详见 v0.16.0 节）。
- **引用（回复）任意任务卡片或任务消息**再发文字：不用切换聊天、工作区或 Agent，按被引用任务的**工作区 + Agent + 会话上下文**继续执行，并把新卡片发回**该任务对应的聊天**（其他通知群同时收到镜像卡片）；群聊里引用任务消息不需要 @ 机器人。
- 引用任务消息后发控制命令只作用于该任务：`/stop`（停止，不写任务号）、`/retry`（重跑）、`/log`（日志）、`/status`（任务卡片）、`/new`（清除该任务上下文的会话记忆）；也支持直接说「停止」「重试」「日志」「状态」「新会话」或语音。
- 群里的 `/ws`、`/agent` 仍按群/话题独立保存（`data/chat-prefs.json`），但不再影响通知范围；引用任务时忽略当前群的设置，直接用被引用任务的上下文。

**快捷切换（v0.10.0）**

- 飞书里发 **`/panel`**（或 `/ws`、`/agent` 不带参数）→ 弹出「🎛 快捷切换」卡片：Agent 一行按钮（✅ 标当前）、工作区按钮、`接入会话` / `新会话` 按钮。点一下即切换，卡片原地刷新，来回切都只要一次点击。
- 更省事：直接发 **`claude` / `codex` / `custom`** 或 **工作区名**（如 `demo-app`、`sample-studio`，忽略空格/下划线/大小写，支持唯一前缀）即可切换，不用打斜杠命令；直接打「切到 codex」「切换到 sample studio 工作区」也行。
- 多窗口切换主窗口也变成**一键**：点另一个窗口的状态栏就会接管飞书连接（v0.13.0 起两个窗口都显示「已连接」，刚重载的窗口也会自动接管空闲的连接）。

**工作区/Agent 绑定持久化（v0.12.0）**

- `/ws` 切换的工作区、`/agent` 切换的 Agent 写入 `data/chat-prefs.json`，重载 VS Code / 主窗口切换后仍然记得（之前只在内存里，重载就回落到默认工作区）。
- 每个聊天/话题的 `/ws`、`/agent` 只影响该聊天里新发的任务；群通知范围已由 v0.14.0 改为全量通知所有工作区 / Agent。

**通知去重（v0.11.1）**

- 群里开启 `/notify on` 后，VS Code / 命令行 / Claude Code 进度提醒**只发到已开启的群，不再同时私聊发你一份**（所有群都 `/notify off` 后自动恢复私聊通知）；`/notify` 可查看当前目标和「私聊副本已关闭」。

**语音/自然语言指令容错（v0.11.0）**

- 支持各种说法（转写词序乱也能认）：`切换Agent到Codex`、`把agent切换到 Claude Code`、`Agent切了Codex`、`换成 codex`、`切到 sample studio 工作区`、`切换工作区到 sample studio`、`Adopt`、`接受历史聊天`、`Panel`、`新会话` 等；英文命令不带 `/` 也能认（`adopt`、`panel`、`status`、`stop`…）。
- 语音转写如果看着像切换指令但没听懂（短句里带 切换/Agent/工作区/adopt 等），不会再当任务执行，而是回复提示并弹出快捷切换面板。
- 修复重载窗口时偶发「两个窗口都待命、飞书连不上」：主窗口锁必须同时满足「PID 存活 + 窗口心跳新鲜」才算有效，释放锁提前到关闭长连接之前并限时 2 秒；主窗口每 5 秒校验锁归属，避免双主窗口。

**窗口连接体验（v0.13.0）**

- 非持有连接的窗口不再显示「执行窗口」，状态栏和侧边栏都显示 **飞书桥：已连接**（共享另一个窗口的长连接），本窗口的任务照常执行、推送飞书。
- 打开/重载一个 VS Code 窗口时，如果当前主窗口没有运行中/排队中的任务，会**自动把飞书连接切到这个刚加载的窗口**；如果主窗口正在跑任务则保持不动（避免打断任务），需要时点「把飞书连接切到本窗口」手动切换。
- 切换后记住该窗口，之后两个窗口同时启动时它优先；侧边栏子项与命令面板入口名称统一为「把飞书连接切到本窗口」。

**主窗口记忆（v0.12.1）**

- 记住上次的主窗口（`primary-pref.json`）：两个窗口都重载时，上次的主窗口优先接管；非上次主窗口的窗口在有锁空闲时会让它先 6 秒，避免每次重载都被另一个窗口抢走。
- 侧边栏「执行窗口」节点下新增 **「切换主窗口到本窗口」** 子项，点一下即接管；状态栏点击或命令面板「飞书桥: 本窗口接管为主窗口」同样有效。手动切过一次后，以后重载就会优先保留那个窗口做主窗口。

**多窗口主/执行窗口（v0.9.1）**

- 一个飞书应用只能有一条长连接，所以多个 VS Code 窗口里只有一个是「主窗口」（持有飞书连接），其它显示为「执行窗口（正常）」：仍然注册自己的工作区，飞书任务会由主窗口自动路由到对应窗口执行，卡片状态照常更新。
- 想让别的窗口当主窗口：命令面板执行 **「飞书桥: 本窗口接管为主窗口」**（或点待命状态栏 / 侧边栏 → 选「本窗口接管为主窗口」），当前主窗口会释放长连接，本窗口在几秒内接管；也可以直接关掉主窗口，其它窗口 4 秒内自动接管。

**语音消息（v0.9.0）**

- 飞书里发语音气泡也能用：扩展下载音频，用本机 faster-whisper（Python 和模型可用环境变量 `FEISHU_BRIDGE_WHISPER_PYTHON` / `FEISHU_BRIDGE_WHISPER_MODEL` 或 `~/.feishu-vscode-bridge/voice.json` 指定，默认查找 HuggingFace 缓存里的 CTranslate2 模型；有 GPU 时走 CUDA，失败回退 CPU）转写成文字，再当普通文字处理。
- 支持自然语言语音指令（短句）：`切换到 codex` / `换成 claude` / `用 custom`、`切到 sample studio 工作区` / `切到 demo`、`新会话`、`查看会话`、`接入会话`、`帮助`、`状态`、`任务列表`、`停止任务`、`通知` / `开启本群通知` 等；其它话按任务内容派发。
- 设置 `feishuBridge.transcribeVoice`（默认 `true`）可关闭；首次转写要加载模型约 8 秒，之后短语音也差不多几秒（每次独立进程）。

**会话接入（v0.6.0，v0.9.0 支持 Codex）**

- `/adopt` 扫描当前工作区的 Claude Code 历史会话（来自 `~/.claude/projects/<workspace>/*.jsonl`，标注来源：VS Code / 终端 / 其他客户端 / SDK、时间和首条提问），点卡片按钮或 `/adopt <序号|会话ID>` 即可把当前飞书会话绑到它上面，下一条消息自动 `--resume` 接着聊。
- 参考 botmux 的 adopt 设计（见 `docs/reference-notes.md`）；目前接入的是**历史会话恢复**，暂未做 tmux/Zellij 等 实时终端桥接。

**流式进度（v0.6.0）**

- 运行中的卡片不再只显示最后一行进度，而是实时列出最近 6 条 Agent 步骤（思考摘要 / 工具调用），最新一条高亮，按 `progressIntervalSeconds` 节流更新。

**会话记忆（v0.5.0）**

- 飞书里每个「会话 + 工作区 + Agent」会记住 Claude 的 `session_id`（Codex 的 `thread_id`）到 `data/sessions.json`：第一次任务新建会话，之后同一处的任务自动加 `--resume <id>` 续接上下文。
- `/session` 查看当前记忆的会话，`/new` 清除当前工作区（所有 Agent）的记忆；不同群聊/不同工作区/不同 Agent 互不干扰。
- 任务卡片底部会显示会话 id 前 8 位；只有成功的任务会更新记忆。

**VS Code → 飞书（状态返回提醒）**

- VS Code 侧边栏「飞书桥」：连接状态、工作区、运行中/排队中/最近任务，可查看详情（打开一份含任务元数据 + 完整日志的 Markdown 文档）、停止、重试。
- 状态栏：`飞书桥: 已连接 / 未配置 / 连接中 / 连接异常 / 模拟模式 / 待命中`，点击打开状态与操作菜单。
- 命令面板：
  - `飞书桥: 扫码创建飞书应用（推荐）`（弹出飞书官方确认页，扫码确认后自动创建应用、写入凭证和白名单并连接；无需手动填 App ID/Secret）
  - `飞书桥: 配置飞书应用`（手动向导：App ID、App Secret、允许的用户 open_id，并自动验证凭证）
  - `飞书桥: 发送消息到飞书`
  - `飞书桥: 新建 Agent 任务`（在 VS Code 里派发，同样把状态卡片发到飞书）
  - `飞书桥: 测试连接`、`飞书桥: 重启连接`、`飞书桥: 显示状态`、`飞书桥: 打开日志`
  - `飞书桥: 模拟收到飞书消息（mock 模式）`（没有飞书凭证时本地演练）
- VS Code 自带任务（`tasks.json` / 终端任务）失败时自动推送飞书（可设为全部通知或关闭）。
- VS Code 里 Claude Code 扩展聊天每轮结束时，通过 `Stop` Hook（`~/.claude/hooks/feishu-stop-notify.py`，只对 `CLAUDE_CODE_ENTRYPOINT=claude-vscode` 生效，飞书桥自己的任务会跳过）把「Claude Code 完成 · 工作区」+ 本轮回复摘要推到飞书。
- 命令行 `feishu-bridge notify "<标题>" "<正文>"`：任何脚本、Agent Hook 都能向飞书推送状态提醒。
- 群聊通知：在群里发 `/notify on`，该群会收到**其当前 `/ws` 工作区**里所有 Agent / 任务的状态更新卡片和 notify 提醒；有群通知目标时不再私聊副本。`/notify off` 关闭，`/notify` 查看目标列表（含每个群绑定的工作区）。也可以在设置 `feishuBridge.notifyChatIds` 里直接填 chat_id（`oc_...`）。
- 引用任务卡片 / 任务消息发文字：按该任务的工作区、Agent、会话继续，结果发回对应聊天；引用后 `/stop` `/retry` `/log` `/status` `/new` 控制该任务。

## 架构

```
飞书客户端 ──(长连接 WebSocket，官方 SDK)──▶ VS Code 扩展 (Agent 飞书桥，主窗口)
   ▲                                              │
   │  机器人消息卡片 (im.message.create / reply / patch)
   │                                              ▼
   └────────────── 飞书开放平台 ◀────── 任务队列 TaskManager
                                                  │ spawn
                                                  ▼
                                    claude -p --output-format stream-json
                                    / codex exec --json / 自定义命令
                                                  ▲
命令行 feishu-bridge ──(127.0.0.1 HTTP API + token)──┘
```

- 传输层：`@larksuiteoapi/node-sdk` 的 `WSClient` 长连接接收 `im.message.receive_v1` 与 `card.action.trigger`，不需要公网地址。
- 每个任务在 `<home>/data/logs/task-<id>.log` 保存完整日志；`tasks.json` 持久化任务历史，VS Code 重启后排队任务继续，运行中被打断的任务标记为失败。
- 同一台机器开了多个 VS Code 窗口时，用 `~/.feishu-vscode-bridge/bridge.lock` 选出一个**主窗口**持有长连接和本地 API，其他窗口待命；主窗口关闭后待命窗口会自动接管。

## 一、创建飞书自建应用

> 建议给这个桥单独建一个应用，不要和 agent-autoloop 等其它长连接工具共用（同一个应用的事件连接会互相抢占）。

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → **创建企业自建应用**（填名称、描述、图标）。
2. **添加应用能力** → 添加 **机器人**。
3. **权限管理** → 搜索并开通：
   - `im:message`（获取与发送单聊、群组消息）或 `im:message:send_as_bot`（以应用的身份发消息）
   - `im:message.p2p_msg:readonly`（读取用户发给机器人的单聊消息）
   - `im:message:update`（更新应用发送的消息卡片，如控制台有此权限项）
   - `im:message.group_at_msg:readonly`（可选：接收群聊中 @机器人 消息事件，仅群聊派发需要）
4. **事件与回调 → 事件配置**：订阅方式选 **使用长连接接收事件** → 添加事件 `im.message.receive_v1`（接收消息）。
5. **事件与回调 → 回调配置**：订阅方式选 **使用长连接接收回调** → 添加回调 `card.action.trigger`（卡片回传交互）。
6. **版本管理与发布** → 创建版本 → 申请发布；**可用范围**包含你自己。
7. 在 **凭证与基础信息** 复制 **App ID**（`cli_` 开头）和 **App Secret**。

## 二、在 VS Code 里配置

1. 在 VS Code 中打开要运行 Agent 的项目文件夹（可多开工作区）。
2. `Ctrl+Shift+P` → **`飞书桥: 配置飞书应用`**：
   - 粘贴 App ID、App Secret；
   - 允许的用户 open_id 先留空（下一步拿到后再填，也可直接填自己的 `ou_...`）。
3. 打开飞书，搜索你的机器人名称，给它发任意消息（比如 `/help`）：
   - 机器人会回复「⛔ 未授权 · 你的 open_id：`ou_xxx`」；
   - 把 `ou_xxx` 填进设置 `feishuBridge.allowedOpenIds`（或重新运行配置命令）。
4. 再发 `/help` 或直接发一段任务文字，就能看到任务卡片实时更新。
5. 也可运行 **`飞书桥: 测试连接`** 验证凭证并发送一条测试卡片。

> 如果设置页里 `feishuBridge.transport` 还是 `mock`，请改成 `openapi` 才会真正连接飞书。

### 没有飞书凭证？先用模拟模式

把设置 `feishuBridge.transport` 改成 `mock`，`feishuBridge.allowedOpenIds` 填 `["ou_owner"]`（任意字符串）。此时不连飞书，发出的卡片记录到 `~/.feishu-vscode-bridge/data/mock-outbox.jsonl`；可以用命令 `飞书桥: 模拟收到飞书消息` 或 `feishu-bridge simulate "<文字>"` 演练完整流程。

## 三、飞书里的用法

| 发送内容 | 作用 |
| --- | --- |
| 任意文字（如 `分析一下 test 为什么失败并修复`） | 派发 Agent 任务到当前工作区 |
| `/help` | 使用帮助 |
| `/status` | 连接、工作区、Agent、任务概况 |
| `/panel`（别名 `/menu` `/切换` `/面板`） | **快捷切换面板**：按钮一点即切 Agent / 工作区 / 新会话 / 接入会话，卡片原地更新可来回切 |
| `/ws` / `/ws <序号或名称>` | 不带参数打开快捷切换面板；带参数直接切换当前会话的工作区 |
| `/agent` / `/agent claude\|codex\|custom` | 不带参数打开快捷切换面板；带参数直接切换当前会话的 Agent |
| `/list` | 最近 10 个任务 |
| `/log [任务号]` | 查看任务日志（默认最新任务） |
| `/stop [任务号]` | 停止指定任务；不写任务号则停止全部 |
| `/retry <任务号>` | 重新执行任务 |
| `/session` | 查看当前工作区 + Agent 记住的会话 id |
| 引用任务卡片/消息 + 任意文字 / `/stop` `/retry` `/log` `/status` `/new` | 不用切换聊天和 Agent，直接按该任务的工作区、Agent、会话续聊或控制它 |
| `/adopt` / `/adopt <序号\|会话ID>` | 接入本机已有的 Claude **或 Codex** 会话（取决于当前 Agent：`/agent claude` 列 Claude 会话，`/agent codex` 列 Codex 会话），之后在飞书续聊 |
| `/notify` / `/notify on` / `/notify off` | 查看通知目标；把当前群加入/移出「VS Code 与命令行任务进度通知」 |
| `/new` | 清除当前工作区记住的会话历史，下个任务开启新会话 |
| `/id` | 查看自己的 open_id / chat_id |

**卡片按钮**：运行中/排队中有「停止」「查看日志」；完成后有「重试」「查看日志」。点击按钮会校验操作者是否在 `allowedOpenIds` 中。

**群聊**：默认忽略群消息。设置 `feishuBridge.allowGroupChats = true` 后，群聊里需要 @机器人（且发送者在 `allowedOpenIds` 中）才会响应；任务卡片回复在群里。

**话题群 / 话题线程（thread_id）**：消息带 `thread_id`（或话题群首条消息通过 `im.v1.message.get` 回填 `thread_id`）时，按 `chatId:threadId` 单独划分 scope：**每个话题各自的工作区（`/ws`）、Agent（`/agent`）、会话记忆（`/session`、`/new`、`/adopt`）**，任务卡片用 `reply_in_thread` 回复在对应话题里，互不串上下文。普通群/私聊仍按整个 chat 一个 scope。

## 四、VS Code 与命令行

### 命令行 `feishu-bridge`

（安装位置：`~/.local/bin/feishu-bridge`，指向本项目的 `dist/cli.js`；需要 VS Code 窗口里的扩展正在运行。）

```bash
feishu-bridge status                       # 连接 / 工作区 / 任务概况
feishu-bridge task "整理一下 README 的错别字" --workspace sample-studio --agent claude
feishu-bridge notify "构建完成" "main 分支 CI 全绿" --level success
feishu-bridge send "部署提醒" "生产环境已更新到 v1.2.3"
feishu-bridge list
feishu-bridge log 12
feishu-bridge stop 12        # 或 feishu-bridge stop --all
feishu-bridge retry 12
feishu-bridge simulate "/status"           # 仅 mock 模式
```

所有命令支持 `--json` 输出原始 JSON。

创建新机器人也可以直接用命令行扫码：

```bash
feishu-bridge setup                    # 默认 profile：飞书官方确认页 → 自动写入 ~/.feishu-vscode-bridge/credentials.json
feishu-bridge --profile studio setup   # 独立的第二个机器人（独立配置目录）
```CLI 通过 `~/.feishu-vscode-bridge/runtime.json` 里的随机 token 访问 `127.0.0.1:17766` 的本地 API（仅监听本机回环地址）。

### 终端 Claude Code / Codex CLI 完成提醒与引用续聊

1. Claude Code（VS Code 扩展与终端会话通用）：把 `scripts/feishu-stop-notify.py` 装到 `~/.claude/hooks/` 并配置为 `Stop` hook：
   ```json
   { "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "/home/<you>/.claude/hooks/feishu-stop-notify.py" }] }] } }
   ```
2. Codex CLI / Antigravity CLI：`scripts/install-local.sh` 会自动链接 `~/.local/bin/feishu-agent-notify` 并运行 `scripts/install-notify-hooks.py`，把 `feishu-agent-notify --agent codex` 写入 `~/.codex/hooks.json` 的 `Stop`、把 `feishu-agent-notify --agent antigravity` 写入 `~/.gemini/config/hooks.json` 命名 hook `feishu-bridge-notify` 的 `Stop`（幂等、保留已有 hook、备份）。Codex hooks 首次变更后：经 `brain switch` 启动会带 `--dangerously-bypass-hook-trust` 直接运行；手动启动如弹出 Hooks review 点一次信任即可。旧通道仍可保留：把 `scripts/feishu-codex-notify.py` 链接为 `~/.local/bin/feishu-codex-notify`，并在 `~/.codex/config.toml` 顶层加 `notify = ["/home/<you>/.local/bin/feishu-codex-notify"]`（与 Stop hook 去重）。
3. 终端会话结束时通知卡片会推到所有 `/notify on` 的群；**引用这张卡片发文字**时，Claude 会优先直接发进该会话正在运行的原终端会话（VS Code 集成终端 idle 时 `sendText`；其它终端/忙碌时经 Claude Code 本地跨会话消息通道注入，需 `~/.claude/settings.json` 设置 `"crossSessionInbound": "accept"`，`install-local.sh` 会自动备份并写入），Codex 用 `codex queue --thread <id> --message <text>` 排队到原终端会话；找不到仍在运行的原会话或投递失败时回退后台 `claude --resume` / `codex exec resume` / Antigravity `agy --conversation <id>` 任务，不再新开 VS Code 终端。引用 `/status` 查看上下文。

> 设置 `feishuBridge.terminalWorkspace` 可以固定 `terminal-cli` 虚拟工作区的目录；留空则自动跟随最近一次终端 Hook 的 cwd。

### 在 Claude Code Hook 里推送完成提醒

在 `~/.claude/settings.json` 的 `hooks.Stop` 里加一条命令，Agent 一停下来就通知飞书：

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "feishu-bridge notify 'Claude Code 已完成' \"$(jq -r '.cwd // empty' <<< \"$CLAUDE_HOOK_INPUT\" 2>/dev/null)\" --level success >/dev/null 2>&1 || true",
            "timeout": 10,
            "async": true
          }
        ]
      }
    ]
  }
}
```

> 上面只是思路示例：Claude Code 各版本的 hook 输入字段不同，请按你实际收到的 stdin JSON 取字段；`|| true` 保证飞书不可达时不影响 Agent。

### 本地 HTTP API

扩展在 `127.0.0.1:<feishuBridge.apiPort>`（默认 17766）提供：

- `GET /status`
- `POST /notify` `{ "title": "...", "body": "...", "level": "info|success|error|warning" }`
- `POST /tasks` `{ "prompt": "...", "workspace": "名称或路径", "agent": "claude|codex|custom", "source": "cli|vscode" }`
- `GET /tasks`、`GET /tasks/:id`、`GET /tasks/:id/log`
- `POST /tasks/:id/stop`、`POST /tasks/:id/retry`
- mock 模式额外有 `POST /mock/incoming`、`POST /mock/action`、`GET /mock/outbox`

除 `/status` 外均需要 `Authorization: Bearer <runtime.json 中的 token>`（实际上 `/status` 也校验）。

## 五、配置项（`feishuBridge.*`）

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `transport` | `openapi` | `openapi` 连飞书；`mock` 本地模拟 |
| `domain` | `feishu` | `feishu` 国内；国际版 Lark 选 `lark` |
| `appId` | 空 | 飞书应用 App ID |
| `allowedOpenIds` | `[]` | 允许派发任务的用户 open_id（只填自己的） |
| `defaultReceiveId` / `defaultReceiveIdType` | 空 / `open_id` | 主动推送（CLI notify、任务卡片、VS Code 任务提醒）默认接收者；留空用 `allowedOpenIds[0]` |
| `agent` | `claude` | 默认 Agent：`claude` / `codex` / `custom` |
| `customCommand` / `customArgs` | `claude` / `-p {prompt} ...` | 自定义 Agent；参数占位符 `{prompt}`、`{workspace}`、`{taskId}`，没有 `{prompt}` 时自动追加到末尾 |
| `maxConcurrentTasks` | `1` | 同时运行任务数，超出排队 |
| `taskTimeoutMinutes` | `60` | 单任务超时（分钟），超时终止进程组 |
| `progressIntervalSeconds` | `5` | 运行中刷新飞书卡片的最小间隔（防限流） |
| `maxResultChars` | `2500` | 卡片结果摘要最大字符数（完整结果在日志里） |
| `allowGroupChats` | `false` | 是否允许群聊 @机器人 |
| `apiPort` | `17766` | 本地 CLI API 端口 |
| `notifyVsCodeTaskEvents` | `failures` | VS Code 自带任务：`off` / `failures` / `all` |
| `keepSessionHistory` | `true` | 按「飞书会话 + 工作区 + Agent」记住 Claude/Codex 会话 id，后续任务自动 `--resume` 续接上下文 |
| `transcribeVoice` | `true` | 飞书语音消息本地 faster-whisper 转写后当文字处理 |
| `notifyFinishMinSeconds` | `10` | 运行超过该秒数的任务在完成/失败时补发顶层完成提醒（`0` = 全部结束任务都提醒） |
| `deliverQuotedToVsCodeChat` | `true` | 引用完成通知卡时投递：VS Code Claude 卡写入该会话活跃 Claude 聊天进程 stdin 显示在原聊天界面（不开终端）；终端 Claude 卡 idle 的 VS Code 集成终端直接 `sendText`，其它情况经本地跨会话消息通道投递到原终端会话（需 `~/.claude/settings.json` 的 `crossSessionInbound: "accept"`）；终端 Codex 卡用 `codex queue` 投递到原终端会话；找不到原会话/失败自动回退后台任务 |
| `terminalWorkspace` | `""` | `terminal-cli` 虚拟工作区目录（留空 = 最近终端 Hook 的 cwd → 主目录） |

App Secret 保存在 VS Code **SecretStorage**（`Agent 飞书桥: 配置飞书应用` 写入），不落在 settings.json 里。

也支持本地凭证文件 `~/.feishu-vscode-bridge/credentials.json`（建议 `chmod 600`）：`{ "appId": "cli_...", "appSecret": "...", "allowedOpenIds": ["ou_..."] }`。设置里的 `feishuBridge.appId` / SecretStorage 为空时自动使用它，`allowedOpenIds` 与设置项取并集；文件变化后扩展会热加载并重连。

### 内置 Agent 命令

- `claude`：`claude -p --output-format stream-json --verbose --permission-mode bypassPermissions -- "<任务>"`（工作目录 = 所选工作区；输出按行解析为进度和最终结果）
- `codex`：`codex exec --json --skip-git-repo-check -s workspace-write -c approval_policy=never -- "<任务>"`
- `custom`：`customCommand` + `customArgs`

> ⚠️ **权限说明**：内置 `claude` 使用 `bypassPermissions`，能在工作区里直接改文件、跑命令（否则在 `-p` 非交互模式下很多工具会被拒绝）。飞书里能派发任务的人=能在这台机器上执行任意命令的人，请务必只把自己的 open_id 放进 `allowedOpenIds`、不要把这个机器人拉进不可信的群。想收紧权限：把 `feishuBridge.agent` 设为 `custom`，`customArguments` 改成你自己的参数（例如 `-p {prompt} --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools Read,Edit,Write`）。

## 六、常见问题

- **长连接建不起来 / 收不到消息**：确认飞书后台「事件配置」和「回调配置」都选了**使用长连接**并已添加对应事件/回调，应用版本已发布，且可用范围包含你自己；确认没有别的程序（其它电脑、lark-cli、agent-autoloop 的 feishu 通道）在用同一个飞书应用的长连接。
- **发送消息失败（权限/机器人不可用）**：检查应用是否开启机器人能力、是否开通 `im:message`（或 `im:message:send_as_bot`）、版本是否已发布；改完权限后需要重新发布版本。
- **卡片点按钮没反应**：检查「回调配置」是否订阅 `card.action.trigger`；点击卡片右下角的日志或查看 `feishu-bridge` 日志（VS Code → `飞书桥: 打开日志`）。
- **更新卡片失败**：卡片更新接口只能修改机器人自己发的消息，本扩展所有任务卡片都是机器人发送的；如果失败会在日志里记录原因，最终状态卡片会重试一次。
- **多个 VS Code 窗口（一个机器人管所有窗口）**：同一 bridge home 下的每个 VS Code 窗口都会自动注册自己的工作区并在本地开一个执行服务（`~/.feishu-vscode-bridge/windows/*.json`，3 秒心跳）。其中一个窗口是主窗口，持有飞书长连接与任务队列；`/ws` 会列出**所有窗口**的项目文件夹；任务按所选工作区自动路由到拥有该文件夹的窗口执行（输出/停止/超时都正常回传）。新开一个 VS Code 窗口不用任何配置，打开项目后它的文件夹就会出现在 `/ws` 里。主窗口关掉后另一个窗口几秒内自动接管飞书连接。若想让某个窗口用独立的机器人，再用 `feishuBridge.profile`（独立数据目录与凭证）或 `~/.feishu-vscode-bridge/workspace-profiles.json` 映射。
- **VS Code 重启后任务没了？**：历史任务保留在 `~/.feishu-vscode-bridge/data/tasks.json`，日志在 `data/logs/`；重启时仍在运行的进程会被终止并标记「任务中断」，排队中的任务会继续执行。
- **WSL + VS Code Remote**：扩展和长连接跑在 WSL 的 extension host 里；WSL 内需要能访问 `open.feishu.cn`。CLI 在 WSL 终端里使用。

## 七、开发、测试与打包

```bash
npm install
npm run build        # esbuild 打包 dist/extension.js 和 dist/cli.js
npm run typecheck    # tsc --noEmit
npm test             # 15 个测试：解析器、TaskManager、Bridge + MockTransport、HTTP API、CLI
npm run package      # 生成 agent-feishu-bridge-<版本>.vsix
bash scripts/install-local.sh   # 构建 + 打包 + 安装进 WSL 的 VS Code Server，并链接 feishu-bridge 到 ~/.local/bin
```

- 源码：`src/core/` 是不依赖 `vscode` 的纯 Node 逻辑（TaskManager、Bridge、卡片、飞书/模拟传输、HTTP API），可以单独测试；`src/extension.ts` 只做 VS Code 集成（树视图、状态栏、命令、SecretStorage、单主窗口锁、VS Code 任务监听）；`src/cli.ts` 是命令行。
- 安装后需要在 VS Code 里 **开发人员: 重新加载窗口**（或重开窗口）让新版本扩展生效。
