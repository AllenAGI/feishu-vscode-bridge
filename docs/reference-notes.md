# 参考项目精读笔记（2026-12-22）

来源：[botmux](https://github.com/deepcoldy/botmux) 与 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)（浅克隆阅读）；另查看 `@larksuite/channel` 0.6.0 包类型（仅阅读，未运行其代码）。

## 1. 扫码配置（botmux + lark-bridge）

- 两者最终都调用 `@larksuiteoapi/node-sdk` 的 **`registerApp()`**（我们已安装的 SDK 1.78.0 原生就有，无需新依赖）：
  - `onQRCodeReady({url, expireIn})` 给出飞书官方确认页链接（QR/浏览器）。
  - `addons` 可预置：`scopes.{tenant,user}`、`events.items.{tenant,user}`、`callbacks.items`、`preset`；`appPreset` 可预置应用名/描述/头像；`createOnly` 禁止误绑已有应用。
  - 确认后 `resolve({client_id, client_secret, user_info:{open_id, tenant_brand}})`，扫码人 open_id 直接可用作白名单。
- botmux 的 `src/setup/registration-manifest.ts` 在注册后还做了线上回读与补配：
  - `GET /open-apis/application/v6/applications/:appId?lang=zh_cn` 校验 `event.subscription_type === 'websocket'`、`callback.callback_type === 'websocket'`、`online_version_id`；
  - `PATCH /open-apis/application/v7/applications/:appId/config` body `{event:{subscription_type:'websocket'},callback:{callback_type:'websocket'}}` 修正订阅方式；
  - `GET /open-apis/application/v6/scopes` 回读授权是否生效；缺失时走网页控制台自动化（我们未搬这套 5000 行的网页自动化，仅回读+提示 warning）。
- **我们落地（v0.6.0）**：`src/core/qrSetup.ts`（`registerApp` + 上述回读/修 PATCH + 写 credentials.json）；VS Code 命令「飞书桥: 扫码创建飞书应用（推荐）」与 `feishu-bridge setup [--profile] [--name] [--lark]`。

## 2. 会话接入 / 接力（botmux `docs-site/docs/zh/adopt.mdx`）

- botmux `/adopt` 支持两类：① 通过 tmux / Zellij / Herdr 等 旁路读写正在跑的终端（实时桥接、`/detach` 断开）；② 历史会话：扫磁盘上同 CLI 可 resume 的会话，选中后用 `--resume <id>` 在原工作目录重新拉起。
- 会话模型：话题群每个话题一个会话；普通群可配 reply-mode；私聊默认整条私聊一个连续会话；`/new` `/resume` `/close` `/fork` `/relay`（搬去别的群）。
- 权限三层：对话权 / 操作权 / 管理权；卡片回调只允许发起人点。
- **我们落地（v0.6.0）**：借鉴「历史会话恢复」做 `/adopt`：
  - 直接读取 Claude Code 的会话文件 `~/.claude/projects/<slug>/*.jsonl`（slug = 工作区绝对路径非字母数字替换为 `-`），按 mtime 排序，读首段拿首条用户提问作标题、`cwd` 校验、`entrypoint` 标来源（`claude-vscode` → VS Code，`cli` → 终端，其他入口 → 通用客户端标签）。
  - 卡片按钮（`act: 'adopt'`，回传 `sessionId/workspace/agent`）或 `/adopt <序号|ID>` 绑定到 `TaskManager.sessions`（同一 `chat|workspace|agent` 键），下一条任务 `--resume` 续接。
  - 未做：tmux/Zellij 等 PTY 实时桥接、跨群 `/relay`、`/fork`。

## 3. 流式卡片（botmux `docs/zh/cards.md`、lark-bridge `src/bot/run-flow.ts` / `interactive-card.ts`）

- botmux 默认每轮一张状态卡，用 xterm 渲染终端画面 → 图片更新（很重），另有「动态单卡」模式把思考/工具调用/最终答复都放同一张卡原地更新；CoT 用飞书原生流式消息；卡片按钮（停止/重启/关闭/压缩/终端按键）齐全。
- lark-bridge 更轻：`@larksuite/channel` 的 `createLarkChannel().stream()` + 卡片更新，按 chat/topic 维护 session（`sessions.resumeFor(scopeId, cwd)`），消息运行中排队、`/new` `/cd` `/ws use` `/stop` 可打断；附件直接下载给 agent。
- **我们落地（v0.6.0）**：保持现有单卡 patch 架构（稳定、无需换 SDK），把「当前进度」从单行升级为最近 6 条步骤列表（`Task.steps`，思考摘要/工具调用），最新一条高亮。未搬：终端截图卡片、卡片内终端按键、附件下载、消息运行中合并/排队。

## 4. 后续可做的（按价值排序）

1. 附件/图片：飞书发图/文件 → 下载到工作区临时目录并把路径塞进 prompt（lark-bridge 做法）。
2. `/fork`：复制当前会话到新话题/新 session 并行做另一件事（Claude 支持 `--fork-session` 之类需验证）。
3. 运行中消息排队/打断的细粒度：同 chat 已有队列（任务级 FIFO）；可做「运行中再发消息」的 `--resume` 追加或 `/stop` 快捷按钮已有。
4. 实时终端桥接（tmux/Zellij 等 PTY）——工作量大且强依赖本机终端环境，暂缓。
