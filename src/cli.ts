import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isCommitConfirmationAsk } from './core/askPolicy.ts';

interface Runtime {
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: number;
}

let homeDir = process.env.FEISHU_BRIDGE_HOME || path.join(os.homedir(), '.feishu-vscode-bridge');
let runtimeFile = path.join(homeDir, 'runtime.json');

function resolveHome(profile: string): string {
  if (process.env.FEISHU_BRIDGE_HOME) return process.env.FEISHU_BRIDGE_HOME;
  const safe = profile
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return safe
    ? path.join(os.homedir(), `.feishu-vscode-bridge-${safe}`)
    : path.join(os.homedir(), '.feishu-vscode-bridge');
}

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

/** Session id of the agent that invoked this CLI (when not passed via --session-id). */
function envSessionId(): string | undefined {
  for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) {
    const value = String(process.env[key] ?? '').trim();
    if (value) return value;
  }
  return undefined;
}

function runtimeVersionAtLeast(actual: string | undefined, minimum: string): boolean {
  const parse = (value: string) => String(value || '').split('.').map((part) => Number(part) || 0);
  const a = parse(actual || '');
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return true;
}

function readRuntime(): Runtime {
  if (!fs.existsSync(runtimeFile)) {
    fail(
      '未找到运行中的 Agent 飞书桥。\n' +
        '请先在 VS Code 中打开并启用「Agent 飞书桥」扩展（启动 VS Code 后会自动运行），然后再试。',
      2,
    );
  }
  try {
    const data = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as Runtime;
    if (!data?.port || !data?.token) throw new Error('runtime.json 内容不完整');
    return data;
  } catch (error) {
    fail(`读取 ${runtimeFile} 失败：${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

async function api(method: string, pathname: string, body?: unknown, raw = false, timeoutMs = 120_000): Promise<any> {
  const runtime = readRuntime();
  const url = `http://127.0.0.1:${runtime.port}${pathname}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (error) {
    fail(
      `无法连接 VS Code 里的 Agent 飞书桥（127.0.0.1:${runtime.port}）：${error instanceof Error ? error.message : String(error)}\n` +
        '请确认 VS Code 窗口还开着、扩展已启用。',
      2,
    );
  }
  const text = await response.text();
  if (raw) {
    if (!response.ok) fail(parseError(text) || `请求失败（HTTP ${response.status}）`);
    return text;
  }
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* ignore */
  }
  if (!response.ok) {
    fail(parseError(text) || `请求失败（HTTP ${response.status}）`);
  }
  return json;
}

function parseError(text: string): string | null {
  try {
    const j = JSON.parse(text);
    return j?.error ? String(j.error) : null;
  } catch {
    return text || null;
  }
}

function parseAskOption(raw: string): { label: string; description?: string } {
  const text = String(raw ?? '').trim();
  const sep = text.indexOf('|');
  if (sep < 0) return { label: text };
  const label = text.slice(0, sep).trim();
  const description = text.slice(sep + 1).trim();
  return description ? { label, description } : { label };
}

function fmtDuration(ms?: number): string {
  if (!ms || ms < 0) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return `${m}m${r ? ` ${r}s` : ''}`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

const STATUS_ICON: Record<string, string> = {
  queued: '⏳',
  running: '🟡',
  succeeded: '✅',
  failed: '❌',
  stopped: '⏹',
  timeout: '⌛',
};

function oneLine(text: unknown, max = 70): string {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function taskLine(t: any): string {
  const icon = STATUS_ICON[t.status] ?? '•';
  const dur = t.durationMs ? ` · ${fmtDuration(t.durationMs)}` : '';
  return `  #${t.id} ${icon} ${t.status} · ${t.agent} · ${t.workspaceName}${dur} · ${oneLine(t.prompt)} · ${t.source}`;
}

function printTaskLine(t: any): void {
  process.stdout.write(`${taskLine(t)}\n`);
}

function printHelp(): void {
  process.stdout.write(
    [
      'feishu-bridge — 从命令行与 VS Code 里的「Agent 飞书桥」通信',
      '',
      '用法:',
      '  feishu-bridge status                          查看连接、工作区与任务概况',
      '  feishu-bridge task <任务内容> [--workspace 名称] [--agent claude|codex|antigravity|custom]',
      '                                                在 VS Code 工作区派发一个 Agent 任务，完成后推送飞书',
      '  feishu-bridge notify <标题> [正文] [--level info|success|error|warning] [--workspace 名称|路径]',
      '                                                向飞书推送一条状态提醒卡片',
      '        [--session-id ID] [--agent claude|codex|antigravity|custom] [--source terminal|vscode|cli]',
      '        [--task-summary 任务概述] [--turn-key 轮次键]',
      '                                                附带会话上下文与任务概述（卡片顶部和标题显示）。',
      '                                                同一 --turn-key 的多次通知会原地更新同一张卡片，不会重复发消息。',
      '                                                会话上下文：以后引用这张卡片发文字即可续接该会话',
      '  feishu-bridge send <标题> [正文]              同 notify',
      '  feishu-bridge ask <问题> --option "选项1" --option "选项2" [--option "选项3|说明"]',
      '                                                给飞书推送可点选择卡片并等待用户点选，返回所选选项',
      '        [--detail 补充说明] [--timeout 540|0] [--workspace 名称|路径] [--target oc_xxx|ou_xxx]',
      '                                                --timeout 0 表示不过期；提交确认类问题默认不过期',
      '        [--agent claude|codex|antigravity|custom] [--session-id ID] [--source terminal|vscode|cli] [--no-wait]',
      '        [--after-result]                         任务内使用：先输出最终结果，任务结果发到飞书后再推送此选择卡片；',
      '                                                用户点选后自动续接当前会话继续处理（不阻塞当前回合）',
      '                                                供 Agent 需要用户做决策时使用（点击结果回到调用命令）',
      '  feishu-bridge ask-status <选择ID>             查看一条选择卡片的状态与结果',
      '  feishu-bridge list                            列出最近任务',
      '  feishu-bridge log <任务号>                    查看完整任务日志（不截断）',
      '  feishu-bridge doctor                          本地自检：连接、工作区、Agent CLI、最近失败等',
      '  feishu-bridge stop <任务号> | --all           停止任务',
      '  feishu-bridge retry <任务号>                  重试任务',
      '  feishu-bridge simulate <消息内容>             仅 mock 模式：模拟收到一条飞书消息',
      '  feishu-bridge setup [--name 机器人名] [--lark] 扫码创建飞书应用并写入当前 profile 的凭证',
      '  feishu-bridge --help                          显示本帮助',
      '',
      '通用选项:',
      '  --profile <名称>   选择 VS Code 窗口的 profile（多窗口各自一个机器人时用），也可用环境变量 FEISHU_BRIDGE_PROFILE',
      '  --json            输出原始 JSON',
    ].join('\n') + '\n',
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const optionArgs: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--option') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        optionArgs.push(next);
        i += 1;
      } else {
        optionArgs.push('');
      }
    } else if (arg.startsWith('--option=')) {
      optionArgs.push(arg.slice('--option='.length));
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  const command = positional[0] ?? '';
  const wantJson = flags.json === true;
  const profile =
    typeof flags.profile === 'string' ? flags.profile : String(process.env.FEISHU_BRIDGE_PROFILE ?? '');
  homeDir = resolveHome(profile);
  runtimeFile = path.join(homeDir, 'runtime.json');

  if (!command || command === 'help' || command === '--help' || command === '-h' || flags.help) {
    printHelp();
    return;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write('feishu-bridge 0.26.7\n');
    return;
  }

  switch (command) {
    case 'setup': {
      const { setupAppViaQr } = await import('./core/qrSetup.ts');
      const name = typeof flags.name === 'string' ? flags.name : undefined;
      const brand = flags.lark === true ? 'lark' : 'feishu';
      process.stdout.write(`将创建飞书应用，配置目录：${homeDir}\n`);
      const r = await setupAppViaQr({
        homeDir,
        appName: name,
        brand,
        onQRCodeReady: (info) => {
          process.stdout.write(
            `\n请打开以下链接（或在飞书里扫码/确认）创建应用（${Math.max(1, Math.round(info.expireIn / 60))} 分钟内有效）：\n  ${info.url}\n\n等待确认...\n`,
          );
        },
        onStatusChange: (info) => {
          if (info.status === 'domain_switched') process.stdout.write('识别到国际版租户，切换域名继续…\n');
        },
      });
      if (!r.ok) fail(`创建应用失败：${r.error ?? '未知错误'}`);
      if (wantJson) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, appId: r.appId, botName: r.botName, allowedOpenIds: r.allowedOpenIds, warnings: r.warnings, home: homeDir }, null, 2)}\n`,
        );
        return;
      }
      process.stdout.write(
        `✅ 应用已创建：${r.appId}${r.botName ? `（${r.botName}）` : ''}\n` +
          `凭证已写入 ${path.join(homeDir, 'credentials.json')}` +
          `${r.allowedOpenIds?.length ? `，白名单 ${r.allowedOpenIds.join(', ')}` : ''}\n`,
      );
      if (r.warnings?.length) process.stdout.write(`注意：${r.warnings.join('；')}\n`);
      process.stdout.write('VS Code 窗口已加载扩展时会自动热加载凭证并连接。\n');
      return;
    }
    case 'status': {
      const s = await api('GET', '/status');
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(s, null, 2)}\n`);
        return;
      }
      const conn = s.connection ?? {};
      const labels: Record<string, string> = {
        connected: '✅ 已连接',
        connecting: '🔄 连接中',
        error: '❌ 连接异常',
        unconfigured: '⚪ 未配置',
        stopped: '⏹ 已停止',
        mock: '🧪 模拟模式',
      };
      const lines: string[] = [];
      lines.push(`连接: ${labels[conn.state] ?? conn.state} (${conn.transport})${conn.error ? ` · ${conn.error}` : conn.detail ? ` · ${conn.detail}` : ''}`);
      lines.push(`默认 Agent: ${s.agent}`);
      lines.push(`数据目录: ${s.home ?? homeDir}`);
      lines.push(`CLI API: http://127.0.0.1:${s.apiPort ?? '?'}`);
      lines.push(`工作区 (${s.workspaces?.length ?? 0}):`);
      for (const w of s.workspaces ?? []) lines.push(`  - ${w.name}  ${w.path}`);
      if (!(s.workspaces?.length)) lines.push('  (无)');
      lines.push(`任务: 运行中 ${s.counts?.running ?? 0} · 排队 ${s.counts?.queued ?? 0}`);
      if (s.tasks?.length) {
        lines.push('最近任务:');
        for (const t of s.tasks) lines.push(taskLine(t));
      } else {
        lines.push('最近任务: (暂无)');
      }
      process.stdout.write(`${lines.join('\n')}\n`);
      return;
    }
    case 'task': {
      const prompt = positional.slice(1).join(' ').trim();
      if (!prompt) fail('用法: feishu-bridge task <任务内容> [--workspace 名称] [--agent claude|codex|antigravity|custom]');
      const body: Record<string, unknown> = { prompt, source: 'cli' };
      if (typeof flags.workspace === 'string') body.workspace = flags.workspace;
      if (typeof flags.agent === 'string') body.agent = flags.agent;
      const r = await api('POST', '/tasks', body);
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      const t = r.task;
      process.stdout.write(`已提交任务 #${t.id}（${t.status === 'running' ? '运行中' : '排队中'}）· 工作区 ${t.workspaceName} · Agent ${t.agent}\n`);
      process.stdout.write('任务状态会推送到飞书；用 feishu-bridge log ' + t.id + ' 查看实时输出。\n');
      return;
    }
    case 'notify':
    case 'send': {
      const title = positional[1]?.trim() || (command === 'send' ? '来自命令行的消息' : '来自命令行的通知');
      const body = positional.slice(2).join(' ').trim();
      const level = typeof flags.level === 'string' ? flags.level : 'info';
      const workspace = typeof flags.workspace === 'string' && flags.workspace ? flags.workspace : process.cwd();
      const sessionId =
        typeof flags['session-id'] === 'string' && flags['session-id'] ? flags['session-id'] : envSessionId();
      const agent = typeof flags.agent === 'string' && flags.agent ? flags.agent : undefined;
      const source = typeof flags.source === 'string' && flags.source ? flags.source : undefined;
      const taskSummary =
        typeof flags['task-summary'] === 'string'
          ? flags['task-summary']
          : typeof flags.summary === 'string'
            ? flags.summary
            : undefined;
      const turnKey = typeof flags['turn-key'] === 'string' && flags['turn-key'] ? flags['turn-key'] : undefined;
      const r = await api('POST', '/notify', { title, body, level, workspace, sessionId, agent, source, taskSummary, turnKey });
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      if (r.skipped) {
        process.stdout.write('已跳过：该工作区没有对应的通知群（群绑定的工作区不同）\n');
        return;
      }
      process.stdout.write(`已发送到飞书${r.messageId ? `（message_id: ${r.messageId}）` : ''}\n`);
      return;
    }
    case 'ask': {
      const question = positional.slice(1).join(' ').trim();
      if (!question) fail('用法: feishu-bridge ask <问题> --option "选项1" --option "选项2" [...]');
      const options = optionArgs.map(parseAskOption).filter((o) => o.label);
      if (!options.length) fail('至少需要一个 --option 选项（可用 "标签|说明" 附带说明）');
      const commitConfirm = isCommitConfirmationAsk(
        question,
        options.map((o) => o.label),
      );
      let timeoutSeconds = 540;
      if (flags.timeout !== undefined) {
        const parsed = Number(flags.timeout);
        if (Number.isFinite(parsed)) timeoutSeconds = Math.min(1800, Math.max(0, Math.round(parsed)));
      }
      // Commit confirmation cards never expire; --timeout 0 also means no expiry for any ask.
      if (commitConfirm) timeoutSeconds = 0;
      const taskIdEnv = Number(process.env.FEISHU_BRIDGE_TASK_ID);
      const inTask = Number.isInteger(taskIdEnv) && taskIdEnv > 0;
      // `--after-result` defers the card until the task result is sent. Commit confirmation
      // questions are auto-detected too so older instructions/prompts still get result-first order.
      const runtimeVersion = readRuntime().version;
      const supportsDeferredAsk = runtimeVersionAtLeast(runtimeVersion, '0.26.6');
      const autoCommitAfterResult =
        !flags['after-result'] && !wantJson && inTask && supportsDeferredAsk && commitConfirm;
      let afterResult = flags['after-result'] === true || autoCommitAfterResult;
      if (flags['after-result'] === true && !inTask) {
        fail('--after-result 只能在飞书桥任务内使用（缺少 FEISHU_BRIDGE_TASK_ID）。', 1);
      }
      if (afterResult && !supportsDeferredAsk) {
        process.stderr.write(
          `当前飞书桥执行核心 v${runtimeVersion || '?'} 不支持延后选择卡片（需要 v0.26.6+），` +
            '回退为普通阻塞 ask（等待点选）。\n',
        );
        afterResult = false;
      }
      const wait = flags['no-wait'] !== true && !afterResult;
      const workspace =
        typeof flags.workspace === 'string' && flags.workspace
          ? flags.workspace
          : process.env.FEISHU_BRIDGE_WORKSPACE || process.cwd();
      const body: Record<string, unknown> = {
        question,
        options,
        workspace,
        wait,
        timeoutSeconds,
        ...(afterResult ? { deferUntilResult: true } : {}),
      };
      if (typeof flags.detail === 'string' && flags.detail) body.detail = flags.detail;
      else if (typeof flags.body === 'string' && flags.body) body.detail = flags.body;
      if (typeof flags.agent === 'string' && flags.agent) body.agent = flags.agent;
      if (typeof flags['session-id'] === 'string' && flags['session-id']) body.sessionId = flags['session-id'];
      else if (envSessionId()) body.sessionId = envSessionId();
      if (typeof flags.source === 'string' && flags.source) body.source = flags.source;
      if (typeof flags['task-summary'] === 'string' && flags['task-summary']) body.taskSummary = flags['task-summary'];
      if (typeof flags.target === 'string' && flags.target) body.target = flags.target;
      if (inTask) body.taskId = taskIdEnv;
      const requestTimeoutMs = wait ? (timeoutSeconds > 0 ? timeoutSeconds * 1000 + 20_000 : 0) : 20_000;
      const r = await api('POST', '/ask', body, false, requestTimeoutMs);
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      if (r.status === 'deferred') {
        process.stdout.write(
          `已登记选择卡片 ${r.ask?.id ?? ''}，将在本条任务结果发送后推送到飞书；` +
            '用户点选后会自动续接当前会话继续处理。请直接输出最终结果，无需等待，也不要重复发起同一选择卡片。\n',
        );
        return;
      }
      if (!wait) {
        process.stdout.write(`已推送选择卡片 ${r.ask?.id ?? ''}（等待用户选择）\n`);
        return;
      }
      if (r.status === 'answered' && r.ask?.selected) {
        process.stdout.write(`用户已在飞书选择：${r.ask.selected.label}\n`);
        return;
      }
      if (r.status === 'timeout') {
        fail(`等待飞书选择超时（${timeoutSeconds} 秒），用户未选择（选择ID: ${r.ask?.id ?? '?'}）。`, 3);
      }
      if (r.status === 'cancelled') {
        fail(`选择已取消（选择ID: ${r.ask?.id ?? '?'}）。`, 4);
      }
      fail(`未获得选择结果（状态：${r.status ?? '未知'}）`, 1);
      return;
    }
    case 'ask-status': {
      const id = String(positional[1] ?? '').trim();
      if (!id) fail('用法: feishu-bridge ask-status <选择ID>');
      const r = await api('GET', `/ask/${encodeURIComponent(id)}`);
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      const ask = r.ask ?? {};
      const statusLabel: Record<string, string> = {
        pending: '⏳ 等待选择',
        answered: '✅ 已选择',
        expired: '⌛ 已过期',
        cancelled: '🚫 已取消',
      };
      const lines = [`${statusLabel[ask.status] ?? ask.status} · ${ask.id ?? id}`, `问题：${ask.question ?? ''}`];
      if (ask.selected?.label) lines.push(`选择：${ask.selected.label}`);
      if (ask.messageIds?.length) lines.push(`卡片：${ask.messageIds.join(', ')}`);
      process.stdout.write(`${lines.join('\n')}\n`);
      return;
    }
    case 'doctor': {
      const r = await api('GET', '/doctor');
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${String(r.text ?? '')}\n`);
      return;
    }
    case 'list': {
      const r = await api('GET', '/tasks');
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      const limit = typeof flags.limit === 'string' ? Math.max(1, Number(flags.limit) || 20) : 20;
      const tasks = (r.tasks ?? []).slice(0, limit);
      if (!tasks.length) {
        process.stdout.write('还没有任务。\n');
        return;
      }
      for (const t of tasks) printTaskLine(t);
      return;
    }
    case 'log': {
      const id = String(positional[1] ?? '').replace(/^#/, '');
      if (!/^\d+$/.test(id)) fail('用法: feishu-bridge log <任务号>');
      const text = await api('GET', `/tasks/${id}/log`, undefined, true);
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      return;
    }
    case 'stop': {
      if (flags.all === true) {
        const r = await api('GET', '/tasks');
        const active = (r.tasks ?? []).filter((t: any) => t.status === 'running' || t.status === 'queued');
        if (!active.length) {
          process.stdout.write('当前没有运行中或排队中的任务。\n');
          return;
        }
        for (const t of active) {
          const res = await api('POST', `/tasks/${t.id}/stop`, {});
          process.stdout.write(`${res.message}\n`);
        }
        return;
      }
      const id = String(positional[1] ?? '').replace(/^#/, '');
      if (!/^\d+$/.test(id)) fail('用法: feishu-bridge stop <任务号> | --all');
      const r = await api('POST', `/tasks/${id}/stop`, {});
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${r.message}\n`);
      return;
    }
    case 'retry': {
      const id = String(positional[1] ?? '').replace(/^#/, '');
      if (!/^\d+$/.test(id)) fail('用法: feishu-bridge retry <任务号>');
      const r = await api('POST', `/tasks/${id}/retry`, {});
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      process.stdout.write(`已重新提交为任务 #${r.task.id}（${r.task.status === 'running' ? '运行中' : '排队中'}）\n`);
      return;
    }
    case 'simulate': {
      const text = positional.slice(1).join(' ').trim();
      if (!text) fail('用法: feishu-bridge simulate <消息内容>');
      const r = await api('POST', '/mock/incoming', { text });
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return;
      }
      process.stdout.write('已模拟收到飞书消息。\n');
      return;
    }
    default:
      fail(`未知命令：${command}\n运行 feishu-bridge --help 查看用法。`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
