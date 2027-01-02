# Agent 飞书桥 (Feishu Bridge for VS Code)

飞书 ↔ VS Code 双向通信扩展：**在飞书里给机器人发一段文字，就能把 Agent 任务派发到 VS Code 当前工作区运行；任务进度、结果、错误实时回传到同一张飞书卡片**。也可以从 VS Code 或命令行把状态提醒推送到飞书。

- 扩展 ID：`allen-local.agent-feishu-bridge`（VS Code 侧边栏「飞书桥」）
- 命令行工具：`feishu-bridge`（`status` / `task` / `notify` / `ask` / `ask-status` / `list` / `log` / `stop` / `retry` / `doctor` / `setup`）
- 本地数据目录：`~/.feishu-vscode-bridge/`（`tasks.json`、`logs/`、`bridge.log`、`runtime.json`）

## 功能

**飞书 → VS Code（任务分发）**

- 私聊机器人直接发一段文字 = 派发一个 Agent 任务（默认 Claude Code，可切 Codex 或自定义命令）。
- 任务卡片实时更新：⏳ 排队中 → 🟡 运行中（当前进度、已运行时长）→ ✅ 完成（结果摘要）/ ❌ 失败（错误）/ ⏹ 已停止。
- 卡片按钮：`停止`、`重试`、`查看日志`、`返回任务`。
- 聊天命令：`/help`、`/status`、`/ws`（切换工作区）、`/agent`（切换 Agent）、`/list`、`/log`（完整日志）、`/diff`、`/doctor`、`/stop`、`/retry`、`/id`。
- 只接受 `allowedOpenIds` 里的用户；陌生人发消息会收到带自己 `open_id` 的授权提示，不会执行任何操作。

**本机网页与视频从飞书打开（v0.25.0）**

- **本机文件/视频网关**：`data/mobile-lan.json` 新增 `files` 配置（当前配置：`externalPort: 18793`、`prefix: "/_files/"`、`roots: ["~/videos"]`）。`scripts/mobile-lan-proxy.mjs` 在已映射的 `18793` 端口上拦截 `/_files/...`，直接流式提供白名单目录里的文件（支持 `HEAD`、`Range` 206 分段播放、`Content-Type`/`inline`、中文/空格路径编码；禁止目录列举与路径穿越，白名单外一律 404）；复用现有 Windows portproxy/防火墙，无需新增端口转发。
- **自动改写**：任务卡片结果/错误/进度、`/log` 日志文本、完成提醒、`notify` 通知正文、Hook 完成通知（Claude/Codex/Antigravity，含旧桥热生效）里的 `file:///...` 链接与指向白名单目录的 Markdown 绝对路径，会改写为 `http://<LAN host>:18793/_files/<相对路径>`；白名单外路径保持原样。既有 `ports` 映射的 `http://127.0.0.1:<port>/...` 网页链接继续改写为 `http://<host>:<外端口>/...`。
- 当前示例：`film.mp4` → `http://192.168.1.5:18793/_files/studio5-CW3Rrm/director/53bdc6b946eda5/film.mp4`；新增根目录只需在 `mobile-lan.json` 的 `files.roots` 里加路径并重载代理服务（`systemctl --user restart feishu-bridge-mobile-proxy`）。
- 说明：Hook 脚本位于热生效层，已有的完成通知链路立即生效；任务卡片/日志的改写与 v0.23+ daemon 模式随重载后的新扩展生效。

**引用运行中任务卡片说「进度播报」走 Side question（v0.26.25）**

- 问题：任务运行中引用任务卡片发「进度播报」时，`isProgressQuestion` 只识别「进度怎么样」「进度呢」等问句，以及要求时间/状态助词的问法，没有识别「进度播报」「播报进度」「播报一下」这类祈使式进度请求，结果被当作改任务/普通消息入队排队。
- 修复：`isProgressQuestion` 补充进度播报祈使句式识别（如「进度播报」「播报一下当前进度」「汇报一下进度」「进度同步下」「查一下进度」），引用运行中任务卡片和同会话普通消息都会按只读 Side question 回答，不再排队。
- 验证：新增引用任务卡片发「进度播报」、同会话发「播报一下当前进度」走 Side question 的回归测试；`npm test` 118/118、typecheck、build 通过；版本 0.26.25。

**上下文超限自动切新会话继续执行并回传结果（v0.26.18）**

- 问题：旧会话达到上下文阈值时，brain 的 `UserPromptSubmit` hook 返回 `blocked_by_hook`，飞书桥把这个阻断文案直接当成任务结果发回，没有自动用新会话继续处理；而且后台桥任务被误判成 VS Code origin，brain 尝试找不存在的 VS Code 窗口切会话并反复失败。
- 修复：
  - 前台调用方托管：brain 新增 `AGENT_BRAIN_DEFER_SWITCH=1`（飞书桥为 Claude 任务自动注入）。达到上下文阈值时不尝试打开 VS Code/终端窗口，而是写交接并以 `blocked_by_hook` 返回明确的“上下文超限，调用方将切换新会话”原因；PreInvocation/Stop 不再排队 `pending_auto_switch`。
  - 飞书桥：`agentParsers.ts` 识别 `blocked_by_hook` 的上下文超限消息（兼容旧格式）为 `context_overflow`；`TaskManager` 收到后不把阻断文案当最终结果，而是在原任务卡里自动启动全新 Claude 会话（不续接旧会话），把用户原始请求、旧会话 token 数/ID 和旧 transcript 路径写进续接 prompt（可被 session alias 识别），新会话完成后在原卡片回传，并在结果开头明确标注「♻️ 旧会话上下文超限（约 N tokens），已自动切换到新会话继续处理」。会话映射更新到新会话，后续引用/续聊自动走新会话；新会话仍被拦截则明确报错而不是展示 hook 文案。
- 验证：新增 brain defer-switch 测试与飞书桥 parser/TaskManager 自动重试测试；brain `unittest` 103/103、bridge `npm test` 109/109、typecheck、build 通过；版本 0.26.18。

**Side question 只用于简单提问，需要改任务的消息正常入队执行（v0.26.24）**

- 调整：同工作区/同会话有任务运行时，以及引用运行中任务卡片发消息时，只有简单提问/进度询问（如「进度怎么样」「这个参数是啥」「现在合入 main 之前审查都是 codex 做么？」）走只读 Side question；需要修改代码/任务的消息（如「把 low_speed_foot 改成默认」「帮我修一下」「继续完成…」）会作为正常后续任务排队，等当前任务结束后执行，能正常改文件。
- 实现：`Bridge.isSimpleSideQuestion(text)` 识别进度询问、只读问题与改任务指令（显式动作请求 / 把…改… / 祈使句），`handleText` 普通同会话分支与 quotedTask 分支都据此分流；更新 `/help` 与 `/btw` 用法提示。
- 验证：新增「引用运行中任务卡片发改任务 → 队列任务」「同会话改任务队列 + 简单提问仍 Side question」测试；`npm test` 117/117、typecheck、build 通过；版本 0.26.24。

**主任务上下文超阈值时 Side question 自动改用新只读会话（v0.26.23）**

- 问题：主任务会话上下文超过阈值（如 620k > 600k tokens）后，Side question 用 `--resume 主会话 --fork-session` 启动会被 UserPromptSubmit Hook 以 `blocked_by_hook` 拦截；`runSideQuestion` 未识别 `context_overflow`，把 init 文案「会话已启动（model）」当成回答，导致卡片只显示/停留在启动文案、拿不到真正结果。
- 修复：`parseAgentLine` 给 init 事件加 `init` 标记（Claude/Codex/Antigravity）；`TaskManager.runSideQuestion` 识别 `context_overflow` 并自动去掉 `--resume/--fork-session` 用全新只读 plan 会话重试（prompt 已带主任务请求/进度/最近步骤/日志路径，可只读查日志），不再把「会话已启动」当答案；仅当确实没有输出时才给明确提示。
- 验证：新增 parser init 标记断言与「Side question 旧会话超阈值 → 新只读会话重试」测试；实测原命令复现 blocked_by_hook，去掉 resume 后返回正常；`npm test` 115/115、typecheck、build 通过；版本 0.26.23。

**引用运行中任务卡片发普通消息也走 Side question（v0.26.22）**

- 问题：引用运行中任务卡片发普通消息时，`handleText` 的 `quotedTask` 分支此前只对「进度/状态问句」走 Side question，其余消息仍走 `enqueueQuotedFollowup` 入队成新任务（被用户感知为新建任务/会话）。
- 修复：引用任务分支在对 quoted 任务做工作区校验与控制命令处理后，命中「quoted 任务运行中」或「quoted 任务所在/当前工作区+会话有运行中任务」时直接走 `handleSideQuestion`（只读 Side question），不再排队/新建后续任务；不同工作区/不同会话仍走原 quoted follow-up 逻辑。同步更新 `/btw` 无运行中任务提示。
- 新增测试：引用运行中任务卡片发普通消息 → Side question 回复、不新增任务、不排队。
- 备注：本次改动写入源码/测试/版本 0.26.22；当前会话运行环境除工作区外为只读（`/tmp`、`/home` 写入 EROFS），尚未执行 typecheck/build/test 与 daemon 热拷，待环境恢复后补跑验证。

**同工作区/同会话运行中消息改为 Side question（v0.26.21）**

- 按用户要求调整：同一工作区、同一会话（同一群/话题，或共享同一 Agent 会话）已有任务运行时，之后发的普通消息（含询问进度/状态）都作为只读 **Side question** 处理，立即在单独卡片回答，不再排在队列里等主任务结束；不同工作区或不同会话仍保持现有任务队列/并发调度逻辑。
- 实现：`Bridge` 新增 `runningTaskInSameSession(scope, workspacePath, agent)`（按工作区+Agent+同 scope 或共享 session id 匹配运行中任务），`handleText` 在入队前命中则走 `handleSideQuestion`；更新 `/help` 与 `/btw` 用法提示、README 说明。
- 验证：更新「同会话运行中消息走 Side question」测试并新增「不同工作区/会话仍正常排队」测试；`npm test` 113/113、typecheck、build 通过；版本 0.26.21。

**恢复任务完成顶层消息提醒（v0.26.20）**

- 问题：此前为了避免与原任务卡片重复，`sendCompletionAlert` 只在通知群**没有收到任务卡片**时才补发顶层提醒；正常任务的卡片就在原群，导致任务完成只剩卡片原地状态变化（飞书 patch 不触发新消息通知），用户收不到完成提醒。
- 修复：恢复为任务运行达到 `feishuBridge.notifyFinishMinSeconds`（默认 10 秒）后，在完成/失败时向匹配该工作区的通知目标发送一条新的顶层完成/失败提醒（含会话、任务概述、耗时与结果摘要），与任务卡片状态更新并存；短于阈值仍只更新卡片。
- 验证：更新完成提醒测试断言「卡片 patch + 新顶层提醒均存在」，短任务阈值测试保留；`npm test` 112/112、typecheck、build 通过；版本 0.26.20。

**需要选择的选择卡片强提醒（v0.26.19）**

- 背景：选择卡片（`ask` / `AskUserQuestion` / 提交确认等）如果只在群里普通发送，容易被消息流淹没或漏掉。
- 实现：所有选择卡片发送后自动发起飞书加急（`im.message.urgentApp / urgentSms / urgentPhone`），默认 `feishuBridge.askUrgentMode: "phone"`，按「电话 → 短信 → 应用内」逐级回退（可设为 `sms` / `app` / `off`）。
- 回退：如果群内加急因权限/额度失败，会补发一张同样的选择卡片到每个 `allowedOpenIds` 用户单聊并再次尝试加急，确保用户直接收到提醒；仍失败时至少单聊卡片本身会正常送达。
- 已验证加急 API 调用路径；当前飞书应用尚未开通加急权限（`im:message.urgent` / `:sms` / `:phone` 及对应 `_send`），开通并发布应用版本后电话/短信/应用内加急才会真正生效，在此之前会走单聊补发兜底。
- 新增测试：`ask` 卡片默认触发 phone 加急、phone 失败回退 sms、三级全失败补发单聊卡片并再次加急；`npm test` 112/112、typecheck、build 通过；版本 0.26.19。

**提交确认选择卡片不再过期（v0.26.17）**

- 问题：任务结束后推送的「是否提交当前改动？」选择卡片默认 540 秒截止，用户稍晚点选就提示已过期，无法再确认提交/推送。
- 修复：新增 `src/core/askPolicy.ts` 统一识别提交确认类问题（问题含「提交改动 / 是否提交」且选项含「提交…」与「暂不提交 / 先不提交」，如「是否提交并推送本轮 E2E 实验改动？」）；CLI 与执行核心两侧都强制这类卡片不过期（`timeoutSeconds = 0`、`expiresAt = 0`，卡片不显示截止时间），并继续自动延后到任务结果之后推送。`feishu-bridge ask --timeout 0` 也可让任意选择卡片不过期。
- 重启保留：已发出的不过期提交确认卡片在 daemon 热重启后会从 `asks.json` 恢复为待选择状态（不会像普通等待中的旧卡片那样被标记过期），仍可直接点击并自动续接会话。
- 验证：新增 CLI `--timeout 0`、提交确认卡片不过期与 daemon 重启后仍可点选测试，`npm test` 108/108、typecheck、build 通过；版本 0.26.17。

**上下文切换后新会话结果回传飞书 + 避开切换引导词当标题（v0.26.16）**

- 问题：任务运行中触发上下文阈值自动切换时，旧会话的 `claude -p` 会输出一条 `Operation stopped by hook: ...已自动切换...` 的 result；飞书桥把它当成了任务最终结果，而同一包装器里原地重启的新会话（`brain agent-run`）输出的是纯文本、不是 stream-json，所以新会话真正跑完的总结没有更新到飞书任务卡。
- 修复：`agentParsers.ts` 新增 `hook_stop` 事件识别（`stopped_by_hook` / `Operation stopped by hook`）；`TaskManager` 收到后不写入任务结果，而是保留运行状态并把切换提示作为进度，随后收集同一进程后续输出的纯文本（也兼容新会话若输出 stream-json），任务退出时把新会话文本作为最终结果；上下文切换进度也会记录到任务卡步骤。新会话如果没有文本输出会给出明确提示而不是旧 hook 文案。
- 会话标题兜底跳过「你是接手 … 工作的 … 会话」上下文切换引导词，不会再把整段 handoff prompt 当作会话主标题。
- 验证：新增 parser 与 TaskManager 上下文切换测试，`npm test` 全过；版本 0.26.16。

**修复 CI 日期敏感测试导致 GitHub Actions 失败（v0.26.14）**

- 问题：推送 `57cce4b` 后 GitHub Actions `build` job 在 `npm test` 失败（typecheck/build 通过）。根因是既有 quota 测试把数据时间写死在 2026-12-27 并在 `/quota` 卡片里断言「今天 14:30」，但 Bridge 渲染使用真实 `Date.now()`，跨到 12-28 后变成「昨天」。
- 修复：`CapacityResult` 增加可选 `now` 时钟覆盖，`Bridge.buildQuotaCard` 透传 `result.now`（默认仍为 `Date.now()`），quota 测试的 `quotaProvider` 返回固定 `now`，CI/本地不再依赖运行日期；`npm test` 105/105 通过。

**修复中间回复重复推送（v0.26.13）**

- 问题：v0.26.11 的中间回复监听每 1 秒轮询一次，但飞书 API 发送耗时可能超过 1 秒；上一轮发送还未完成时下一轮轮询再次取到同一条 pending 文本，导致同一条中间回复被连续推送两次（legbot 工作区 Codex 会话出现多条相同卡片）。
- 修复：`pollReplyWatches` 增加互斥标志，上一轮轮询（含发送）未完成时跳过新 tick；pending 队列改为发送前先出队、失败再放回；同时按规范化文本做 15 秒内去重（覆盖 transcript 重复写入同一文本的情况）。新增慢发送重叠轮询 + 重复文本测试，`npm test` 104/105（唯一失败仍为既有 quota 日期敏感测试），typecheck/build 通过。

**引用「已投递到…」确认卡片继续同一会话（v0.26.15）**

- 引用机器人发回的 `💻 已投递到 VS Code Codex 聊天` / `Claude 聊天` / `终端会话` 确认卡再发消息时，会继续投递到一个卡片对应的同一会话（沿用工作区、Agent、会话 id 及重定向关系），不再因为该确认消息未登记而退回当前聊天的默认 Agent / 旧会话、带出很老的会话主标题。
- 新发出的确认卡会写入 `data/quoted-contexts.json`（与完成通知卡同样的引用上下文机制）。

**快捷切换面板支持 Antigravity（v0.26.12）**

- `/panel`（以及 `/agent`、`/ws` 无参数）的 Agent 按钮新增 `antigravity`：点击即可把当前聊天/话题切到 Antigravity（`agy`），后续任务按 Antigravity CLI 执行；也可以直接发 `antigravity`、`/agent antigravity` 或语音「切换到 antigravity」切换。
- 默认 Agent 设置（VS Code 配置、daemon-settings、CLI `--agent`）同步接受 `antigravity`。
- 额外虚拟工作区新增 `multi_agent_cooperation`（`~/workspace/multi_agent_cooperation`），在 `/panel`、`/ws` 列表里直接可选。

**Agent 需要你决策时推送可点选择卡片（v0.26.0）**

- **给 Agent 的决策选项 = 飞书可点选择卡片**：新增本地 API `POST /ask`、`GET /ask/:id`、`GET /asks`、`POST /ask/:id/cancel` 与 CLI `feishu-bridge ask "<问题>" --option "选项1" --option "选项2"`。卡片显示问题、补充说明（`--detail` / `--body`）和每个选项（`--option "标签|说明"`，最多 8 个）；点击按钮会走现有卡片回调 `card.action.trigger`（`act: "ask"`），桥校验 `allowedOpenIds` 后把选择结果写回等待中的请求，并把卡片原地更新为「✅ 已选择 / ⌛ 已过期 / 🚫 已取消」（镜像到多个目标群的卡片副本也会同步更新）。等待超时默认 540 秒（`--timeout` 1–1800 秒，`--timeout 0` 表示不过期；提交确认类问题自动不过期；超时 CLI 退出码 3、取消退出码 4）；`--no-wait` 只发卡片返回选择 ID，`ask-status <选择ID>` 查询状态；`--workspace` 默认取 `FEISHU_BRIDGE_WORKSPACE` 或当前目录，任务内调用（带 `FEISHU_BRIDGE_TASK_ID`）会同时投到该任务所在聊天；也可用 `--target oc_xxx|ou_xxx` 指定聊天。选择记录持久化在 `data/asks.json`，重启后未完成的旧选择标记为过期。选择卡片发送后自动发飞书加急强提醒（`askUrgentMode` 默认 `phone → sms → app`，群内失败时补发用户单聊卡片并重试加急）。
- **Claude Code 的 AskUserQuestion 自动转到飞书**：新增 PreToolUse Hook `scripts/feishu-ask-hook.py`（`install-local.sh` 会复制到 `~/.claude/hooks/` 并幂等写入 `~/.claude/settings.json` 的 `PreToolUse` matcher `AskUserQuestion`，保留已有 hook 并备份）。当 Claude Code 在 VS Code 聊天或终端里要问你问题（带选项的 `AskUserQuestion`）时，Hook 调用 `feishu-bridge ask` 把问题与选项推成飞书选择卡片并等待点击；用户点选后返回 `permissionDecision: deny` + `permissionDecisionReason`（含所选选项），模型据此直接继续，不再停在本地选择框上。等待默认 180 秒（可用 `FEISHU_ASK_HOOK_TIMEOUT` 调整）；超时/桥不可用/多选问题会自动静默回退到本地 AskUserQuestion 界面。
- **其他 Agent（Codex / Antigravity / 自定义）**：在需要用户决策时运行 `feishu-bridge ask`（Bash/Shell 工具建议把超时设为 600000ms），命令会阻塞到用户点选并把所选标签打印到 stdout（`用户已在飞书选择：…`）；也可用 `--json` 获取原始结果。
- 说明：卡片按钮回调复用现有长连接事件；`ask` 的 Web/API 逻辑在 daemon / 扩展核心中，v0.26.0 装入后执行核心热重启即生效（Hook / CLI 本身即刻生效）。`/doctor` 新增待选择卡片统计，`/help` 增加提示。

**会话来源标注：新建还是续接（v0.24.0）**

- 飞书桥发出的任务卡（排队/运行/完成/失败）、日志卡、任务完成提醒、引用任务续聊路由卡和引用通知投递确认卡，都会明确标注 **🆕 新建会话** 或 **♻️ 续接会话 `xxxxxxxx…`（未新建会话）**。
- 任务在真正启动时会按当前会话记忆重新判定一次，所以排队期间前面任务刚建立的会话也会被后续任务续接，卡片随之更新为「续接会话」。
- 引用 VS Code Claude / Antigravity 或终端 Claude / Codex 完成通知卡的直接投递确认固定显示「♻️ 续接会话 `xxxxxxxx…`（未新建会话）」，表示消息进入了原会话，而不是新开了一个会话。
- 任务日志开头也会写入 `会话：新建会话（没有可续接的历史会话）` 或 `会话：续接已有会话 <id>（未新建会话）`；`/tasks` HTTP API 的摘要新增 `sessionMode`（`new` / `resume`）、`sessionId`、`resumedSessionId` 字段。

**独立执行核心（daemon / sidecar，v0.23.0）**

- 飞书长连接、任务队列、HTTP API、通知/去重/日志解码等核心逻辑已迁移到独立进程 `dist/daemon.js`（`~/.vscode-server/extensions/.../dist/daemon.js`），由 VS Code 扩展按需拉起（`feishuBridge.useDaemon`，默认开启；核心不可用时自动回退内嵌模式）。`runtime.json` 会带 `"daemon": true`，`CLI` / Hook / `/doctor` 等透明指向该进程。
- **热更新**：改完 `src/core/*` 或 `src/daemon.ts` 后运行 `npm run build`，扩展会监听到 `dist/daemon.js` 变化，在**没有运行中/排队任务**时自动重启执行核心（无需重载 VS Code；有任务时等空闲后重启，日志会提示）；也可随时运行命令「飞书桥: 重启执行核心（热更新）」或 CLI/状态面板手动重启。只有扩展宿主内的 UI/胶水代码（`src/extension.ts` 等）变化才需要重载窗口。
- 多窗口：每个 VS Code 窗口仍运行 `WindowAgent` 注册工作区并执行本窗口工作区的任务；守护进程通过 `WindowAgent` 路由/投递引用续聊；虚拟工作区（`terminal-cli` / `extra-workspaces.json`）由 daemon 本机直接执行。
- 设置同步：扩展把读取到的 `feishuBridge.*` 设置写入 `~/.feishu-vscode-bridge/data/daemon-settings.json`（权限 `0600`）并通过 `POST /admin/settings` 热推送；修改设置/凭证即时生效。旧版内嵌窗口与 daemon 并存时，daemon 会通过 `handoff.request` 让旧主窗口释放连接，避免双连接。
- 守护进程在没有任何 VS Code 窗口心跳且无活动任务约 60 秒后自动退出（`FEISHU_BRIDGE_DAEMON_IDLE_MS` 可调）。

**完整日志与不重复通知（v0.22.0 / v0.22.1）**

- **日志/结果不截断**：Hook 完成通知不再截断最终回复（原 2600 字符上限已移除）；`/log [任务号]`、`/tasks/<id>/log` 和 `feishu-bridge log <任务号>` 返回完整日志；普通长内容按约 9000 字节自动拆成最多 4 条卡片（带 `（1/N）` 标记），超过约 36 KB 的通知/日志会自动上传为文件消息（如 `task-<id>.log`）并在卡片给出预览，全文不丢；任务结果 `tasks.json` 完整保存不再截到 20000 字符；卡片的 `maxResultChars` 默认从 2500 提高到 6000（超过卡片预算时会提示用 `/log` 看全文）。
- **不重复发消息**：
  - 飞书入站事件按持久化的 `recentIds` 去重（重连/窗口重载后补拉不再重复执行同一条消息；容量 1000 条）；
  - Claude / Codex / Antigravity 完成 Hook 会传 `--turn-key`（同一用户轮次的稳定键：Claude 用户消息 uuid / Antigravity `USER_INPUT` 的 step+时间 / Codex turn_id 或用户消息哈希）；同一个 `turn-key` 的后续通知（如 Antigravity 多步中间结果、重复触发的 Stop）**原地更新已发卡片**而不是再发一条新消息；内容完全相同的重复 Hook 还会在本地短时去重；
  - **不再重复发任务完成提醒**：任务完成/失败只原地更新任务卡片（卡片已镜像到目标群）；顶层完成提醒仅在某个通知群没有收到任务卡片时才补发（v0.22.1 起），不会再出现「卡片 + 同内容顶层提醒」两条重复消息；
  - 任务完成提醒每个任务只发一次；所有卡片/文件发送继续带飞书 `uuid` 幂等键与限流重试。
- **自检与变更预览**：飞书命令 `/doctor`（或 `feishu-bridge doctor`、`GET /doctor`）输出连接状态、本地 API、工作区、Agent CLI 版本、最近失败任务、通知群、日志路径等；`/diff [任务号]` 查看该任务工作区的 `git status --short` / `git diff --stat`。
- **安全加固**：本地 HTTP API 除 Bearer token 外新增 `Host` 头校验（拒绝非 `127.0.0.1`/`localhost`，防 DNS rebinding）；所有发往飞书的通知/文本卡片/日志文本会脱敏常见密钥（`Bearer`、`sk-*`、`ghp_*`、`xox*`、`AKIA*`、`AIza*`、私钥块、`app_secret=` 等）；Windows 下停止/超时任务用 `taskkill /T /F` 终止整棵进程树；Claude Side question 在父任务有会话时带 `--resume <id> --fork-session`，不污染主上下文。

**任务概述 + 额外虚拟工作区（v0.21.0）**

- **所有回给飞书的任务/通知卡片都带「任务概述」**：任务卡（含日志卡、停止回复、完成提醒）、Side question、引用续聊/投递确认、引用上下文 `/status`、`feishu-bridge notify` 通知卡正文顶部都显示 `**任务概述**：…`，通知卡片标题也会附上一段简短概述；任务卡同时把概述放在标题里，飞书通知预览也能看出是干嘛的。
- **所有发往飞书的消息在任务描述之前显示会话 id（v0.26.2）**：完成通知（Claude / Codex / Antigravity Hook，含旧桥热生效层）正文在 `**任务概述**` 前加 `**会话**：\`<完整 session_id>\``，卡片标题在任务概述前加 `· 会话 <前 8 位>`；任务卡/日志卡把 `**会话**：…` 行移到 `**任务概述**` 之前并在标题加会话短 id；`/ask` 选择卡片在问题前显示完整会话 id、标题加短 id；`feishu-bridge ask/notify` 未显式传 `--session-id` 时自动读取当前 Agent 环境变量（`CLAUDE_CODE_SESSION_ID` / `CLAUDE_SESSION_ID` / `CODEX_THREAD_ID` / `ANTIGRAVITY_CONVERSATION_ID`）。
- **引用旧会话卡片自动转到上下文切换后的新会话（v0.26.3）**：当 Claude / Codex / Antigravity 会话因上下文超限（或手动切换）而开了新会话后，再引用**旧会话的完成通知卡片**发消息时，桥会自动找到该旧会话的后继新会话并把消息投递/续接到新会话，不再尝试恢复已失效的旧会话、也不会再被旧会话的上下文超限 Hook 拦下。识别方式：读取新会话开头切换提示里的旧 transcript/session 引用（`接手 … 会话` / `旧会话完整记录`）+ `~/.local/state/agent-brain/switch.json` 的切换时间，支持链式连续切换（旧 → 中 → 最新）；同时更新已保存的引用上下文（记录 `redirectedFrom`），投递确认卡会注明「旧会话 → 新会话」，后续再引用同一张旧卡片也直接走新会话。已经发出的旧卡片无需重新发送，首次引用时实时解析；不依赖重载 VS Code（随 daemon 热重启生效）。
- **Claude Code / Codex / Antigravity 完成通知提取本轮用户请求**：`feishu-stop-notify.py`、`feishu-agent-notify.py`、`feishu-codex-notify.py` 从 transcript / `input-messages` 提取最后一条真实用户请求作为任务概述，写入正文并传 `--task-summary` 给 `feishu-bridge notify`（旧版桥也能直接从正文看到）；Antigravity 会去掉 `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` 包装，Codex 会跳过注入的 `AGENTS.md` 指令。
- **固定目录的额外虚拟工作区**：在 `~/.feishu-vscode-bridge/data/extra-workspaces.json` 写入 `["/path", ...]` 或 `[{"name": "显示名", "path": "/目录"}]`（支持 `~`，目录需存在），即可在 `/ws`、`/panel` 列表里多出这些工作区。它们和 `terminal-cli` 一样由主窗口在对应目录本机执行，不需要 VS Code 窗口打开该目录；固定目录用路径作为绑定键，`terminal-cli` 仍使用 `@terminal-cli`。当前已配置 `allen-agent-brain`（`~/workspace/allen-agent-brain`）、`feishu-bridge`（`~/workspace/feishu-vscode-bridge`）和 `multi_agent_cooperation`（`~/workspace/multi_agent_cooperation`）。

**引用 VS Code Antigravity 通知卡投递到原聊天界面（v0.21.1）**

- 在飞书里**引用来源为 VS Code Antigravity 的完成通知卡片**发文字时，桥会把消息直接投递到对应 VS Code 窗口里正在运行的 **Antigravity 聊天面板**：扫描 `~/.gemini/antigravity/daemon/hub_*.json`（按进程 `--add-dir` 匹配工作区，跳过终端 CLI 的 `antigravity-cli`），调用该窗口本地 hub 的 Connect RPC `SendUserCascadeMessage`（与 Antigravity 网页聊天输入框同款接口）。
- 发送前读取该会话上一轮用户消息的 `userConfig` / `userAgentSpec`（`GetConversationMetadata` + `GetCascadeTrajectorySteps` FULL 逆向分批读取），沿用原会话的模型、planExecute 等配置；拿不到时回退 `GetCascadeModelConfigData` 默认模型。
- 飞书侧成功回复「💻 已投递到 VS Code Antigravity 聊天」确认卡；找不到 hub/会话或 RPC 失败时回复「⚠️ VS Code 聊天投递失败，改走后台任务」，回退为 headless `agy` 任务并带 `--app_data_dir=antigravity --conversation <id>`（终端 CLI 来源仍用默认 `antigravity-cli` profile），不再出现 `trajectory not found`。
- 说明：依赖 Antigravity 本地 hub 的 Connect JSON RPC（未公开接口，版本升级可能变化）；hub 只在对应 VS Code 窗口的 Antigravity 面板启动后存在。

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
- 说明：VS Code Claude 聊天投递依赖 Claude Code 扩展的会话进程与 stdin 协议（未公开接口）；VS Code Antigravity 聊天投递依赖 Antigravity 本地 hub 的 Connect RPC（未公开接口）；终端 Claude 原会话投递依赖 Claude Code 的本地跨会话消息协议（未公开接口，版本升级可能变化），终端 Codex 投递依赖 `codex queue`（v0.179+）。直接输入 VS Code 集成终端只在该 Claude 会话 `status=idle` 时进行，避免在权限/信任弹窗上误按回车。
- 支持主窗口和另一个注册的 VS Code 窗口（按通知记录的工作区找到持有该工作区的窗口；终端会话的 cwd 不是任何 VS Code 工作区时由主窗口执行跨会话投递）；仅处理带 `sessionId` 的 `source=vscode,agent=claude|antigravity` 和 `source=terminal,agent=claude|codex` 引用上下文。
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

- **同工作区/同会话运行中发消息走 Side question，不同工作区/会话走正常队列**：如果当前工作区+会话已有任务在运行，直接再发普通文字（含询问进度/状态，如「进度怎么样」「跑完了么」）会作为 **Side question**：主任务继续运行，桥另起一个只读的独立 Agent 进程（Claude `--permission-mode plan` / Codex `-s read-only`），带上主任务原始请求、最近进度与日志路径去回答你的问题，结果更新在单独的 Side question 卡片里；也可显式发送 `/btw <问题>` 或 `btw <问题>`（支持 `btw:` / `btw：`）强制只读提问。不同工作区或不同会话的消息仍按正常任务队列/并发调度执行。命令（`/stop`、`/log` 等）和切换 Agent / 工作区仍按原逻辑生效；引用任务卡片续聊也不变。
- **长任务完成/失败补发顶层提醒**：飞书原地更新卡片（`patch`）不会触发新消息提醒，所以任务运行达到 `feishuBridge.notifyFinishMinSeconds`（默认 `10` 秒，设为 `0` 表示每个结束任务都提醒）后，在匹配该工作区的通知群再发一条顶层完成/失败提醒卡片（含摘要，同样改写手机链接）；短任务只更新原卡片，避免每个任务双消息。

**群通知默认开启 + 引用续聊卡片直达对应聊天（v0.18.0）**

- **群聊默认 `notify on`**：允许的用户在任意群里和机器人说话（发任务、`/ws`、`/panel` 等）时，该群会自动加入通知目标并绑定当前 `/ws` 工作区，不需要先发 `/notify on`；`/notify off` 会持久记住关闭（`data/notify-disabled.json`），之后该群消息不会自动重新开启，`/notify on` 可恢复。
- **引用续聊 / 重试的新任务卡片改为对应聊天的顶层新消息**：不再挂在被引用消息下面的回复链里（之前 Feishu 会把它折叠在引用线程中不容易看到）。同工作区跨聊天引用时卡片直接发到原任务对应的聊天；本地任务引用时发在当前聊天；其他同工作区通知群仍收到镜像卡片。

**更稳的表格渲染 + 手机可打开链接（v0.17.0）**

- **表格兜底增强**：`sanitizeFeishuMarkdown` 现在兼容单横线分隔符（`| - | - |`）、对齐表头、无表头/截断的管道表格、引用块里的表格；终端 Claude / Codex 完成通知的摘要上限从 1200 提到 2600 字，减少表格被截断成残缺原始 `|` 的情况。Feishu 卡片 markdown 不支持原生表格；v0.26.10 起卡片改为渲染原生 `table` 组件，仅在无法使用表格组件时回退成 `- **列名**：值 · ...` 列表。
- **手机打开本机网页**：新增 `data/mobile-lan.json` 配置（`{ "host": "192.168.1.5", "ports": { "3978": 13978, "8792": 18792 } }`）；任务卡片的结果/错误/进度、以及 `notify` 通知正文里的 `http://127.0.0.1:PORT/...` / `http://localhost:PORT/...` 会自动改写成 `http://<host>:<映射端口>/...`，保留原路径/参数/markdown 格式，未配置映射的端口保持不变。
  - 手机访问 WSL 里的本地服务时，在 Windows 上配置端口转发（`netsh interface portproxy` 0.0.0.0:外端口 → 127.0.0.1:代理端口）和仅 `LocalSubnet` 的防火墙放行；外端口不要直接转发到只接受 localhost Host/Origin 的服务。
  - `scripts/mobile-lan-proxy.mjs` 是配套的就近反向代理：监听 `127.0.0.1:(外端口+30000)`（例如 13978→本机代理端口 43978），把 Host/Origin 改写为对应本地端口，把响应里的 `Access-Control-Allow-Origin` 还原成手机页面的 origin，并把 HTML/JSON 里的 `127.0.0.1/localhost:内端口` 改成 `host:外端口`（支持 Allen Studio 这类单文件前端 + 多个本地 API 服务），同时提供 v0.25.0 的 `/_files/` 本机视频/文件网关。用 systemd 用户服务 `feishu-bridge-mobile-proxy.service` 常驻；Windows portproxy 的 `connectport` 填 `外端口+30000`。
- **非通知群提示**：v0.16.1 起在未 `/notify on` 的群切换 `/ws` 时，会提示“本群尚未开启通知：发 `/notify on` 后才会接收 X 工作区的任务提醒”。

**terminal-cli 工作区身份隔离修复（v0.26.1）**

- 任务与通知路由改用稳定的 `workspaceKey`（`@terminal-cli` / 真实工作区路径），不再只按物理路径比较：`terminal-cli` 跟随最新终端 cwd 时可能与某个真实工作区同路径，旧逻辑会让两边互串。
- 修复后：在 Terminal CLI 群发的任务会归属 `terminal-cli`（本机执行，不再被当成同名目录的 VS Code 工作区/窗口任务），卡片只回到 Terminal CLI 群，不再镜像到 Legbot 等真实工作区群；真实工作区的任务卡片/非终端通知也不会再漏进 Terminal CLI 群。
- 终端来源的完成通知仍按原规则发到所在工作区群和 `terminal-cli` 群（当终端 cwd 匹配时）；引用续聊、`/ask` 选择卡片同样按稳定 key 定位目标。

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
- 命令行 `feishu-bridge ask "<问题>" --option "A" --option "B"`：Agent 需要用户决策时推可点选择卡片并等待点选结果；Claude Code 的 `AskUserQuestion` 也由 PreToolUse Hook 自动转到飞书。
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
feishu-bridge ask "选择发布方式？" --option "直接发布|立即上线" --option "先灰度" --workspace sample-studio
feishu-bridge ask-status ask_xxx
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
- `POST /ask` `{ "question": "...", "options": ["A", "B"] | [{"label":"A","description":"..."}], "detail": "...", "workspace": "名称或路径", "timeoutSeconds": 540, "wait": true, "target": "oc_xxx" }`、`GET /ask/:id`、`GET /asks`、`POST /ask/:id/cancel`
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
| `maxConcurrentTasks` | `1` | 同时运行任务数上限；不同会话/工作区可并行，同一会话或同一工作区同时只跑一个，其余排队 |
| `taskTimeoutMinutes` | `60` | 单任务超时（分钟），超时终止进程组 |
| `progressIntervalSeconds` | `5` | 运行中刷新飞书卡片的最小间隔（防限流） |
| `maxResultChars` | `6000` | 卡片结果展示最大字符数（卡片约 30KB 上限；超过时提示用 `/log` 看全文，日志/通知分条或文件发送不截断） |
| `allowGroupChats` | `false` | 是否允许群聊 @机器人 |
| `apiPort` | `17766` | 本地 CLI API 端口 |
| `notifyVsCodeTaskEvents` | `failures` | VS Code 自带任务：`off` / `failures` / `all` |
| `keepSessionHistory` | `true` | 按「飞书会话 + 工作区 + Agent」记住 Claude/Codex 会话 id，后续任务自动 `--resume` 续接上下文 |
| `transcribeVoice` | `true` | 飞书语音消息本地 faster-whisper 转写后当文字处理 |
| `askUrgentMode` | `phone` | 选择卡片发飞书加急强提醒：`phone`（回退短信/应用内）/ `sms`（回退应用内）/ `app`（仅应用内）/ `off`；群内失败时补发用户单聊卡片并加急 |
| `notifyFinishMinSeconds` | `10` | 任务运行达到该秒数后，完成/失败时向匹配该工作区的通知目标发送新的顶层完成提醒（卡片原地更新在飞书不触发新消息提醒；`0` = 每个结束的任务都发） |
| `deliverQuotedToVsCodeChat` | `true` | 引用完成通知卡时投递：VS Code Claude 卡写入该会话活跃 Claude 聊天进程 stdin 显示在原聊天界面（不开终端）；终端 Claude 卡 idle 的 VS Code 集成终端直接 `sendText`，其它情况经本地跨会话消息通道投递到原终端会话（需 `~/.claude/settings.json` 的 `crossSessionInbound: "accept"`）；终端 Codex 卡用 `codex queue` 投递到原终端会话；找不到原会话/失败自动回退后台任务 |
| `terminalWorkspace` | `""` | `terminal-cli` 虚拟工作区目录（留空 = 最近终端 Hook 的 cwd → 主目录） |
| `useDaemon` | `true` | 使用独立执行核心（daemon/sidecar）托管核心逻辑，支持热更新；不可用时自动回退内嵌模式。切换需重载窗口 |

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
npm test             # 80 个测试：解析器、TaskManager、Bridge + MockTransport、HTTP API、CLI、Hook 去重/长日志、ask 选择卡片、daemon 独立核心/热重启/窗口路由
npm run package      # 生成 agent-feishu-bridge-<版本>.vsix
bash scripts/install-local.sh   # 构建 + 打包 + 安装进 WSL 的 VS Code Server，并链接 feishu-bridge 到 ~/.local/bin
```

- 源码：`src/core/` 是不依赖 `vscode` 的纯 Node 逻辑（TaskManager、Bridge、卡片、飞书/模拟传输、HTTP API），可以单独测试；`src/extension.ts` 只做 VS Code 集成（树视图、状态栏、命令、SecretStorage、单主窗口锁、VS Code 任务监听）；`src/cli.ts` 是命令行。
- 安装后需要在 VS Code 里 **开发人员: 重新加载窗口**（或重开窗口）让新版本扩展生效。

**手机飞书视频无声修复（v0.26.4）**

- 现象与原因：手机飞书里打开电脑侧 `film.mp4` 能播放画面但没有声音。排查发现视频本身有正常音量（`mean_volume -18.3 dB`），但音频轨道是 **MP3-in-MP4**（`codec_name=mp3`、`codec_tag=mp4a`）；桌面浏览器可解，iOS/手机端原生播放器通常按 `mp4a` 当 AAC 解码，结果静音。部分 Director/ffmpeg 产物会默认用 `libmp3lame` 写 MP4。
- 修复（文件网关热生效，无需重载 VS Code）：`scripts/mobile-lan-proxy.mjs` 在 `/_files/` 提供 `.mp4/.m4v` 前先用 `ffprobe` 检查音频编码；不是 AAC（如 mp3/pcm）时，用 `ffmpeg -c:v copy -c:a aac -b:a 192k -movflags +faststart` 只转码音频、视频流原样复制，输出缓存到 `~/.cache/feishu-bridge/media/<hash>-<mtime>-<size>.mp4`，同一次文件后续 Range 请求直接走缓存并记住判断结果；音频已是 AAC 或无音轨的文件保持原文件直出。转码失败会自动回退原文件并写日志。
- 验证：真实 `film.mp4` 经网关首次请求约 2.7s 生成缓存，之后 HEAD/Range 约 60–80ms；缓存文件 `ffprobe` 为 `h264 + aac`，`volumedetect` 音量与原文件一致（`-18.3 dB` 均值 / `-1.7 dB` 峰值）。代理服务已重启，正在运行新逻辑。

**Codex VS Code 聊天投递来源/文案修复（v0.26.5）**

- 修复 Codex 在 VS Code 聊天（`codex_vscode` / `originator=codex_vscode, source=vscode`）里的 Stop Hook 被误判为终端会话：`scripts/feishu-agent-notify.py` 与 `scripts/feishu-codex-notify.py` 优先读取 Codex transcript 首行 `session_meta`（`originator`/`source`）判断来源，不再依赖祖先进程名（避免把 `codex-code-mode-host` 之类的辅助进程误当终端）；仅在没有 `session_meta` 时回退祖先链扫描（并只在发现 `app-server` 时判 VS Code）。新通知卡片标题为 `Codex 完成 …`（无「终端」后缀）、正文 `**来源**：VS Code`。
- 桥接层（daemon）补齐 VS Code Codex 引用上下文投递：`canDeliverQuotedContext` 允许 `vscode+codex`，确认卡/日志显示「💻 已投递到 VS Code Codex 聊天」而非终端；由于旧版扩展只通过 `source=terminal` 走 `codex queue --thread`，传输层对 Codex 仍传 `source=terminal`（投递机制不变，只是 UI/日志按真实来源显示），无需重载 VS Code。
- 历史误标的旧 Codex 卡片：引用时用 transcript 的 `session_meta` 自动纠正 `quoted-contexts.json` 中的 `source`（terminal → vscode），旧卡片也能显示 VS Code Codex 聊天并走队列投递。终端 Codex（`codex-tui`/`source=cli`）保持「终端」文案不变。
- 新增 2 项回归测试（Hook 来源识别 + 旧卡片自动纠正/VS Code Codex 投递），`npm test` 86/86、typecheck、Python `py_compile`、build 全过；真实会话 `01a2b4fc…` dry-run 验证来源为 vscode。

**先发结果、再发是否提交卡片（v0.26.6）**

- 问题：Agent 在任务里调用 `feishu-bridge ask "是否提交当前改动？"` 会立刻把选择卡片发到飞书并阻塞等待，任务最终结果要等 Agent 退出后才更新/发送，所以顺序总是「提交卡片 → 结果」。用户要求改为「结果 → 是否提交」。
- 新增 `feishu-bridge ask ... --after-result`（HTTP/API `deferUntilResult: true`）：
  - 任务内调用时立即返回（不会阻塞当前回合），`asks.json` 记录为延后待发；
  - 任务结束 `onTaskEvent(finished)` 先等待初始任务卡创建完成、再 `flushCard` 把最终结果写入任务卡/发出完成提醒，最后才发送延后选择卡片；
  - 卡片超时从实际发送时刻开始计算；任务被停止时取消未发送的延后卡片；
  - 用户点选后，桥自动用原任务的工作区/Agent/会话/聊天入队一个后续任务（`resumeSessionId` 续接原会话），提示语包含所选标签，由 Agent 执行 `git commit` + `git push` / 仅 commit / 暂不提交等；不会重复触发同一张卡片；
  - `--after-result` 只允许在飞书桥任务内使用（需要 `FEISHU_BRIDGE_TASK_ID`）；非任务场景继续使用原有阻塞 `ask`。
- 自动识别兼容：任务内 `feishu-bridge ask "是否提交当前改动？"` 且选项包含「暂不提交」时，即使旧提示词/旧 Agent 未带 `--after-result` 也会自动延后；`--json` 调用与 `AskUserQuestion` Hook 不参与自动延后（仍阻塞等待点选以返回给当前调用）。
- 内部改动：`AskRecord/AskSummary/AskInput` 增加 `taskId/targets/timeoutSeconds/deferUntilResult/followUpOnAnswer/followUpStarted/deferred`；`flushCard` 记录每个任务的在途 Promise（`cardFlushRuns`）以便 `finished` 事件准确等待最终结果刷新；`onTaskEvent(created)` 记录初始化 Promise 供结果排序等待。
- 验证：新增 2 项测试（Bridge 延后卡片顺序 + 点选自动续接任务；CLI 自动识别提交问题并延后），`npm test` 88/88、typecheck、build 全过。
- 版本兜底：CLI 会读取 `runtime.json` 的 daemon 版本；若执行核心仍是 < 0.26.6，`--after-result` / 自动提交识别会自动回退为普通阻塞 `ask` 并在 stderr 提示等待核心热重启后再用，避免旧核心忽略延后字段导致卡片先发或点选后无人续接。

**飞书查看各 Agent 剩余额度与重置时间（v0.26.7）**

- 新增飞书命令 `/quota`（中文别名 `/额度`、`/余量`、`/用量`；语音说“查看额度/剩余额度/额度”也可识别），在 `/panel` 快捷面板也加了「📊 查看额度」按钮；点击后返回一张卡片，列出：
  - **Codex** 各账号（当前账号标记 ✅、plan、`limit_reached` 标记）5 小时 / 每周剩余百分比与重置时间；
  - **Claude** 5 小时 / 每周 / 每月剩余百分比与重置时间；
  - **Antigravity** 下 Gemini / Claude 分组的剩余与重置时间；
  - **Gemini / Qwen / Copilot / Cline** 的登录状态、说明、余额与周期结束时间等；
- 数据来自 WSL 本机 `ai-capacity --json`（可用 `FEISHU_BRIDGE_CAPACITY_BIN` 覆盖路径），每次 `/quota` 实时查询；剩余 ≤5% 的窗口标红/橙色并让卡片变橙，20% 以下橙；时间显示为本地日期时间 + 相对倒计时（如“今天 14:30（2 小时 30 分钟后）”），不展示账号邮箱。
- 实现：新增 `src/core/quota.ts`（`fetchCapacity` + `buildQuotaReport`），Bridge 增加 `quotaProvider` 注入（测试）与 `buildQuotaCard`；`/quota` 命令、`/panel` 按钮 `act=quota`、帮助卡片更新；新增 quota 测试，`npm test` 89/89、typecheck/build 全过；版本 0.26.7，daemon dist 已热拷，任务结束后空闲自动热重启生效。

**任务运行中问进度自动 Side chat + 中间回复推送飞书（v0.26.11）**

- **运行中任务询问进度走 Side chat**：某个聊天/话题有任务正在运行时，用户发「进度怎么样」「跑完了么」「现在做到哪了」「什么状态」「啥情况」等询问进度/状态的消息，会自动当作 **Side question**（只读 side chat）处理：主任务继续运行不打断、不排队；飞书先立即回一张含**当前进度 + 最近步骤**的 ack 卡片，再另起只读 Agent 结合主任务原始请求、实时进度与日志回答，结果原地更新回飞书。其他普通消息仍按 v0.26.8 默认进入任务排队，显式 `/btw` / `btw` 仍可强制 Side question。
- **引用 VS Code / 终端会话后，用户问的中间回复也实时推回飞书**：以前引用 Claude Code / Codex 完成通知卡片发消息后，只有整轮结束的 Stop Hook 才推回结果；现在对 VS Code Claude/Codex 聊天、终端 Claude/Codex 会话的引用投递，会从投递时的 transcript 偏移开始监听新写入的 assistant 文本，每出现一段文本回复就以「中间回复」卡片实时回复到用户发消息的聊天/话题（带会话主标题，支持表格/链接改写，并登记为可引用上下文）。同一轮 Stop Hook 的最终摘要如果已经作为中间回复推过，会原地把那张卡片更新为完成卡片，不重复发消息；Stop Hook 到达后停止监听，避免把之后 VS Code 里的普通聊天误推到飞书。
- 实现：新增 `src/core/replyWatcher.ts`（增量读取 JSONL、Claude/Codex assistant 文本提取、transcript 路径解析）；`Bridge` 增加引用投递后的监听表与轮询（`replyWatchPollMs` 可调，默认 1s）、中间回复卡片发送/引用登记、与 Stop Hook `turnKey` 去重合并；`handleText` 新增进度问句识别 `isProgressQuestion`，命中运行中任务时转 Side question；`localSessions.ts` 导出 `findClaudeTranscript`；新增 3 项测试（transcript 增量读取/提取、中间回复推送与去重停止、运行中进度提问 Side chat 不排队），`npm test` 103/104（唯一失败为既有 quota 日期敏感测试，与本次无关），typecheck、build 通过。

**飞书卡片原生表格：横屏 / 左右拖动查看长表格（v0.26.10）**

- 任务结果、错误、通知、文本卡片、Side question、选择卡片里的 Markdown 管道表格不再转成难读的 `- 列名：值` 项目符号，而是生成飞书卡片原生 `table` 组件：列对齐、表头加粗、首列冻结，列总宽超出卡片时可**左右拖动查看**，手机**横屏**也能看到更多列；宽表格下方会提示「左右拖动查看完整列 · 手机横屏可看更多列」。
- 列宽按内容估算并固定为 96–260px（保证长文本可读，同时让多列表格真正产生横向滚动），每页最多 10 行由飞书表格自带翻页；单张卡片最多 5 个表格，超出或单表过大时自动回退项目符号/截断行数并提示（任务卡会提示用 `/log <任务号>` 看全文），避免超过飞书卡片 30KB 限制。
- 兼容处理：支持无外层竖线、单横线分隔、对齐、引用块、单元格里的内联代码 `a|b` 与 `\|` 转义；代码块中的表格保持原样；表格单元格里的 LaTeX 公式仍会转成可读文本。表格组件要求飞书客户端 v7.4+（`lark_md` 单元格 v7.10+）。
- 实现：`cards.ts` 新增 `feishuMarkdownElements`，`taskCard` / `notifyCard` / `textCard` / `askCard` 统一走该函数拆分为 markdown + table 元素；`splitTableRow` 改为识别反引号内竖线；新增 6 项表格/卡片测试，typecheck、build 通过。

**飞书消息显示会话主标题（v0.26.9）**

- 每条与 Agent 会话相关的飞书消息（任务卡/日志卡/完成提醒、Hook 完成通知、选择卡片、Side question、引用投递/续聊确认、停止回复等）都会在卡片标题最前面加 `【会话主标题】`，并在正文第一行加 `**主标题**：…`，这样在同一聊天里能一眼看出消息对应哪段会话。
- 主标题取自各 Agent 自己的会话标题：Claude Code transcript 最新 `ai-title`（没有时回退到首条用户消息）、Codex `session_index.jsonl` 的 `thread_name`、Antigravity `annotations/<会话id>.pbtxt` 的 `title`；查询失败或会话未知时卡片保持原样。
- 实现：`localSessions.ts` 新增 `resolveSessionTitle`；`cards.ts` 的 taskCard/logCard/notifyCard/askCard/textCard 支持会话标题前缀与主标题行；Bridge 用会话 id + 工作区 + Agent 解析并短时缓存（5 秒），覆盖任务、通知、选择卡片与引用/Side question 等路径；新增 3 项测试（标题解析、卡片标题、Bridge 任务/通知），`npm test` 93/93、typecheck、build 通过。
