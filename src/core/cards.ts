import type { AskOption, AskSelected, AskStatus, SendTarget, Task, TaskStatus, WorkspaceInfo } from './types.ts';
import { byteLength, formatClock, formatDuration, firstLine, redactSecrets, taskOverview, truncate } from './util.ts';

export type CardTemplate = 'blue' | 'wathet' | 'green' | 'yellow' | 'orange' | 'red' | 'grey' | 'purple' | 'indigo';

export function statusMeta(status: TaskStatus): { emoji: string; label: string; template: CardTemplate } {
  switch (status) {
    case 'queued':
      return { emoji: '⏳', label: '排队中', template: 'grey' };
    case 'running':
      return { emoji: '🟡', label: '运行中', template: 'blue' };
    case 'succeeded':
      return { emoji: '✅', label: '任务完成', template: 'green' };
    case 'failed':
      return { emoji: '❌', label: '任务失败', template: 'red' };
    case 'stopped':
      return { emoji: '⏹', label: '已停止', template: 'grey' };
    default:
      return { emoji: '❔', label: String(status), template: 'grey' };
  }
}

export function statusEmoji(status: TaskStatus): string {
  return statusMeta(status).emoji;
}

/** Human-readable new/resumed session indicator for task cards and alerts. */
export function sessionModeLabel(task: Task): string {
  const prior = task.resumedSessionId || task.resumeSessionId;
  if (task.sessionMode === 'resume' || (!task.sessionMode && prior)) {
    const id = (prior || task.sessionId || '').slice(0, 8);
    return `♻️ 续接会话${id ? ` \`${id}…\`` : ''}（未新建会话）`;
  }
  if (task.sessionMode === 'new') {
    const id = task.sessionId ? ` \`${task.sessionId.slice(0, 8)}…\`` : '';
    return `🆕 新建会话${id}`;
  }
  if (task.sessionId) return `会话 \`${task.sessionId.slice(0, 8)}…\`（未记录是否新建）`;
  return '⏳ 启动时确定（新建或续接）';
}

function baseCard(template: CardTemplate, title: string, elements: object[]): object {
  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template,
      title: { tag: 'plain_text', content: title },
    },
    elements,
  };
}

interface ButtonSpec {
  text: string;
  type?: 'default' | 'primary' | 'danger';
  act: string;
  taskId?: number;
  /** Extra fields merged into the callback value. */
  value?: Record<string, unknown>;
}

function actionRow(buttons: ButtonSpec[]): object {
  return {
    tag: 'action',
    actions: buttons.map((b) => ({
      tag: 'button',
      text: { tag: 'plain_text', content: b.text },
      type: b.type ?? 'default',
      value: {
        act: b.act,
        ...(b.taskId !== undefined ? { taskId: b.taskId } : {}),
        ...(b.value ?? {}),
      },
    })),
  };
}

const LATEX_SYMBOLS: Record<string, string> = {
  times: '×',
  cdot: '·',
  div: '÷',
  pm: '±',
  mp: '∓',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  neq: '≠',
  ne: '≠',
  approx: '≈',
  equiv: '≡',
  propto: '∝',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: 'Σ',
  prod: '∏',
  int: '∫',
  oint: '∮',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  cdots: '⋯',
  ldots: '…',
  dots: '…',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};

function latexToText(input: string): string {
  let s = input;
  for (let i = 0; i < 3; i += 1) {
    s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)');
  }
  s = s.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
  s = s.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|boldsymbol|vec|bar|hat)\s*\{([^{}]*)\}/g, '$1');
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '');
  s = s.replace(/\\[A-Za-z]+/g, (m) => LATEX_SYMBOLS[m.slice(1)] ?? '');
  s = s.replace(/\\[,;:! ]/g, ' ');
  s = s.replace(/\\\\/g, '; ');
  s = s.replace(/\\/g, '');
  s = s.replace(/\^\{([^{}]*)\}/g, '^($1)').replace(/_\{([^{}]*)\}/g, '_($1)');
  return s.replace(/[ \t]+/g, ' ').trim();
}

function mathSpan(raw: string): string {
  const text = latexToText(raw);
  if (!text) return '';
  return /[\\^_{}|<>]/.test(text) ? `\`${text.replace(/`/g, "'")}\`` : text;
}

function splitTableRow(line: string): string[] {
  let t = line.trim().replace(/^>\s?/, '').trim();
  t = t.replace(/^\|/, '').replace(/\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim().replace(/^>\s?/, '').trim();
  if (!t.includes('-') || !t.includes('|')) return false;
  const cells = splitTableRow(t);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^\s*>\s?/, '').trim();
}

function isStrictGridRow(line: string): boolean {
  const t = stripBlockquotePrefix(line);
  if (!t.startsWith('|') || !t.endsWith('|')) return false;
  return splitTableRow(t).length >= 2;
}

function tableRowBullet(headers: string[], row: string[]): string | null {
  const parts: string[] = [];
  const count = Math.max(headers.length, row.length);
  for (let c = 0; c < count; c += 1) {
    const value = (row[c] ?? '').trim();
    if (!value) continue;
    const header = (headers[c] ?? '').trim();
    parts.push(header ? `**${header}**：${value}` : value);
  }
  return parts.length ? `- ${parts.join(' · ')}` : null;
}

/** Turn GFM / borderline pipe tables into bullet lists that Feishu card markdown can actually display. */
function convertTables(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const stripped = stripBlockquotePrefix(lines[i]);
    const nextLine = lines[i + 1] ?? '';
    // A) standard GFM table: header row + separator row (supports 1+ dashes, alignment, optional outer pipes, blockquote).
    if (stripped.includes('|') && splitTableRow(stripped).length >= 2 && isTableSeparatorLine(nextLine)) {
      const headers = splitTableRow(stripped);
      let j = i + 2;
      const rows: string[][] = [];
      while (j < lines.length) {
        const rowLine = stripBlockquotePrefix(lines[j]);
        if (!rowLine || !rowLine.includes('|')) break;
        rows.push(splitTableRow(rowLine));
        j += 1;
      }
      if (!rows.length) {
        out.push(lines[i]);
        i += 1;
        continue;
      }
      for (const row of rows) {
        const bullet = tableRowBullet(headers, row);
        if (bullet) out.push(bullet);
      }
      out.push('');
      i = j;
      continue;
    }
    // B) pipe grid without a separator line (e.g. a model forgot the separator, or a truncated table).
    if (isStrictGridRow(lines[i])) {
      let j = i;
      const rows: string[][] = [];
      while (j < lines.length && isStrictGridRow(lines[j])) {
        rows.push(splitTableRow(lines[j]));
        j += 1;
      }
      if (rows.length >= 2) {
        const headers = rows[0];
        for (const row of rows.slice(1)) {
          const bullet = tableRowBullet(headers, row);
          if (bullet) out.push(bullet);
        }
        out.push('');
        i = j;
        continue;
      }
    }
    // C) stray pipe row (truncated/partial table): still render readable cells instead of raw pipes.
    if (isStrictGridRow(lines[i])) {
      const cells = splitTableRow(lines[i]).filter(Boolean);
      if (cells.length >= 2) out.push(`- ${cells.join(' · ')}`);
      else out.push(lines[i]);
      i += 1;
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }
  return out;
}

/**
 * Make assistant markdown render cleanly in Feishu cards:
 * - pipe tables → bullet lists (Feishu cards don't render tables)
 * - LaTeX math ($...$, $$...$$, \(...\), \[...\]) → readable plain/unicode text
 * - markdown headings / horizontal rules → bold / line
 * Fenced code blocks are left untouched.
 */
export function sanitizeFeishuMarkdown(text: string): string {
  if (!text) return '';
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith('```')) return part;
      let t = part;
      t = t.replace(/\$\$([\s\S]+?)\$\$/g, (_m, math: string) => `\n${mathSpan(math)}\n`);
      t = t.replace(/\\\[([\s\S]+?)\\\]/g, (_m, math: string) => `\n${mathSpan(math)}\n`);
      t = t.replace(/\\\(([\s\S]+?)\\\)/g, (_m, math: string) => mathSpan(math));
      t = t.replace(/(?<![\\$])\$(?!\$)([^$\n]+?)\$(?!\$)/g, (match, math: string) => {
        const inner = String(math).trim();
        if (!/[\\^_{}=<>]/.test(inner)) return match; // likely currency
        return mathSpan(inner);
      });
      t = t.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/gm, '**$1**');
      t = t.replace(/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '────────');
      return convertTables(t.split('\n')).join('\n');
    })
    .join('');
}

export interface TaskCardOptions {
  maxResultChars?: number;
  /** Render the expanded log view instead of the compact status view. */
  logView?: boolean;
  logText?: string;
  /** e.g. `第 2/5 段` shown in the log view header. */
  partLabel?: string;
  /** Extra markdown rendered below the log code block (e.g. file-attachment note). */
  note?: string;
  queuedAhead?: number;
}

/** Keep as much result text as fits the Feishu card byte budget without cutting mid-character. */
function fitCardText(text: string, maxChars: number, maxBytes = 16000): { text: string; truncated: boolean } {
  const str = String(text ?? '');
  if (str.length <= maxChars && byteLength(str) <= maxBytes) return { text: str, truncated: false };
  let cut = Math.min(maxChars, str.length);
  while (cut > 0 && byteLength(str.slice(0, cut)) > maxBytes) {
    cut = Math.floor(cut * 0.8);
  }
  if (cut > 1 && /[\uD800-\uDBFF]/.test(str[cut - 1])) cut -= 1;
  return { text: str.slice(0, Math.max(0, cut)), truncated: true };
}

export function taskCard(task: Task, opts: TaskCardOptions = {}): object {
  const maxResultChars = opts.maxResultChars ?? 6000;
  const meta = statusMeta(task.status);
  const durationEnd = task.endedAt ?? Date.now();
  const duration = task.startedAt ? formatDuration(durationEnd - task.startedAt) : '-';

  const overview = taskOverview(task.prompt, 600);
  const shortOverview = taskOverview(task.prompt, 36);
  const sessionLabel = sessionModeLabel(task);
  const sessionTitleId = task.sessionId ? task.sessionId.slice(0, 8) : '';

  if (opts.logView) {
    const logText = redactSecrets(opts.logText ?? '（暂无日志）').replace(/```/g, '`\u200b``');
    return baseCard(
      'wathet',
      `📜 任务 #${task.id} 日志${shortOverview ? ` · ${shortOverview}` : ''}${opts.partLabel ? ` · ${opts.partLabel}` : ''}`,
      [
      {
        tag: 'markdown',
        content:
          `**会话**：${sessionLabel}\n\n` +
          `**任务概述**：${overview}\n\n` +
          `**${meta.emoji} ${meta.label}** · ${task.workspaceName} · ${task.agent}\n` +
          `\`\`\`\n${logText}\n\`\`\`` +
          (opts.note ? `\n\n${opts.note}` : ''),
      },
      actionRow([
        { text: '返回任务', type: 'primary', act: 'status', taskId: task.id },
        ...(task.status === 'running' || task.status === 'queued'
          ? [{ text: '停止任务', type: 'danger' as const, act: 'stop', taskId: task.id }]
          : [{ text: '重试', act: 'retry', taskId: task.id }]),
      ]),
      ],
    );
  }

  const lines: string[] = [];
  lines.push(`**会话**：${sessionLabel}`);
  lines.push(`**任务概述**：${overview}`);
  lines.push(`**工作区**：${task.workspaceName}（\`${task.workspace}\`）`);
  lines.push(`**Agent**：\`${task.agent}\` · **来源**：${task.source === 'feishu' ? '飞书' : task.source === 'cli' ? '命令行' : 'VS Code'}`);

  if (task.status === 'queued') {
    const ahead = opts.queuedAhead ?? 0;
    lines.push(`**状态**：⏳ 排队中${ahead > 0 ? `（前面还有 ${ahead} 个任务）` : ''}`);
  } else if (task.status === 'running') {
    lines.push(`**状态**：🟡 运行中 · 已运行 ${duration}`);
    lines.push('');
    lines.push(`**当前进度**`);
    const steps = Array.isArray(task.steps) ? task.steps.slice(-6) : [];
    if (steps.length) {
      for (let i = 0; i < steps.length; i += 1) {
        const latest = i === steps.length - 1;
        const line = truncate(sanitizeFeishuMarkdown(steps[i]).replace(/\s+/g, ' ').trim(), 180);
        lines.push(latest ? `🔄 **${line}**` : `· ${line}`);
      }
    } else {
      lines.push(truncate(sanitizeFeishuMarkdown((task.progress || '运行中…').trim()), 800));
    }
  } else if (task.status === 'succeeded') {
    lines.push(`**状态**：✅ 完成 · 耗时 ${duration} · ${formatClock(task.endedAt)}`);
    lines.push('');
    lines.push(`**结果**`);
    const result = redactSecrets(sanitizeFeishuMarkdown((task.result || '(无输出)').trim()));
    const fitted = fitCardText(result, maxResultChars);
    lines.push(fitted.text);
    if (fitted.truncated) {
      lines.push(`\n_卡片篇幅有限；发送 \`/log ${task.id}\` 可查看完整结果与日志。_`);
    }
  } else if (task.status === 'failed') {
    lines.push(`**状态**：❌ 失败 · 耗时 ${duration} · ${formatClock(task.endedAt)}`);
    lines.push('');
    lines.push(`**错误**`);
    lines.push(fitCardText(redactSecrets(sanitizeFeishuMarkdown((task.error || '未知错误').trim())), Math.max(800, maxResultChars)).text);
    if (task.result) {
      lines.push('');
      lines.push(`**部分输出**`);
      lines.push(
        fitCardText(redactSecrets(sanitizeFeishuMarkdown(task.result.trim())), Math.max(400, Math.floor(maxResultChars / 2))).text,
      );
    }
  } else if (task.status === 'stopped') {
    lines.push(`**状态**：⏹ 已停止 · 耗时 ${duration}`);
    if (task.progress) {
      lines.push(`**停止前进度**：${truncate(task.progress, 300)}`);
    }
  }

  const elements: object[] = [{ tag: 'markdown', content: lines.join('\n') }];
  if (task.status === 'running' || task.status === 'queued') {
    elements.push(
      actionRow([
        { text: '停止', type: 'danger', act: 'stop', taskId: task.id },
        { text: '查看日志', act: 'log', taskId: task.id },
      ]),
    );
  } else {
    elements.push(
      actionRow([
        { text: '重试', type: 'primary', act: 'retry', taskId: task.id },
        { text: '查看日志', act: 'log', taskId: task.id },
      ]),
    );
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `任务 #${task.id} · 创建于 ${formatClock(task.createdAt)}${
          task.sessionId
            ? ` · ${task.sessionMode === 'resume' ? '续接' : task.sessionMode === 'new' ? '新建' : ''}会话 ${task.sessionId.slice(0, 8)}…`
            : ''
        }`,
      },
    ],
  });
  return baseCard(
    meta.template,
    `${meta.emoji} ${meta.label} · 任务 #${task.id}${sessionTitleId ? ` · 会话 ${sessionTitleId}` : ''}${shortOverview ? ` · ${shortOverview}` : ''}`,
    elements,
  );
}

export function logCard(task: Task, logText: string, partLabel?: string, note?: string): object {
  return taskCard(task, { logView: true, logText, partLabel, note });
}

export function helpCard(prefix = '/'): object {
  const content = [
    '**直接发任意文字**：派发一个 Agent 任务到当前工作区（默认工作区可在 `/ws` 切换）。',
    '',
    '**命令**',
    `- \`${prefix}help\` 显示本帮助`,
    `- \`${prefix}id\` 查看你的 open_id / chat_id`,
    `- \`${prefix}status\` 查看连接、工作区与任务概况`,
    `- \`${prefix}panel\` 快捷切换面板：点按钮切换 Agent / 工作区 / 新会话 / 接入会话（也可直接发 \`codex\`、\`claude\`、工作区名 来回切）`,
    `- \`${prefix}ws\` 打开快捷切换面板；\`${prefix}ws <序号|名称>\` 切换当前会话的工作区（含虚拟工作区 \`terminal-cli\`：终端/非 VS Code 任务，运行在最近终端目录）`,
    `- \`${prefix}agent\` 打开快捷切换面板；\`${prefix}agent claude|codex|custom\` 切换`,
    `- \`${prefix}session\` 查看当前工作区记住的 Agent 会话；\`${prefix}new\` 清除历史、开启新会话`,
    `- \`${prefix}list\` 最近 10 个任务`,
    `- \`${prefix}log [任务号]\` 查看完整任务日志（长日志分条或文件发送，不截断）`,
    `- \`${prefix}doctor\` 本地自检：连接、工作区、Agent CLI、最近失败`,
    `- \`${prefix}diff [任务号]\` 查看该任务工作区当前的 \`git status --short\` / \`git diff --stat\``,
    `- \`${prefix}new\` 清除当前会话的历史上下文（新开对话）`,
    `- \`${prefix}adopt\` 接入本机已有的 Claude / Codex 会话（如 VS Code 里刚开始的对话）；\`${prefix}adopt <会话ID>\` 直接指定`,
    `- \`${prefix}notify\` 查看/开关：群聊通知**默认开启**，只接收**当前 \`${prefix}ws\` 工作区**的所有 Agent / 任务状态更新（其他工作区先在群里 \`/ws\` 切换）；\`/notify off\` 可关闭本群，\`/notify on\` 恢复`,
    `- \`${prefix}stop [任务号]\` 停止任务（不写任务号则停止全部）`,
    `- \`${prefix}retry <任务号>\` 重新执行任务`,
    '',
    '任务运行中会实时更新卡片；完成后自动推送结果，可直接在卡片上点「停止 / 重试 / 查看日志」。',
    '',
    '❓ **需要你决策时给选择框**：Agent 需要你选方案时会把选项推成可点选择卡片（Claude Code 的 AskUserQuestion 自动经 Hook 转发；其他 Agent 用 `feishu-bridge ask "问题" --option "选项A" --option "选项B"`）。你点一个按钮，结果会直接回到 Agent，卡片原地显示已选择 / 过期状态。',
    '',
    '💬 **Side question**：某个聊天有任务正在运行时，直接再发普通文字不会打断或排队，而是作为 **Side question** 在主任务继续运行的同时只读回答（独立卡片）；要停止/控制主任务仍用 `/stop`、`/log` 等命令。',
    '',
    '💬 **引用任务消息控制 / 续聊**：**引用（回复）本工作区的任务卡片或任务消息**再发文字 → 按该任务的 Agent、会话继续，并把卡片发回它对应的聊天（不用切 Agent / 聊天；同一工作区内跨群、跨 Agent 都可用）。引用后发 `/stop`、`/retry`、`/log`、`/status`、`/new`（或「停止」「重试」「日志」「状态」「新会话」）可直接控制那个任务；引用其他工作区的任务会提示先 `/ws` 切换。引用 **VS Code Claude 完成通知卡** 时，消息会通过 VS Code 集成终端启动 Claude Code（`--resume`）并直接发送；引用 **终端 Claude / Codex 完成通知卡** 时，会直接发进该会话所在的 VS Code 集成终端（找不到则开终端 `claude --resume` / `codex resume` 恢复），执行结果由 Stop Hook 推回（失败自动回退后台任务）。',
    '',
    '🎙️ 也支持发**语音消息**（本地转写成文字）：可直接说「切换到 codex」「切到 sample studio 工作区」「新会话」「接入会话」「停止任务」或直接说任务内容。',
    '',
    '🖥️ **终端任务**：`/ws terminal-cli` 可把任务交给终端 CLI 工作区（跟随最近终端目录）；终端 Claude Code / Codex 完成通知也可以在任意群**引用后发文字**续接原会话。',
  ].join('\n');
  return baseCard('indigo', '🤖 Agent 飞书桥 · 使用帮助', [{ tag: 'markdown', content }]);
}

export function textCard(title: string, markdown: string, template: CardTemplate = 'blue'): object {
  return baseCard(template, redactSecrets(title), [{ tag: 'markdown', content: redactSecrets(markdown) }]);
}

export function unauthorizedCard(openId: string): object {
  return textCard(
    '⛔ 未授权',
    [
      '你还没有被允许通过飞书派发任务。',
      '',
      `你的 open_id：\`${openId || '未知'}\``,
      '',
      '请把上面的 open_id 加入 VS Code 设置 `feishuBridge.allowedOpenIds`（或运行命令「飞书桥: 配置飞书应用」），然后再发一次消息。',
    ].join('\n'),
    'red',
  );
}

export interface StatusCardInfo {
  transportKind: string;
  state: string;
  stateDetail?: string;
  workspaces: WorkspaceInfo[];
  currentWorkspace?: string;
  agent: string;
  running: number;
  queued: number;
  recentTasks: Task[];
  apiPort?: number;
  mock?: boolean;
}

const STATE_LABEL: Record<string, string> = {
  connected: '✅ 已连接',
  connecting: '🔄 连接中',
  error: '❌ 连接异常',
  unconfigured: '⚪ 未配置',
  stopped: '⏹ 已停止',
  mock: '🧪 模拟模式（不连飞书）',
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}

export function statusCard(info: StatusCardInfo): object {
  const wsLines = info.workspaces.length
    ? info.workspaces.map((w) => `- ${w.name}${info.currentWorkspace === w.path ? '（当前）' : ''} · \`${w.path}\``).join('\n')
    : '- （VS Code 未打开文件夹）';
  const recent = info.recentTasks.slice(0, 5);
  const recentLines = recent.length
    ? recent.map((t) => `- #${t.id} ${statusEmoji(t.status)} ${truncate(firstLine(t.prompt, 50), 50)}`).join('\n')
    : '- （暂无）';
  const content = [
    `**连接**：${stateLabel(info.state)}（${info.transportKind}）${info.stateDetail ? ` · ${truncate(info.stateDetail, 200)}` : ''}`,
    `**默认 Agent**：\`${info.agent}\``,
    `**任务**：运行中 ${info.running} · 排队 ${info.queued}`,
    ...(info.apiPort ? [`**CLI API**：\`http://127.0.0.1:${info.apiPort}\``] : []),
    '',
    '**工作区**',
    wsLines,
    '',
    '**最近任务**',
    recentLines,
  ].join('\n');
  return baseCard('blue', '📊 Agent 飞书桥 · 状态', [{ tag: 'markdown', content }]);
}

export function listCard(tasks: Task[]): object {
  if (!tasks.length) {
    return textCard('📋 任务列表', '还没有任务。直接发一段文字给机器人即可派发任务。', 'grey');
  }
  const lines = tasks.map((t) => {
    const meta = statusMeta(t.status);
    const duration = t.startedAt ? formatDuration((t.endedAt ?? Date.now()) - t.startedAt) : '-';
    return `**#${t.id}** ${meta.emoji} ${meta.label} · \`${t.agent}\` · ${t.workspaceName} · ${duration}\n　${truncate(firstLine(t.prompt, 70), 70)}`;
  });
  return baseCard('blue', `📋 最近任务（${tasks.length}）`, [
    { tag: 'markdown', content: lines.join('\n') },
    { tag: 'note', elements: [{ tag: 'plain_text', content: '发送 /log <任务号> 查看日志 · /retry <任务号> 重试 · /stop <任务号> 停止' }] },
  ]);
}

export interface AdoptCandidate {
  sessionId: string;
  title: string;
  sourceLabel: string;
  when: string;
}

export function adoptCard(params: {
  workspaceName: string;
  workspacePath: string;
  agent: string;
  scopeId: string;
  sessions: AdoptCandidate[];
}): object {
  const cliLabel = params.agent === 'codex' ? 'Codex' : 'Claude';
  const elements: object[] = [
    {
      tag: 'markdown',
      content:
        `工作区 **${params.workspaceName}**（\`${params.workspacePath}\`）\n` +
        `当前 Agent：\`${params.agent}\`\n\n` +
        `选一条最近的 ${cliLabel} 会话接入，之后在这里发消息就会续接它的上下文；也可以发送 \`/adopt <序号|会话ID>\`。`,
    },
  ];
  params.sessions.forEach((s, i) => {
    elements.push({
      tag: 'markdown',
      content: `**${i + 1}.** ${truncate(s.title, 90)}\n${s.sourceLabel} · ${s.when} · \`${s.sessionId.slice(0, 8)}…\``,
    });
    elements.push(
      actionRow([
        {
          text: `接入 #${i + 1}`,
          type: 'primary',
          act: 'adopt',
          value: {
            sessionId: s.sessionId,
            workspace: params.workspacePath,
            agent: params.agent,
            scopeId: params.scopeId,
          },
        },
      ]),
    );
  });
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '接入只记住会话 id；原会话继续在 VS Code / 终端可用。发 /new 可断开并新开会话',
      },
    ],
  });
  return baseCard('wathet', `📡 选择要接入的 ${cliLabel} 会话`, elements);
}

export interface PanelCardParams {
  workspaces: Array<{ name: string; path: string; virtual?: boolean; virtualKey?: string }>;
  currentWorkspacePath?: string;
  agents: string[];
  currentAgent: string;
  sessionId?: string;
  scopeId: string;
}

/** One-tap switch panel: buttons for Agent / workspace / session, patched in place. */
export function panelCard(params: PanelCardParams): object {
  const current = params.workspaces.find((w) => w.path === params.currentWorkspacePath);
  const elements: object[] = [
    {
      tag: 'markdown',
      content:
        `**当前工作区**：${current ? `**${current.name}**` : '（未打开）'}\n` +
        `**当前 Agent**：\`${params.currentAgent}\`\n` +
        `**会话**：${params.sessionId ? `\`${params.sessionId.slice(0, 8)}…\`（继续上下文）` : '新会话（下个任务新建）'}\n\n` +
        '点下面的按钮直接切换（卡片原地更新，可来回切）。也可以直接发 `claude` / `codex` / `custom` 或工作区名来切换。',
    },
    { tag: 'markdown', content: '**🤖 切换 Agent**' },
  ];
  elements.push(
    actionRow(
      params.agents.map((agent) => ({
        text: `${agent === params.currentAgent ? '✅ ' : ''}${agent}`,
        type: agent === params.currentAgent ? ('primary' as const) : ('default' as const),
        act: 'panel',
        value: { kind: 'agent', value: agent, scopeId: params.scopeId },
      })),
    ),
  );
  elements.push({ tag: 'markdown', content: '**📁 切换工作区**' });
  const workspaces = params.workspaces;
  if (!workspaces.length) {
    elements.push({ tag: 'markdown', content: '（VS Code 当前没有打开任何项目文件夹）' });
  } else {
    for (let i = 0; i < workspaces.length; i += 3) {
      const chunk = workspaces.slice(i, i + 3);
      elements.push(
        actionRow(
          chunk.map((w) => ({
            text: `${w.path === params.currentWorkspacePath ? '✅ ' : ''}${w.name.slice(0, 20)}`,
            type: w.path === params.currentWorkspacePath ? ('primary' as const) : ('default' as const),
            act: 'panel',
            value: { kind: 'workspace', value: w.virtual ? (w.virtualKey ?? w.path) : w.path, scopeId: params.scopeId },
          })),
        ),
      );
    }
  }
  elements.push({ tag: 'markdown', content: '**🧵 会话**' });
  elements.push(
    actionRow([
      {
        text: '📡 接入会话',
        act: 'panel',
        value: { kind: 'adoptList', scopeId: params.scopeId },
      },
      {
        text: '🆕 新会话',
        act: 'panel',
        value: { kind: 'newSession', scopeId: params.scopeId },
      },
    ]),
  );
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: 'Agent 飞书桥 · 快捷切换面板（发 /panel 随时打开）· 切换只影响当前聊天/话题',
      },
    ],
  });
  return baseCard('blue', '🎛 快捷切换', elements);
}

export function notifyCard(input: {
  title: string;
  body?: string;
  level?: 'info' | 'success' | 'error' | 'warning';
  /** Task overview (user request) shown at the top of the card and in the title. */
  taskSummary?: string;
  /** Agent session id shown before the task overview (title + body). */
  sessionId?: string;
}): object {
  const level = input.level ?? 'info';
  const template: CardTemplate = level === 'success' ? 'green' : level === 'error' ? 'red' : level === 'warning' ? 'orange' : 'blue';
  const emoji = level === 'success' ? '✅' : level === 'error' ? '❌' : level === 'warning' ? '⚠️' : '🔔';
  const rawTitle = redactSecrets(input.title || '来自 VS Code 的通知');
  const summary = redactSecrets(String(input.taskSummary ?? '').trim());
  const sessionId = redactSecrets(String(input.sessionId ?? '').trim());
  const overview = taskOverview(summary || rawTitle, 300);
  const shortOverview = summary ? taskOverview(summary, 36) : '';
  const titleSession =
    sessionId && !rawTitle.includes(sessionId.slice(0, 8)) ? ` · 会话 ${sessionId.slice(0, 8)}` : '';
  const titleSuffix = shortOverview && !rawTitle.includes(shortOverview) ? ` · ${shortOverview}` : '';
  const title = `${emoji} ${rawTitle}${titleSession}${titleSuffix}`;
  const elements: object[] = [];
  const bodyText = input.body ? redactSecrets(sanitizeFeishuMarkdown(input.body)) : '';
  const hasOverviewLine = /\*\*任务概述\*\*/.test(bodyText);
  const hasSessionLine = /\*\*会话\*\*/.test(bodyText);
  const sessionLine = sessionId ? `**会话**：\`${sessionId}\`` : '';
  const content = hasOverviewLine
    ? hasSessionLine || !sessionLine
      ? bodyText
      : bodyText.replace(/\*\*任务概述\*\*/, `${sessionLine}\n\n**任务概述**`)
    : [sessionLine, `**任务概述**：${overview}`, ...(bodyText ? ['', bodyText] : [])].filter(Boolean).join('\n');
  if (content) {
    elements.push({ tag: 'markdown', content });
  }
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: `Agent 飞书桥 · ${formatClock(Date.now())}` }],
  });
  return baseCard(template, title, elements);
}

export interface AskCardData {
  id: string;
  question: string;
  detail?: string;
  options: AskOption[];
  status: AskStatus;
  selected?: AskSelected;
  workspaceName?: string;
  agent?: string;
  sessionId?: string;
  expiresAt?: number;
}

/**
 * Interactive choice card: pushes an agent's decision options to Feishu.
 * Clicking a button sends a `card.action.trigger` with `{ act: 'ask', askId, optionId, index }`;
 * the answered/expired/cancelled states replace the buttons in place.
 */
export function askCard(ask: AskCardData): object {
  const question = redactSecrets(String(ask.question ?? '').trim() || '（未填写问题）');
  const detail = ask.detail ? redactSecrets(sanitizeFeishuMarkdown(String(ask.detail).trim())) : '';
  const short = truncate(question.replace(/\s+/g, ' '), 36);
  const sessionId = redactSecrets(String(ask.sessionId ?? '').trim());
  const sessionTitle = sessionId ? ` · 会话 ${sessionId.slice(0, 8)}` : '';
  const meta: string[] = [];
  if (ask.workspaceName) meta.push(`**工作区**：${redactSecrets(ask.workspaceName)}`);
  if (ask.agent) meta.push(`**Agent**：\`${ask.agent}\``);
  const metaLine = meta.join(' · ');
  const sessionLine = sessionId ? `**会话**：\`${sessionId}\`` : '';
  const optionLabel = (option: AskOption) => redactSecrets(option.label);
  const optionLines = ask.options.map((option, i) => {
    const desc = option.description ? ` — ${redactSecrets(sanitizeFeishuMarkdown(option.description))}` : '';
    return `${i + 1}. **${optionLabel(option)}**${desc}`;
  });

  if (ask.status === 'answered') {
    const selectedLabel = ask.selected?.label ? redactSecrets(ask.selected.label) : '（未知选项）';
    const idx = typeof ask.selected?.index === 'number' ? `（选项 ${ask.selected.index + 1}）` : '';
    const lines = [
      ...(sessionLine ? [sessionLine, ''] : []),
      `**问题**：${question}`,
      ...(detail ? ['', detail] : []),
      '',
      `**已选择**：✅ **${selectedLabel}**${idx}`,
    ];
    if (ask.selected?.operatorOpenId) {
      lines.push(`_由 \`${ask.selected.operatorOpenId}\` 于 ${formatClock(ask.selected.at || Date.now())} 点选_`);
    }
    if (metaLine) lines.push('', metaLine);
    return baseCard('green', `✅ 已选择${sessionTitle}${short ? ` · ${short}` : ''}`, [
      { tag: 'markdown', content: lines.join('\n') },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: `Agent 飞书桥 · 选择结果已返回给发起提问的 Agent · ${formatClock(ask.selected?.at || Date.now())}`,
          },
        ],
      },
    ]);
  }

  if (ask.status === 'expired' || ask.status === 'cancelled') {
    const expired = ask.status === 'expired';
    const lines = [
      ...(sessionLine ? [sessionLine, ''] : []),
      `**问题**：${question}`,
      ...(detail ? ['', detail] : []),
      '',
      expired ? '**状态**：⌛ 等待超时（未选择）' : '**状态**：🚫 已取消（不再需要选择）',
    ];
    if (metaLine) lines.push('', metaLine);
    return baseCard('grey', `${expired ? '⌛ 选择已过期' : '🚫 选择已取消'}${sessionTitle}${short ? ` · ${short}` : ''}`, [
      { tag: 'markdown', content: lines.join('\n') },
      { tag: 'note', elements: [{ tag: 'plain_text', content: 'Agent 飞书桥 · 该选择已失效' }] },
    ]);
  }

  const lines = [
    ...(sessionLine ? [sessionLine, ''] : []),
    `**需要你选择**：${question}`,
    ...(detail ? ['', detail] : []),
  ];
  if (ask.options.some((option) => option.description)) {
    lines.push('', '**选项说明**', ...optionLines);
  }
  if (metaLine) lines.push('', metaLine);
  const elements: object[] = [{ tag: 'markdown', content: lines.join('\n') }];
  for (let i = 0; i < ask.options.length; i += 2) {
    const chunk = ask.options.slice(i, i + 2);
    elements.push(
      actionRow(
        chunk.map((option, offset): ButtonSpec => {
          const index = i + offset;
          return {
            text: `${index + 1}. ${truncate(optionLabel(option), 40)}`,
            type: index === 0 ? 'primary' : 'default',
            act: 'ask',
            value: { askId: ask.id, optionId: option.id, index },
          };
        }),
      ),
    );
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content:
          `Agent 飞书桥 · 点击按钮选择，结果会直接返回给 Agent` +
          `${ask.expiresAt ? ` · 截止 ${formatClock(ask.expiresAt)}` : ''}`,
      },
    ],
  });
  return baseCard('wathet', `❓ 需要你选择${sessionTitle}${short ? ` · ${short}` : ''}`, elements);
}

export function targetLabel(target: SendTarget): string {
  return `${target.receiveIdType}:${target.receiveId}`;
}
