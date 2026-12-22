import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseClaudeLine, parseCodexLine } from '../src/core/agentParsers.ts';
import { sanitizeFeishuMarkdown } from '../src/core/cards.ts';
import { Bridge } from '../src/core/bridge.ts';
import { MockTransport } from '../src/core/mockTransport.ts';
import {
  claudeProjectDir,
  findClaudeSession,
  findCodexSession,
  listClaudeSessions,
  listCodexSessions,
  sourceLabel,
} from '../src/core/localSessions.ts';
import { listWindows } from '../src/core/registry.ts';
import { execOnWindow } from '../src/core/remoteExec.ts';
import { TaskManager } from '../src/core/taskManager.ts';
import { DEFAULT_SETTINGS, type BridgeSettings, type Task } from '../src/core/types.ts';
import { normalizeVoiceCommand, resolveVoiceRuntime } from '../src/core/voice.ts';
import { WindowAgent } from '../src/core/windowAgent.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgent = path.join(here, 'fake-agent.mjs');
const cliPath = path.join(here, '..', 'dist', 'cli.js');

const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSettings(overrides: Partial<BridgeSettings> = {}): BridgeSettings {
  return {
    ...DEFAULT_SETTINGS,
    transport: 'mock',
    allowedOpenIds: ['ou_owner'],
    customCommand: process.execPath,
    customArgs: [fakeAgent, '{prompt}'],
    progressIntervalSeconds: 1,
    maxResultChars: 2000,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function cardText(card: any): string {
  try {
    return appendElements(card);
  } catch {
    return JSON.stringify(card);
  }
}

function appendElements(card: any): string {
  const parts: string[] = [];
  const header = card?.header?.title?.content;
  if (header) parts.push(String(header));
  for (const el of card?.elements ?? []) {
    if (el.tag === 'markdown') parts.push(String(el.content ?? ''));
    else if (el.tag === 'note') parts.push(...(el.elements ?? []).map((e: any) => String(e.content ?? '')));
    else if (el.tag === 'action') parts.push(...(el.actions ?? []).map((a: any) => String(a.text?.content ?? '')));
  }
  return parts.join('\n');
}

function collectCards(records: any[]): any[] {
  return records.map((r) => r.card);
}

// ---------------------------------------------------------------------------
// Agent output parsers

test('parser: claude stream-json events', () => {
  assert.deepEqual(parseClaudeLine(JSON.stringify({ type: 'system', subtype: 'init', model: 'm1' })), {
    kind: 'progress',
    text: '会话已启动（m1）',
  });
  const assistant = parseClaudeLine(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'text', text: '在想了' },
          { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    }),
  );
  assert.equal(assistant.kind, 'progress');
  assert.match(assistant.text ?? '', /在想了/);
  assert.match(assistant.text ?? '', /Bash：npm test/);

  const result = parseClaudeLine(JSON.stringify({ type: 'result', result: '完成了', is_error: false }));
  assert.deepEqual(result, { kind: 'result', text: '完成了', isError: false });

  const error = parseClaudeLine(JSON.stringify({ type: 'result', result: '失败了', is_error: true }));
  assert.deepEqual(error, { kind: 'result', text: '失败了', isError: true });

  assert.equal(parseClaudeLine('plain text').kind, 'text');
  assert.equal(parseClaudeLine(JSON.stringify({ type: 'user', message: {} })).kind, 'log');
});

test('parser: codex exec --json events', () => {
  assert.equal(parseCodexLine(JSON.stringify({ type: 'thread.started', thread_id: 't' })).kind, 'progress');
  const started = parseCodexLine(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls -la' } }));
  assert.equal(started.kind, 'progress');
  assert.match(started.text ?? '', /ls -la/);
  const done = parseCodexLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '都做完了' } }));
  assert.equal(done.kind, 'progress');
  assert.equal(done.finalText, '都做完了');
  const failed = parseCodexLine(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limited' } }));
  assert.deepEqual(failed, { kind: 'error', text: 'rate limited' });
  assert.equal(parseCodexLine('{}').kind, 'log');
});

// ---------------------------------------------------------------------------
// TaskManager

function createManager(dir: string, overrides: Partial<BridgeSettings> = {}) {
  let settings = makeSettings(overrides);
  const workspaces = [{ name: 'demo', path: dir }];
  const events: Array<{ kind: string; task: Task }> = [];
  const manager = new TaskManager({
    dataDir: path.join(dir, 'data'),
    getSettings: () => settings,
    getWorkspaces: () => workspaces,
    log: () => undefined,
  });
  manager.on('task', (task: Task, kind: string) => events.push({ kind, task }));
  cleanups.push(() => manager.dispose());
  return { manager, events, setSettings: (s: Partial<BridgeSettings>) => (settings = { ...settings, ...s }) };
}

test('task manager: successful run emits lifecycle events and captures result', async () => {
  const dir = tempDir('fb-tm-ok-');
  const { manager, events } = createManager(dir, { agent: 'custom' });
  const task = manager.enqueue({ prompt: 'hello world', source: 'cli' });
  assert.ok(['queued', 'running'].includes(task.status));
  await waitFor(() => events.some((e) => e.kind === 'finished'), 8000, 'finished');
  const done = manager.getTask(task.id)!;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result, '结果：hello world 完成');
  assert.equal(done.exitCode, 0);
  assert.ok(done.startedAt && done.endedAt);
  assert.ok(events.some((e) => e.kind === 'created'));
  assert.ok(events.some((e) => e.kind === 'started'));
  assert.ok(events.some((e) => e.kind === 'progress'));
  const log = manager.getLog(done, 5000);
  assert.match(log, /正在处理任务/);
  assert.match(log, /非 JSON 输出行：hello world/);
  await manager.dispose();
});

test('task manager: agent error result and non-zero exit are failures', async () => {
  const dir = tempDir('fb-tm-fail-');
  const { manager, events } = createManager(dir, { agent: 'custom' });
  const t1 = manager.enqueue({ prompt: 'please FAIL', source: 'cli' });
  await waitFor(() => events.filter((e) => e.kind === 'finished').length >= 1, 8000, 'fail task');
  const d1 = manager.getTask(t1.id)!;
  assert.equal(d1.status, 'failed');
  assert.match(d1.error ?? '', /权限不足/);

  const t2 = manager.enqueue({ prompt: 'please ERROR', source: 'cli' });
  await waitFor(() => events.filter((e) => e.kind === 'finished').length >= 2, 8000, 'error task');
  const d2 = manager.getTask(t2.id)!;
  assert.equal(d2.status, 'failed');
  assert.equal(d2.exitCode, 3);
  assert.match(d2.error ?? '', /boom: something went wrong/);
  await manager.dispose();
});

test('task manager: stop running task and cancel queued task', async () => {
  const dir = tempDir('fb-tm-stop-');
  const { manager, events } = createManager(dir, { agent: 'custom', maxConcurrentTasks: 1 });
  const long = manager.enqueue({ prompt: 'LONG run', source: 'cli' });
  const queued = manager.enqueue({ prompt: 'hello queued', source: 'cli' });
  await waitFor(() => manager.getTask(long.id)?.status === 'running', 5000, 'long running');
  assert.equal(manager.getTask(queued.id)?.status, 'queued');
  const rQueued = manager.stop(queued.id);
  assert.equal(rQueued.ok, true);
  assert.equal(manager.getTask(queued.id)?.status, 'stopped');

  const r = manager.stop(long.id);
  assert.equal(r.ok, true);
  await waitFor(() => manager.getTask(long.id)?.status === 'stopped', 8000, 'long stopped');
  await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === long.id), 2000, 'finished event');
  // After the stopped task finishes, nothing else should start (the queued one was cancelled).
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(manager.getTask(queued.id)?.status, 'stopped');
  await manager.dispose();
});

test('task manager: timeout kills the agent', async () => {
  const dir = tempDir('fb-tm-timeout-');
  const { manager, events } = createManager(dir, { agent: 'custom', taskTimeoutMinutes: 0.01 });
  const t = manager.enqueue({ prompt: 'HANG forever', source: 'cli' });
  await waitFor(() => events.some((e) => e.kind === 'finished'), 8000, 'timeout finish');
  const done = manager.getTask(t.id)!;
  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /超时/);
  await manager.dispose();
});

test('task manager: queue is sequential with maxConcurrentTasks=1 and persists tasks', async () => {
  const dir = tempDir('fb-tm-queue-');
  const { manager, events } = createManager(dir, { agent: 'custom', maxConcurrentTasks: 1 });
  const a = manager.enqueue({ prompt: 'first OK', source: 'cli' });
  const b = manager.enqueue({ prompt: 'second OK', source: 'cli' });
  await waitFor(() => events.filter((e) => e.kind === 'finished').length >= 2, 10000, 'both finished');
  const aDone = manager.getTask(a.id)!;
  const bDone = manager.getTask(b.id)!;
  assert.equal(aDone.status, 'succeeded');
  assert.equal(bDone.status, 'succeeded');
  assert.ok((bDone.startedAt ?? 0) >= (aDone.endedAt ?? 0), 'second starts after first ends');

  // Reload from disk: history is preserved (minus the in-flight status).
  const manager2 = new TaskManager({
    dataDir: path.join(dir, 'data'),
    getSettings: () => makeSettings({ agent: 'custom' }),
    getWorkspaces: () => [{ name: 'demo', path: dir }],
    log: () => undefined,
  });
  assert.equal(manager2.tasks.length, 2);
  assert.equal(manager2.nextId, b.id + 1);
  const c = manager2.enqueue({ prompt: 'third OK', source: 'cli' });
  assert.equal(c.id, b.id + 1);
  await manager.dispose();
  await waitFor(() => manager2.getTask(c.id)?.status === 'succeeded', 8000, 'third succeeded');
  await manager2.dispose();
});

test('task manager: interrupted running task is marked failed on reload', async () => {
  const dir = tempDir('fb-tm-reload-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(dataDir, 'logs', 'task-5.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'old log\n');
  fs.writeFileSync(
    path.join(dataDir, 'tasks.json'),
    JSON.stringify({
      nextId: 6,
      tasks: [
        {
          id: 5,
          prompt: 'was running',
          workspace: dir,
          workspaceName: 'demo',
          agent: 'claude',
          status: 'running',
          createdAt: 1,
          startedAt: 2,
          logFile,
          source: 'feishu',
        },
      ],
    }),
  );
  const manager = new TaskManager({
    dataDir,
    getSettings: () => makeSettings(),
    getWorkspaces: () => [{ name: 'demo', path: dir }],
    log: () => undefined,
  });
  const t = manager.getTask(5)!;
  assert.equal(t.status, 'failed');
  assert.equal(t.interrupted, true);
  assert.match(t.error ?? '', /中断/);
  await manager.dispose();
});

// ---------------------------------------------------------------------------
// Bridge + MockTransport end-to-end

async function startBridge(
  overrides: Partial<BridgeSettings> = {},
  extra: {
    transcribeAudio?: (audio: Buffer) => Promise<string>;
    extraWorkspaces?: Array<{ name: string; path: string }>;
  } = {},
) {
  const home = tempDir('fb-home-');
  const ws = tempDir('fb-ws-');
  fs.writeFileSync(path.join(ws, 'README.md'), '# demo\n');
  const port = 21000 + Math.floor(Math.random() * 20000);
  const settings = makeSettings({ apiPort: port, agent: 'custom', maxConcurrentTasks: 1, ...overrides });
  const workspaces = [{ name: 'demo', path: ws }, ...(extra.extraWorkspaces ?? [])];
  const bridge = new Bridge({
    homeDir: home,
    getSettings: () => settings,
    getWorkspaces: () => workspaces,
    log: () => undefined,
    transcribeAudio: extra.transcribeAudio,
  });
  cleanups.push(() => bridge.dispose());
  await bridge.start();
  const mock = bridge.transport as MockTransport;
  assert.ok(mock instanceof MockTransport);
  return { bridge, mock, home, ws, settings };
}

let msgSeq = 0;
function incoming(
  text: string,
  extra: Partial<{ senderOpenId: string; chatId: string; chatType: string; mentionedBot: boolean; threadId: string }> = {},
) {
  msgSeq += 1;
  return {
    messageId: `m-${msgSeq}`,
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderOpenId: 'ou_owner',
    text,
    mentionedBot: true,
    ...extra,
  };
}

test('bridge: unauthorized sender gets open_id reply and cannot dispatch', async () => {
  const { bridge, mock } = await startBridge();
  await mock.injectMessage(incoming('hello', { senderOpenId: 'ou_stranger' }));
  const rec = mock.lastRecord();
  assert.ok(rec);
  assert.equal(rec!.kind, 'reply');
  const text = cardText(rec!.card);
  assert.match(text, /未授权/);
  assert.match(text, /ou_stranger/);
  assert.equal(bridge.tasks.tasks.length, 0);
  await bridge.dispose();
});

test('bridge: help, id, ws, status, list and unknown commands reply with cards', async () => {
  const { bridge, mock, ws } = await startBridge();
  await mock.injectMessage(incoming('/help'));
  assert.match(cardText(mock.lastRecord()!.card), /使用帮助/);
  await mock.injectMessage(incoming('/id'));
  const idText = cardText(mock.lastRecord()!.card);
  assert.match(idText, /ou_owner/);
  assert.match(idText, /oc_chat/);
  await mock.injectMessage(incoming('/status'));
  assert.match(cardText(mock.lastRecord()!.card), /已连接|模拟模式/);
  await mock.injectMessage(incoming('/ws'));
  assert.match(cardText(mock.lastRecord()!.card), /demo/);
  await mock.injectMessage(incoming('/ws 1'));
  assert.match(cardText(mock.lastRecord()!.card), /已切换工作区/);
  await mock.injectMessage(incoming('/list'));
  assert.match(cardText(mock.lastRecord()!.card), /还没有任务/);
  await mock.injectMessage(incoming('/nonsense'));
  assert.match(cardText(mock.lastRecord()!.card), /未知命令/);
  await mock.injectMessage(incoming('/agent codex'));
  assert.match(cardText(mock.lastRecord()!.card), /codex/);
  assert.ok(ws);
  await bridge.dispose();
});

test('bridge: task from Feishu runs, patches card with progress and final result', async () => {
  const { bridge, mock } = await startBridge();
  await mock.injectMessage(incoming('hello bridge'));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.status === 'succeeded'), 10000, 'task succeeds');
  const task = bridge.tasks.tasks[0];
  assert.ok(task.cardMessageId, 'card message id recorded');
  const cards = collectCards(mock.records.filter((r) => r.messageId === task.cardMessageId));
  assert.ok(cards.length >= 2, `expected initial + patched cards, got ${cards.length}`);
  assert.match(cardText(cards[0]), /排队中|运行中/);
  const finalText = cardText(cards[cards.length - 1]);
  assert.match(finalText, /任务完成/);
  assert.match(finalText, /结果：hello bridge 完成/);
  assert.match(finalText, /重试/);
  assert.match(finalText, /查看日志/);
  // summary in card is truncated to maxResultChars but task keeps full result
  assert.equal(task.result, '结果：hello bridge 完成');
  await bridge.dispose();
});

test('bridge: card actions stop / retry / log / status and reject strangers', async () => {
  const { bridge, mock } = await startBridge();
  // Long task: stop via card action.
  await mock.injectMessage(incoming('LONG task'));
  await waitFor(() => bridge.tasks.tasks[0]?.status === 'running', 5000, 'running');
  await waitFor(() => /长时间任务开始/.test(bridge.tasks.tasks[0]?.progress ?? ''), 5000, 'first progress');
  const longId = bridge.tasks.tasks[0].id;

  const denied = await mock.injectAction({ operatorOpenId: 'ou_stranger', value: { act: 'stop', taskId: longId } });
  assert.equal(denied.toast?.type, 'error');
  assert.equal(bridge.tasks.getTask(longId)?.status, 'running');

  const stopResp = await mock.injectAction({ operatorOpenId: 'ou_owner', value: { act: 'stop', taskId: longId } });
  assert.equal(stopResp.toast?.type, 'success');
  await waitFor(() => bridge.tasks.getTask(longId)?.status === 'stopped', 8000, 'stopped');

  // Log view action
  const logResp = await mock.injectAction({ operatorOpenId: 'ou_owner', value: { act: 'log', taskId: longId } });
  assert.ok(logResp.card?.data);
  assert.match(cardText(logResp.card!.data), /日志/);
  assert.match(cardText(logResp.card!.data), /长时间任务开始/);

  // Status view action
  const statusResp = await mock.injectAction({ operatorOpenId: 'ou_owner', value: { act: 'status', taskId: longId } });
  assert.match(cardText(statusResp.card!.data), /已停止/);

  // Retry action creates a new task, which succeeds.
  const retryResp = await mock.injectAction({ operatorOpenId: 'ou_owner', value: { act: 'retry', taskId: longId } });
  assert.equal(retryResp.toast?.type, 'success');
  assert.equal(bridge.tasks.tasks.length, 2);
  const retryTask = bridge.tasks.tasks[1];
  assert.equal(retryTask.prompt, 'LONG task');
  // It's another long task; stop it so the test can finish cleanly.
  await waitFor(() => retryTask.status === 'running', 5000, 'retry running');
  await bridge.stopTask(retryTask.id);
  await waitFor(() => retryTask.status === 'stopped', 8000, 'retry stopped');
  await bridge.dispose();
});

test('bridge: /stop and /retry commands work from chat', async () => {
  const { bridge, mock } = await startBridge();
  await mock.injectMessage(incoming('LONG command task'));
  await waitFor(() => bridge.tasks.tasks[0]?.status === 'running', 5000, 'running');
  const id = bridge.tasks.tasks[0].id;
  const before = mock.records.length;
  await mock.injectMessage(incoming(`/stop ${id}`));
  await waitFor(
    () => mock.records.slice(before).some((r) => r.kind === 'reply' && /停止任务/.test(cardText(r.card))),
    3000,
    'stop reply',
  );
  await waitFor(() => bridge.tasks.getTask(id)?.status === 'stopped', 8000, 'stopped');
  const beforeLog = mock.records.length;
  await mock.injectMessage(incoming(`/log ${id}`));
  await waitFor(
    () => mock.records.slice(beforeLog).some((r) => r.kind === 'reply' && /日志/.test(cardText(r.card))),
    3000,
    'log reply',
  );
  const beforeRetry = mock.records.length;
  await mock.injectMessage(incoming('/retry nope'));
  await waitFor(
    () => mock.records.slice(beforeRetry).some((r) => r.kind === 'reply' && /用法错误|找不到/.test(cardText(r.card))),
    3000,
    'retry error reply',
  );
  await bridge.dispose();
});

test('bridge: HTTP API + feishu-bridge CLI end-to-end', async () => {
  const { bridge, mock, home } = await startBridge();
  const runtime = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  assert.equal(runtime.port, bridge.apiServer?.port);
  assert.ok(runtime.token);
  assert.equal(fs.statSync(path.join(home, 'runtime.json')).mode & 0o777, 0o600);

  const base = `http://127.0.0.1:${runtime.port}`;
  // Auth required
  const unauth = await fetch(`${base}/status`);
  assert.equal(unauth.status, 401);

  const runCli = (args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [cliPath, ...args], { env: { ...process.env, FEISHU_BRIDGE_HOME: home } }, (error, stdout, stderr) => {
        resolve({ code: error ? Number((error as any).code) || 1 : 0, stdout, stderr });
      });
    });

  const st = await runCli(['status']);
  assert.equal(st.code, 0, st.stderr);
  assert.match(st.stdout, /模拟模式/);
  assert.match(st.stdout, /demo/);

  const jsonStatus = await runCli(['status', '--json']);
  assert.equal(JSON.parse(jsonStatus.stdout).connection.state, 'mock');

  const notify = await runCli(['notify', '测试提醒', '部署已完成', '--level', 'success']);
  assert.equal(notify.code, 0, notify.stderr);
  assert.match(notify.stdout, /已发送到飞书/);
  const notifyCard = cardText(mock.lastRecord()!.card);
  assert.match(notifyCard, /测试提醒/);
  assert.match(notifyCard, /部署已完成/);

  const taskRes = await runCli(['task', 'from cli', '--agent', 'custom']);
  assert.equal(taskRes.code, 0, taskRes.stderr);
  assert.match(taskRes.stdout, /已提交任务 #1/);
  await waitFor(() => bridge.tasks.tasks[0]?.status === 'succeeded', 10000, 'cli task succeeded');

  const list = await runCli(['list']);
  assert.match(list.stdout, /from cli/);
  const log = await runCli(['log', '1']);
  assert.match(log.stdout, /正在处理任务/);

  // simulate a Feishu message in mock mode
  const sim = await runCli(['simulate', '/id']);
  assert.equal(sim.code, 0, sim.stderr);
  assert.match(cardText(mock.lastRecord()!.card), /ou_owner/);

  // HTTP task dispatch too
  const apiTask = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hello http' }),
  }).then((r) => r.json());
  assert.equal(apiTask.ok, true);
  await waitFor(() => bridge.tasks.getTask(apiTask.task.id)?.status === 'succeeded', 10000, 'http task succeeded');

  await bridge.dispose();
  assert.equal(fs.existsSync(path.join(home, 'runtime.json')), false);

  // CLI without a running bridge gives a helpful error.
  const noBridge = await runCli(['status']);
  assert.equal(noBridge.code, 2);
  assert.match(noBridge.stderr, /未找到运行中的 Agent 飞书桥/);
});

test('bridge: group messages require @bot and allowGroupChats', async () => {
  const { bridge, mock } = await startBridge({ allowGroupChats: false });
  await mock.injectMessage(incoming('hello group', { chatType: 'group', chatId: 'oc_group', mentionedBot: true }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(bridge.tasks.tasks.length, 0, 'group chats disabled by default');

  const second = await startBridge({ allowGroupChats: true });
  await second.mock.injectMessage(incoming('not for bot', { chatType: 'group', chatId: 'oc_group', mentionedBot: false }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(second.bridge.tasks.tasks.length, 0, 'needs a mention in group');
  await second.mock.injectMessage(incoming('for bot', { chatType: 'group', chatId: 'oc_group', mentionedBot: true }));
  await waitFor(() => second.bridge.tasks.tasks.some((t) => t.status === 'succeeded'), 10000, 'group task');
  await bridge.dispose();
  await second.bridge.dispose();
});

// ---------------------------------------------------------------------------
// Multi-window routing (WindowAgent + registry + remote exec)

test('multi-window routing: WindowAgent registers workspace and runs tasks dispatched to it', async () => {
  const home = tempDir('fb-home-mw-');
  const localWs = tempDir('fb-ws-local-');
  const remoteWs = tempDir('fb-ws-remote-');
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });

  const worker = new WindowAgent({
    homeDir: home,
    windowId: 'w-remote-test',
    getWorkspaces: () => [{ name: 'remote', path: remoteWs }],
    log: () => undefined,
  });
  await worker.start();
  cleanups.push(() => worker.stop());

  const wins = listWindows(home);
  assert.equal(wins.length, 1);
  assert.equal(wins[0].windowId, 'w-remote-test');
  assert.equal(wins[0].workspaces[0].path, remoteWs);
  const ping = await fetch(`http://127.0.0.1:${wins[0].port}/ping`, {
    headers: { Authorization: `Bearer ${wins[0].token}` },
  }).then((r) => r.json());
  assert.equal(ping.ok, true);
  assert.equal(ping.windowId, 'w-remote-test');

  const settings = makeSettings({ agent: 'custom', maxConcurrentTasks: 1 });
  const events: Array<{ kind: string; task: Task }> = [];
  const manager = new TaskManager({
    dataDir: path.join(home, 'data'),
    getSettings: () => settings,
    getWorkspaces: () => [
      { name: 'local', path: localWs, windowId: 'w-local-test' },
      { name: 'remote', path: remoteWs, windowId: 'w-remote-test' },
    ],
    log: () => undefined,
    localWindowId: 'w-local-test',
    execRemote: (windowId, req) => {
      const reg = listWindows(home).find((r) => r.windowId === windowId);
      if (!reg) {
        req.onError('window gone');
        return { kill: () => undefined };
      }
      return execOnWindow(reg, req);
    },
  });
  cleanups.push(() => manager.dispose());
  manager.on('task', (task: Task, kind: string) => events.push({ kind, task }));

  const t = manager.enqueue({ prompt: 'remote hello', workspacePath: 'remote', source: 'cli' });
  assert.equal(t.windowId, 'w-remote-test');
  await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === t.id), 8000, 'remote task finished');
  const done = manager.getTask(t.id)!;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result, '结果：remote hello 完成');
  assert.equal(done.exitCode, 0);
  assert.ok(events.some((e) => e.kind === 'progress' && e.task.id === t.id));

  // Local-window tasks still run locally.
  const localTask = manager.enqueue({ prompt: 'local hello', workspacePath: 'local', source: 'cli' });
  assert.equal(localTask.windowId, 'w-local-test');
  await waitFor(() => manager.getTask(localTask.id)?.status === 'succeeded', 8000, 'local task succeeded');

  // Stop a long remote task.
  const longTask = manager.enqueue({ prompt: 'LONG remote', workspacePath: 'remote', source: 'cli' });
  await waitFor(() => manager.getTask(longTask.id)?.status === 'running', 5000, 'remote long running');
  await waitFor(() => /长时间任务开始/.test(manager.getTask(longTask.id)?.progress ?? ''), 5000, 'remote progress');
  manager.stop(longTask.id);
  await waitFor(() => manager.getTask(longTask.id)?.status === 'stopped', 8000, 'remote stopped');

  // Failure over remote.
  const bad = manager.enqueue({ prompt: 'FAIL remote', workspacePath: 'remote', source: 'cli' });
  await waitFor(
    () => ['failed', 'succeeded'].includes(manager.getTask(bad.id)?.status ?? ''),
    8000,
    'remote failure finished',
  );
  assert.equal(manager.getTask(bad.id)?.status, 'failed');
  assert.match(manager.getTask(bad.id)?.error ?? '', /权限不足/);

  await worker.stop();
  assert.equal(listWindows(home).length, 0);
});

// ---------------------------------------------------------------------------
// Per-chat / per-workspace agent session memory

test('bridge: remembers Claude session per Feishu chat + workspace and resumes with /new', async () => {
  const binDir = tempDir('fb-bin-');
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"\n`,
    'utf8',
  );
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });

  const { bridge, mock } = await startBridge({ agent: 'claude' });
  const waitTask = async (id: number, label: string) => {
    await waitFor(
      () => ['succeeded', 'failed', 'stopped'].includes(bridge.tasks.getTask(id)?.status ?? ''),
      10000,
      label,
    );
    return bridge.tasks.getTask(id)!;
  };

  // First task in chat A: fresh session.
  await mock.injectMessage(incoming('first question'));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === 'first question' && t.status === 'running'), 5000, 'task1 running');
  const first = await waitTask(bridge.tasks.tasks.find((t) => t.prompt === 'first question')!.id, 'task1');
  assert.equal(first.status, 'succeeded');
  assert.ok(first.sessionId, 'session id captured from init event');
  assert.equal(first.result, '结果：first question 完成');

  // /session shows the remembered session id...
  await mock.injectMessage(incoming('/session'));
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('当前会话')), 3000, '/session reply');
  const sessionCard = [...mock.records].reverse().find((r) => cardText(r.card).includes('当前会话'))!;
  assert.match(cardText(sessionCard.card), new RegExp(first.sessionId!.slice(0, 16)));

  // ...and the next task in the same chat resumes it via `claude --resume`.
  await mock.injectMessage(incoming('second question'));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === 'second question'), 5000, 'task2 enqueued');
  const second = await waitTask(bridge.tasks.tasks.find((t) => t.prompt === 'second question')!.id, 'task2');
  assert.equal(second.status, 'succeeded');
  assert.equal(second.sessionId, first.sessionId);
  assert.match(second.result ?? '', /续接/);
  assert.match(second.result ?? '', new RegExp(first.sessionId!.slice(0, 16)));

  // A different Feishu chat has its own fresh session.
  await mock.injectMessage(incoming('other chat question', { chatId: 'oc_other_chat' }));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === 'other chat question'), 5000, 'task3 enqueued');
  const other = await waitTask(bridge.tasks.tasks.find((t) => t.prompt === 'other chat question')!.id, 'task3');
  assert.equal(other.status, 'succeeded');
  assert.ok(other.sessionId && other.sessionId !== first.sessionId);
  assert.doesNotMatch(other.result ?? '', /续接/);

  // /new clears the memory for the current chat + workspace.
  await mock.injectMessage(incoming('/new'));
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('已开启新会话')), 3000, '/new reply');
  await mock.injectMessage(incoming('third question'));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === 'third question'), 5000, 'task4 enqueued');
  const third = await waitTask(bridge.tasks.tasks.find((t) => t.prompt === 'third question')!.id, 'task4');
  assert.equal(third.status, 'succeeded');
  assert.ok(third.sessionId && third.sessionId !== first.sessionId);
  assert.doesNotMatch(third.result ?? '', /续接/);

  // Sessions are persisted to sessions.json and survive a reload of TaskManager.
  assert.ok(fs.existsSync(path.join(mock.dataDir, 'sessions.json')));
});

// ---------------------------------------------------------------------------
// Adopted local Claude sessions (for /adopt)

test('local sessions: lists recent Claude Code transcripts for a workspace with source labels', () => {
  const projectsRoot = tempDir('fb-claude-projects-');
  const ws = tempDir('fb-claude-ws-');
  const dir = claudeProjectDir(ws, projectsRoot);
  fs.mkdirSync(dir, { recursive: true });
  const writeSession = (id: string, entrypoint: string, prompt: string, cwd = ws) => {
    const lines = [
      JSON.stringify({ type: 'user', cwd, entrypoint, message: { role: 'user', content: prompt } }),
      JSON.stringify({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
    ];
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
  };
  const f1 = writeSession('11111111-aaaa-bbbb-cccc-000000000001', 'claude-vscode', '帮我修一下登录页的 bug');
  const f2 = writeSession('22222222-aaaa-bbbb-cccc-000000000002', 'cli', '终端里的会话问题');
  // Make f1 newer than f2 deterministically.
  const now = Date.now() / 1000;
  fs.utimesSync(f2, now - 600, now - 600);
  fs.utimesSync(f1, now - 60, now - 60);
  // Transcript from a different cwd sharing the slug is ignored.
  writeSession('33333333-aaaa-bbbb-cccc-000000000003', 'claude-vscode', '别的目录', '/somewhere/else');

  const all = listClaudeSessions(ws, { projectsRoot });
  assert.equal(all.length, 2);
  assert.equal(all[0].sessionId, '11111111-aaaa-bbbb-cccc-000000000001');
  assert.equal(all[0].title, '帮我修一下登录页的 bug');
  assert.equal(all[0].source, 'claude-vscode');
  assert.equal(sourceLabel(all[0].source), 'VS Code');
  assert.equal(all[1].source, 'cli');

  const excluded = listClaudeSessions(ws, { projectsRoot, exclude: [all[0].sessionId] });
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].sessionId, '22222222-aaaa-bbbb-cccc-000000000002');

  const found = findClaudeSession(ws, '22222222-aaaa', projectsRoot);
  assert.equal(found?.sessionId, '22222222-aaaa-bbbb-cccc-000000000002');
  assert.equal(findClaudeSession(ws, 'nope', projectsRoot), undefined);
});

test('task manager: setSessionId binds a workspace session for a chat', () => {
  const dir = tempDir('fb-tm-set-session-');
  const { manager } = createManager(dir, { agent: 'custom' });
  manager.setSessionId('oc_chat', dir, 'claude', 'sess-adopted-123');
  assert.equal(manager.getSessionId('oc_chat', dir, 'claude'), 'sess-adopted-123');
  assert.equal(manager.getSessionId('oc_other', dir, 'claude'), undefined);
  const sessionsFile = path.join(dir, 'data', 'sessions.json');
  assert.ok(fs.existsSync(sessionsFile));
  assert.match(fs.readFileSync(sessionsFile, 'utf8'), /sess-adopted-123/);
  assert.equal(manager.clearSessions('oc_chat', dir), 1);
  assert.equal(manager.getSessionId('oc_chat', dir, 'claude'), undefined);
});

// ---------------------------------------------------------------------------
// Topic / thread isolation

test('bridge: topic thread gets its own scope, session, agent and threaded replies', async () => {
  const binDir = tempDir('fb-bin-thread-');
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"\n`,
    'utf8',
  );
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });

  const { bridge, mock } = await startBridge({ agent: 'claude' });
  const waitTask = async (prompt: string, label: string) => {
    await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === prompt), 5000, `${label} enqueued`);
    const t = bridge.tasks.tasks.find((x) => x.prompt === prompt)!;
    await waitFor(() => ['succeeded', 'failed', 'stopped'].includes(bridge.tasks.getTask(t.id)?.status ?? ''), 10000, label);
    return bridge.tasks.getTask(t.id)!;
  };

  // Thread A task: scope = chatId:threadId, card replies stay in thread.
  await mock.injectMessage(incoming('thread A first', { chatId: 'oc_topic', threadId: 'omt_A' }));
  const a1 = await waitTask('thread A first', 'thread A first');
  assert.equal(a1.status, 'succeeded');
  assert.equal(a1.threadId, 'omt_A');
  assert.equal(a1.scopeId, 'oc_topic:omt_A');
  const replyRec = mock.records.find((r) => r.kind === 'reply' && r.replyTo === a1.sourceMessageId);
  assert.ok(replyRec?.replyInThread, 'initial task card replies in thread');

  // Thread B in the same chat starts a fresh session.
  await mock.injectMessage(incoming('thread B first', { chatId: 'oc_topic', threadId: 'omt_B' }));
  const b1 = await waitTask('thread B first', 'thread B first');
  assert.equal(b1.scopeId, 'oc_topic:omt_B');
  assert.ok(b1.sessionId && b1.sessionId !== a1.sessionId);
  assert.doesNotMatch(b1.result ?? '', /续接/);

  // Thread A resumes its own session; main chat (no thread) is separate.
  await mock.injectMessage(incoming('thread A second', { chatId: 'oc_topic', threadId: 'omt_A' }));
  const a2 = await waitTask('thread A second', 'thread A second');
  assert.equal(a2.sessionId, a1.sessionId);
  assert.match(a2.result ?? '', /续接/);

  await mock.injectMessage(incoming('main chat first', { chatId: 'oc_topic' }));
  const m1 = await waitTask('main chat first', 'main chat first');
  assert.equal(m1.scopeId, 'oc_topic');
  assert.ok(m1.sessionId && m1.sessionId !== a1.sessionId);
  assert.doesNotMatch(m1.result ?? '', /续接/);

  // /agent is scoped per thread.
  await mock.injectMessage(incoming('/agent codex', { chatId: 'oc_topic', threadId: 'omt_A' }));
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('已切换 Agent')), 3000, 'agent switched');
  await mock.injectMessage(incoming('/agent', { chatId: 'oc_topic', threadId: 'omt_A' }));
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('当前 Agent')), 3000, 'agent current');
  const agentA = [...mock.records].reverse().find((r) => cardText(r.card).includes('当前 Agent'))!;
  assert.match(cardText(agentA.card), /当前 Agent\*\*：`codex`/);
  await mock.injectMessage(incoming('/agent', { chatId: 'oc_topic' }));
  await waitFor(
    () => cardText(mock.lastRecord()!.card).includes('当前 Agent'),
    3000,
    'main agent current',
  );
  assert.match(cardText(mock.lastRecord()!.card), /当前 Agent\*\*：`claude`/);

  // Switch thread A back to claude (it was set to codex above) before running more fake-claude tasks.
  await mock.injectMessage(incoming('/agent claude', { chatId: 'oc_topic', threadId: 'omt_A' }));
  await waitFor(
    () => mock.records.some((r) => cardText(r.card).includes('已切换 Agent') && /claude/.test(cardText(r.card))),
    3000,
    'agent switched back',
  );

  // /new in thread A clears only thread A's session; main chat still resumes its own.
  await mock.injectMessage(incoming('/new', { chatId: 'oc_topic', threadId: 'omt_A' }));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已开启新会话'), 3000, '/new reply');
  await mock.injectMessage(incoming('thread A third', { chatId: 'oc_topic', threadId: 'omt_A' }));
  const a3 = await waitTask('thread A third', 'thread A third');
  assert.ok(a3.sessionId && a3.sessionId !== a1.sessionId);
  assert.doesNotMatch(a3.result ?? '', /续接/);

  await mock.injectMessage(incoming('main chat second', { chatId: 'oc_topic' }));
  const m2 = await waitTask('main chat second', 'main chat second');
  assert.equal(m2.sessionId, m1.sessionId);
  assert.match(m2.result ?? '', /续接/);
});

// ---------------------------------------------------------------------------
// Feishu markdown rendering (tables / LaTeX) and group mention behaviour

test('sanitizeFeishuMarkdown: tables become bullet lists and LaTeX becomes readable text', () => {
  const input = [
    '## 结果对比',
    '',
    '| 算法 | 耗时 | 说明 |',
    '| --- | ---: | --- |',
    '| A* | 12ms | 最优 |',
    '| RRT | 30ms | 采样 |',
    '',
    '能量公式：$E = \\frac{1}{2} m v^2$，以及 $\\alpha + \\beta \\leq \\gamma$。',
    '',
    '$$\\sqrt{x^2 + y^2}$$',
    '',
    '```tex',
    '$x$ 保持原样',
    '```',
    '',
    '---',
  ].join('\n');
  const out = sanitizeFeishuMarkdown(input);
  assert.match(out, /\*\*结果对比\*\*/);
  assert.match(out, /- \*\*算法\*\*：A\* · \*\*耗时\*\*：12ms · \*\*说明\*\*：最优/);
  assert.match(out, /- \*\*算法\*\*：RRT · \*\*耗时\*\*：30ms · \*\*说明\*\*：采样/);
  assert.doesNotMatch(out, /\| ---/);
  assert.match(out, /E = \(1\)\/\(2\) m v\^2/);
  assert.match(out, /α \+ β ≤ γ/);
  assert.match(out, /√\(x\^2 \+ y\^2\)/);
  assert.match(out, /```tex\n\$x\$ 保持原样\n```/);
  assert.match(out, /────────/);
  // Plain currency stays untouched.
  assert.equal(sanitizeFeishuMarkdown('花费 $5 和 $10'), '花费 $5 和 $10');
});

test('bridge: requireMentionInGroup=false accepts group messages without @', async () => {
  const { bridge, mock } = await startBridge({ allowGroupChats: true, requireMentionInGroup: false });
  await mock.injectMessage(incoming('no mention group task', { chatType: 'group', chatId: 'oc_group', mentionedBot: false }));
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'no mention group task' && t.status === 'succeeded'),
    10000,
    'group task without mention',
  );
  // Default (true) still ignores unmentioned group messages.
  const second = await startBridge({ allowGroupChats: true, requireMentionInGroup: true });
  await second.mock.injectMessage(incoming('mentioned required', { chatType: 'group', chatId: 'oc_group', mentionedBot: false }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(second.bridge.tasks.tasks.length, 0);
  await bridge.dispose();
});

// ---------------------------------------------------------------------------
// Local (VS Code / CLI) tasks also notify extra group chats

test('bridge: /notify on routes local tasks to group only (no duplicate private copy)', async () => {
  const { bridge, mock } = await startBridge({ allowGroupChats: true });
  await mock.injectMessage(incoming('/notify on', { chatType: 'group', chatId: 'oc_team', mentionedBot: true }));
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('已开启本群通知')), 3000, '/notify on');
  await mock.injectMessage(incoming('/notify', { chatType: 'group', chatId: 'oc_team', mentionedBot: true }));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('通知目标'), 3000, '/notify list');
  assert.match(cardText(mock.lastRecord()!.card), /chat_id:oc_team（本群）|oc_team/);

  const before = mock.records.length;
  const task = bridge.dispatchLocalTask('local notify test', { source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 10000, 'local task done');
  const sends = mock.records
    .slice(before)
    .filter((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${task.id}`));
  const targetKeys = sends.map((r) => `${r.target?.receiveIdType}:${r.target?.receiveId}`);
  assert.ok(targetKeys.includes('chat_id:oc_team'), `group target missing: ${targetKeys}`);
  assert.ok(
    !targetKeys.includes('open_id:ou_owner'),
    `private duplicate should be suppressed while a group target exists: ${targetKeys}`,
  );

  const t = bridge.tasks.getTask(task.id)!;
  assert.equal((t.cardMessageIds ?? []).length, 1, 'one card in the group only, no private copy');
  for (const messageId of t.cardMessageIds ?? []) {
    const patched = mock.records.some(
      (r) => r.kind === 'patch' && r.messageId === messageId && cardText(r.card).includes('local notify test'),
    );
    assert.ok(patched, `card ${messageId} not patched with the final result`);
  }

  // /notify off removes the group again.
  await mock.injectMessage(incoming('/notify off', { chatType: 'group', chatId: 'oc_team', mentionedBot: true }));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已关闭本群通知'), 3000, '/notify off');
  const before2 = mock.records.length;
  const task2 = bridge.dispatchLocalTask('local notify test 2', { source: 'cli' });
  await waitFor(() => bridge.tasks.getTask(task2.id)?.status === 'succeeded', 10000, 'local task 2 done');
  const keys2 = mock.records
    .slice(before2)
    .filter((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${task2.id}`))
    .map((r) => `${r.target?.receiveIdType}:${r.target?.receiveId}`);
  assert.ok(!keys2.includes('chat_id:oc_team'), 'group target should be removed');
  assert.ok(keys2.includes('open_id:ou_owner'));
  await bridge.dispose();
});

// ---------------------------------------------------------------------------
// Codex sessions (/adopt) and voice messages

test('local codex sessions: lists recent Codex sessions with index titles and source labels', () => {
  const codexRoot = tempDir('fb-codex-');
  const ws = tempDir('fb-codex-ws-');
  const dir = path.join(codexRoot, 'sessions', '2026', '12', '22');
  fs.mkdirSync(dir, { recursive: true });
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const idC = '33333333-3333-4333-8333-333333333333';
  const writeCodex = (id: string, opts: { cwd: string; source: string; originator: string; prompt: string }) => {
    const file = path.join(dir, `rollout-2026-12-22T07-12-09-${id}.jsonl`);
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-22T07:27:56.395Z',
        type: 'session_meta',
        payload: { id, cwd: opts.cwd, source: opts.source, originator: opts.originator },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>x</cwd>\n</environment_context>' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: opts.prompt }] },
      }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
  };
  const fA = writeCodex(idA, { cwd: ws, source: 'vscode', originator: 'codex_vscode', prompt: '原始的提问 A' });
  const fB = writeCodex(idB, { cwd: ws, source: 'cli', originator: 'codex_cli_rs', prompt: '帮我看看 README' });
  writeCodex(idC, { cwd: '/somewhere/else', source: 'vscode', originator: 'codex_vscode', prompt: '别的目录' });
  fs.writeFileSync(
    path.join(codexRoot, 'session_index.jsonl'),
    JSON.stringify({ id: idA, thread_name: '示例会话：整理项目结构', updated_at: '2026-12-22T07:12:09Z' }) + '\n',
  );
  const now = Date.now() / 1000;
  fs.utimesSync(fB, now - 120, now - 120);
  fs.utimesSync(fA, now - 30, now - 30);

  const all = listCodexSessions(ws, { codexRoot });
  assert.equal(all.length, 2);
  assert.equal(all[0].sessionId, idA);
  assert.equal(all[0].title, '示例会话：整理项目结构');
  assert.equal(all[0].source, 'codex-vscode');
  assert.equal(sourceLabel(all[0].source), 'VS Code');
  assert.equal(all[1].sessionId, idB);
  assert.equal(all[1].title, '帮我看看 README');
  assert.equal(all[1].source, 'codex-cli');
  assert.equal(sourceLabel(all[1].source), '终端');
  assert.equal(findCodexSession(ws, '22222222-2222', codexRoot)?.sessionId, idB);
  assert.equal(listCodexSessions(ws, { codexRoot, exclude: [idA] }).length, 1);
});

test('voice command normalization maps short spoken commands and passes tasks through', () => {
  assert.equal(normalizeVoiceCommand('切换到 codex'), '/agent codex');
  assert.equal(normalizeVoiceCommand('换成 claude'), '/agent claude');
  assert.equal(normalizeVoiceCommand('用 codex cli'), '/agent codex');
  assert.equal(normalizeVoiceCommand('切换到 sample studio 工作区'), '/ws samplestudio');
  assert.equal(normalizeVoiceCommand('切换Agent到Codex'), '/agent codex');
  assert.equal(normalizeVoiceCommand('Agent切了Codex'), '/agent codex');
  assert.equal(normalizeVoiceCommand('把agent切换到 Claude Code'), '/agent claude');
  assert.equal(normalizeVoiceCommand('Adopt'), '/adopt');
  assert.equal(normalizeVoiceCommand('接受历史聊天'), '/adopt');
  assert.equal(normalizeVoiceCommand('Panel'), '/panel');
  assert.equal(normalizeVoiceCommand('切换工作区到 sample studio'), '/ws samplestudio');
  assert.equal(normalizeVoiceCommand('打开 demo 工作区'), '/ws demo');
  assert.equal(normalizeVoiceCommand('切到 demo'), '/ws demo');
  assert.equal(normalizeVoiceCommand('新会话'), '/new');
  assert.equal(normalizeVoiceCommand('接入会话'), '/adopt');
  assert.equal(normalizeVoiceCommand('状态'), '/status');
  assert.equal(normalizeVoiceCommand('停止任务'), '/stop');
  assert.equal(normalizeVoiceCommand('帮我看看 README 怎么写'), '帮我看看 README 怎么写');
  assert.equal(normalizeVoiceCommand('/agent claude'), '/agent claude');
});

test('voice runtime: resolves faster-whisper interpreter and model (env overrides)', () => {
  const modelDir = tempDir('fb-model-');
  fs.writeFileSync(path.join(modelDir, 'model.bin'), 'x');
  const oldModel = process.env.FEISHU_BRIDGE_WHISPER_MODEL;
  const oldPython = process.env.FEISHU_BRIDGE_WHISPER_PYTHON;
  process.env.FEISHU_BRIDGE_WHISPER_MODEL = modelDir;
  process.env.FEISHU_BRIDGE_WHISPER_PYTHON = process.execPath;
  try {
    const rt = resolveVoiceRuntime();
    assert.equal(rt.python, process.execPath);
    assert.equal(rt.model, modelDir);
  } finally {
    if (oldModel === undefined) delete process.env.FEISHU_BRIDGE_WHISPER_MODEL;
    else process.env.FEISHU_BRIDGE_WHISPER_MODEL = oldModel;
    if (oldPython === undefined) delete process.env.FEISHU_BRIDGE_WHISPER_PYTHON;
    else process.env.FEISHU_BRIDGE_WHISPER_PYTHON = oldPython;
  }
});

test('bridge: voice message is transcribed, can switch agent, then dispatch a task', async () => {
  const transcripts = ['切换到 custom', '帮我看看 README'];
  const seenBuffers: string[] = [];
  const { bridge, mock } = await startBridge(
    { allowGroupChats: true },
    {
      transcribeAudio: async (buffer) => {
        seenBuffers.push(buffer.toString('utf8'));
        return transcripts.shift() ?? '';
      },
    },
  );

  // Voice #1: "切换到 custom" → switches the chat's agent.
  await mock.injectMessage({
    ...incoming(''),
    text: '',
    audio: { fileKey: 'fk-voice-1', durationMs: 1200 },
  });
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('已切换 Agent')), 3000, 'voice agent switch');
  const switchCard = [...mock.records].reverse().find((r) => cardText(r.card).includes('已切换 Agent'))!;
  assert.match(cardText(switchCard.card), /custom/);
  assert.equal(seenBuffers[0], 'mock-voice-audio');

  // Voice #2: a normal task (uses the fake custom agent, so no real CLI is spawned).
  await mock.injectMessage({
    ...incoming(''),
    text: '',
    audio: { fileKey: 'fk-voice-2', durationMs: 1500 },
  });
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '帮我看看 README' && t.status === 'succeeded'),
    10000,
    'voice task succeeded',
  );
  const task = bridge.tasks.tasks.find((t) => t.prompt === '帮我看看 README')!;
  assert.equal(task.agent, 'custom');
  assert.match(task.result ?? '', /帮我看看 README/);

  // A likely spoken switch phrase that wasn't understood shows the panel instead of running a task.
  transcripts.push('帮我切换点东西');
  await mock.injectMessage({ ...incoming(''), text: '', audio: { fileKey: 'fk-voice-3' } });
  await waitFor(
    () => mock.records.some((r) => cardText(r.card).includes('没识别成切换指令')),
    3000,
    'unrecognized voice switch hint',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'unrecognized control phrase must not run as a task');

  // Empty transcript gets a friendly reply instead of a task.
  transcripts.push('');
  await mock.injectMessage({ ...incoming(''), text: '', audio: { fileKey: 'fk-voice-4' } });
  await waitFor(() => mock.records.some((r) => cardText(r.card).includes('没听清')), 3000, 'empty transcript reply');
  await bridge.dispose();
});

test('bridge: quick switch panel buttons and bare-name / natural-language switches', async () => {
  const { bridge, mock, ws } = await startBridge();
  await mock.injectMessage(incoming('/panel'));
  const panel = mock.lastRecord()!.card as any;
  assert.match(cardText(panel), /快捷切换/);
  assert.match(cardText(panel), /✅ custom/);
  assert.match(cardText(panel), /✅ demo/);

  // One-tap agent button patches the panel in place and switches the chat agent.
  const resp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'agent', value: 'codex', scopeId: 'oc_chat' },
  });
  assert.equal(resp.toast?.type, 'success');
  assert.match(String(resp.toast?.content), /codex/);
  assert.match(cardText(resp.card!.data), /✅ codex/);
  assert.equal(bridge.chatAgent.get('oc_chat'), 'codex');

  // New-session button clears the remembered session and refreshes the panel.
  bridge.tasks.setSessionId('oc_chat', ws, 'codex', 'sess-12345678');
  const newResp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'newSession', scopeId: 'oc_chat' },
  });
  assert.match(String(newResp.toast?.content), /已清除/);
  assert.equal(bridge.tasks.getSessionId('oc_chat', ws, 'codex'), undefined);
  assert.match(cardText(newResp.card!.data), /新会话/);

  // Bare agent name switches without dispatching a task.
  await mock.injectMessage(incoming('claude'));
  assert.match(cardText(mock.lastRecord()!.card), /已切换 Agent/);
  assert.equal(bridge.chatAgent.get('oc_chat'), 'claude');

  // Natural language typed command also works.
  await mock.injectMessage(incoming('切到 custom'));
  assert.equal(bridge.chatAgent.get('oc_chat'), 'custom');
  assert.equal(bridge.tasks.tasks.length, 0);

  // Bare workspace name switches the workspace.
  await mock.injectMessage(incoming('demo'));
  assert.match(cardText(mock.lastRecord()!.card), /已切换工作区/);
  assert.equal(bridge.chatWorkspace.get('oc_chat'), ws);

  // Bare "Adopt" (no slash) is treated as /adopt, not a task.
  await mock.injectMessage(incoming('Adopt'));
  assert.match(cardText(mock.lastRecord()!.card), /接入|claude|codex/);
  assert.equal(bridge.tasks.tasks.length, 0);

  // Natural spoken-style phrase with agent/到 in the middle.
  await mock.injectMessage(incoming('切换Agent到Codex'));
  assert.equal(bridge.chatAgent.get('oc_chat'), 'codex');
  assert.equal(bridge.tasks.tasks.length, 0);

  // Workspace button in panel.
  const wsResp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'workspace', value: ws, scopeId: 'oc_chat' },
  });
  assert.equal(wsResp.toast?.type, 'success');
  assert.match(cardText(wsResp.card!.data), /✅ demo/);

  // Adopt list button shows the adopt card (or a warning toast when none).
  const adoptResp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'adoptList', scopeId: 'oc_chat' },
  });
  assert.ok(adoptResp.card || adoptResp.toast);
  await bridge.dispose();
});

test('bridge: group workspace binding persists and filters notifications/local tasks by workspace', async () => {
  const wsAlpha = tempDir('fb-alpha-');
  const wsBeta = tempDir('fb-beta-');
  const { bridge, mock, home, ws } = await startBridge(
    { allowGroupChats: true },
    { extraWorkspaces: [{ name: 'alpha', path: wsAlpha }, { name: 'beta', path: wsBeta }] },
  );
  const group = { chatId: 'oc_group', chatType: 'group', mentionedBot: true };
  // Enable notifications in the group, then bind the group to the beta workspace.
  await mock.injectMessage(incoming('/notify on', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已开启本群通知'), 3000, 'notify on');
  await mock.injectMessage(incoming('/ws beta', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws beta');
  assert.match(cardText(mock.lastRecord()!.card), /本群已开启通知/);

  // Notification for the demo workspace is skipped (group bound to beta, no private duplicate).
  const before = mock.records.length;
  const skipped = await bridge.notify({ title: 'demo note', body: 'x', workspace: ws });
  assert.equal(skipped.skipped, true);
  assert.equal(
    mock.records.slice(before).filter((r) => r.kind === 'send' || r.kind === 'reply').length,
    0,
    'no card for a workspace the group is not bound to',
  );

  // Notification for beta reaches the group.
  const sent = await bridge.notify({ title: 'beta note', body: 'y', workspace: wsBeta });
  assert.ok(sent.messageId);
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_group' && cardText(r.card).includes('beta note')),
  );

  // Local VS Code task in demo workspace sends no card to the beta-bound group.
  const beforeTask = mock.records.length;
  const taskA = bridge.dispatchLocalTask('demo local task', { workspace: ws, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(taskA.id)?.status === 'succeeded', 10000, 'demo local task done');
  const taskACards = mock.records
    .slice(beforeTask)
    .filter((r) => ['send', 'reply', 'patch'].includes(r.kind) && cardText(r.card).includes(`任务 #${taskA.id}`));
  assert.equal(taskACards.length, 0, 'demo task card must not be sent to beta-bound group');

  // Local VS Code task in beta workspace is created and patched in the group.
  const beforeTaskB = mock.records.length;
  const taskB = bridge.dispatchLocalTask('beta local task', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(taskB.id)?.status === 'succeeded', 10000, 'beta local task done');
  assert.ok(
    mock.records
      .slice(beforeTaskB)
      .some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_group' && cardText(r.card).includes(`任务 #${taskB.id}`)),
  );
  assert.ok(
    mock.records
      .slice(beforeTaskB)
      .some((r) => r.kind === 'patch' && cardText(r.card).includes('beta local task')),
  );

  // Binding is persisted and restored by a fresh Bridge instance on the same home.
  const prefs = JSON.parse(fs.readFileSync(path.join(home, 'data', 'chat-prefs.json'), 'utf8')) as any;
  assert.equal(prefs['oc_group'].workspacePath, wsBeta);
  const settings2 = makeSettings({ apiPort: 25000 + Math.floor(Math.random() * 1000), agent: 'custom' });
  const b2 = new Bridge({
    homeDir: home,
    getSettings: () => settings2,
    getWorkspaces: () => [
      { name: 'demo', path: ws },
      { name: 'alpha', path: wsAlpha },
      { name: 'beta', path: wsBeta },
    ],
    log: () => undefined,
  });
  assert.equal(b2.resolveChatWorkspace('oc_group')?.path, wsBeta);
  await bridge.dispose();
});
