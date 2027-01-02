import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAntigravityLine, parseClaudeLine, parseCodexLine } from '../src/core/agentParsers.ts';
import {
  deliverAntigravityMessage,
  parseAntigravityHubCmdline,
  pickAntigravityHubsForWorkspace,
} from '../src/core/antigravityDelivery.ts';
import { askCard, feishuMarkdownElements, notifyCard, sanitizeFeishuMarkdown, taskCard, textCard } from '../src/core/cards.ts';
import { BRIDGE_VERSION, Bridge } from '../src/core/bridge.ts';
import { MockTransport } from '../src/core/mockTransport.ts';
import {
  claudeProjectDir,
  findClaudeSession,
  findCodexSession,
  listClaudeSessions,
  listCodexSessions,
  resolveSessionTitle,
  sourceLabel,
} from '../src/core/localSessions.ts';
import { listWindows } from '../src/core/registry.ts';
import { extractClaudeAssistantTexts, extractCodexAssistantTexts, readNewTranscriptItems } from '../src/core/replyWatcher.ts';
import { resolveSessionAlias } from '../src/core/sessionAliases.ts';
import { buildQuotaReport } from '../src/core/quota.ts';
import { loadExtraWorkspaces } from '../src/core/workspaces.ts';
import { execOnWindow } from '../src/core/remoteExec.ts';
import { TaskManager } from '../src/core/taskManager.ts';
import { DEFAULT_SETTINGS, type BridgeSettings, type QuotedDeliveryRequest, type QuotedDeliveryResult, type Task } from '../src/core/types.ts';
import { rewriteLoopbackUrls } from '../src/core/mobileLinks.ts';
import { byteLength, chunkText, redactSecrets } from '../src/core/util.ts';
import { normalizeVoiceCommand, resolveVoiceRuntime } from '../src/core/voice.ts';
import { WindowAgent } from '../src/core/windowAgent.ts';
import { DaemonHost, writeDaemonSettings } from '../src/core/daemonHost.ts';
import { DaemonClient, readDaemonRuntime } from '../src/core/daemonClient.ts';
import {
  buildClaudePeerFrames,
  buildClaudePeerMessageContent,
  buildResumeCommand,
  claudeCrossSessionInboundStatus,
  deliverClaudePeerMessage,
  findClaudePeerToken,
  findClaudeSessionPid,
  findClaudeSessionRecord,
  listClaudeSessionRecords,
  matchTerminalIndex,
  normalizeTerminalPrompt,
  queueCodexSessionMessage,
  quoteShellArg,
  readProcessParents,
} from '../src/core/terminalDelivery.ts';
import { buildClaudePanelInputLine, pickClaudePanelChild } from '../src/core/panelDelivery.ts';
import {
  catchUpMissedMessages,
  isRetryableApiError,
  messageListItemToEvent,
  newMessageUuid,
  runWithRetry,
} from '../src/core/feishuTransport.ts';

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
    else if (el.tag === 'table') {
      parts.push(...(el.columns ?? []).map((c: any) => String(c.display_name ?? '')));
      for (const row of el.rows ?? []) parts.push(Object.values(row).join(' · '));
    }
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
    init: true,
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

  const hookInfo = parseClaudeLine(
    JSON.stringify({
      type: 'system',
      subtype: 'informational',
      content: 'Operation stopped by hook: 旧会话上下文约 634896 tokens，已自动切换',
      prompt_submit_outcome: { kind: 'stopped_by_hook' },
      session_id: 'old-sess',
    }),
  );
  assert.equal(hookInfo.kind, 'hook_stop');
  assert.equal(hookInfo.sessionId, 'old-sess');
  const hookResult = parseClaudeLine(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Operation stopped by hook: 已自动切换到新的 claude 会话继续任务。',
      prompt_ending: { kind: 'stopped_by_hook' },
      session_id: 'old-sess',
    }),
  );
  assert.equal(hookResult.kind, 'hook_stop');
  assert.match(hookResult.text ?? '', /已自动切换/);

  const blocked = parseClaudeLine(
    JSON.stringify({
      type: 'system',
      subtype: 'informational',
      content:
        'UserPromptSubmit operation blocked by hook:\n本会话上下文约 681836 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理，请勿继续使用旧会话。\n\nOriginal prompt: 选2',
      prompt_submit_outcome: { kind: 'blocked_by_hook' },
      session_id: 'old-sess',
    }),
  );
  assert.equal(blocked.kind, 'context_overflow');
  assert.equal(blocked.contextTokens, 681836);
  assert.equal(blocked.sessionId, 'old-sess');
  const blockedResult = parseClaudeLine(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result:
        'UserPromptSubmit operation blocked by hook:\n本会话上下文约 681836 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理。',
      prompt_ending: { kind: 'blocked_by_hook' },
      session_id: 'old-sess',
    }),
  );
  assert.equal(blockedResult.kind, 'context_overflow');
  assert.equal(blockedResult.contextTokens, 681836);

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

test('task manager: context-switch hook stop keeps running and captures relaunched session plain output', async () => {
  const dir = tempDir('fb-tm-switch-');
  const binDir = tempDir('fb-tm-switch-bin-');
  const script = path.join(dir, 'switch-agent.mjs');
  fs.writeFileSync(
    script,
    [
      "const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'old-sess' });",
      "emit({ type: 'system', subtype: 'informational', content: 'Operation stopped by hook: 旧会话上下文约 634896 tokens，达到阈值 600000；已自动切换到新的 claude 会话继续任务。', level: 'warning', prevent_continuation: true, prompt_submit_outcome: { kind: 'stopped_by_hook' }, session_id: 'old-sess' });",
      "emit({ type: 'result', subtype: 'success', is_error: false, result: 'Operation stopped by hook: 旧会话上下文约 634896 tokens，达到阈值 600000；已自动切换到新的 claude 会话继续任务。', prompt_ending: { kind: 'stopped_by_hook' }, session_id: 'old-sess' });",
      "process.stdout.write('**新会话完成：TaskJournal 已合入**\\n');",
      "process.stdout.write('\\n');",
      "process.stdout.write('- 新会话续跑并总结了结果\\n');",
    ].join('\n'),
    'utf8',
  );
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, 'utf8');
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const { manager, events } = createManager(dir, { agent: 'claude' });
  const task = manager.enqueue({ prompt: 'continue task', source: 'cli' });
  await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === task.id), 8000, 'switch task finished');
  const done = manager.getTask(task.id)!;
  assert.equal(done.status, 'succeeded');
  assert.match(done.result ?? '', /\*\*新会话完成：TaskJournal 已合入\*\*/);
  assert.match(done.result ?? '', /新会话续跑并总结了结果/);
  assert.doesNotMatch(done.result ?? '', /Operation stopped by hook/);
  assert.ok(
    (done.steps ?? []).some((step) => /上下文切换/.test(step)),
    'hook-stop switch is surfaced as a progress step',
  );
  await manager.dispose();
});

test('task manager: context-overflow hook block retries in a fresh session and reports the switch', async () => {
  const dir = tempDir('fb-tm-overflow-');
  const binDir = tempDir('fb-tm-overflow-bin-');
  const callsFile = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'overflow-agent.mjs');
  fs.writeFileSync(
    script,
    [
      "import fs from 'node:fs';",
      `const calls = ${JSON.stringify(callsFile)};`,
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(calls, JSON.stringify({ args, defer: process.env.AGENT_BRAIN_DEFER_SWITCH || '' }) + '\\n');",
      "const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "if (args.includes('--resume')) {",
      "  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'old-sess' });",
      "  emit({ type: 'system', subtype: 'informational', content: 'UserPromptSubmit operation blocked by hook:\\n本会话上下文约 681836 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理。\\n\\nOriginal prompt: 选2', level: 'warning', prevent_continuation: true, prompt_submit_outcome: { kind: 'blocked_by_hook' }, session_id: 'old-sess' });",
      "  emit({ type: 'result', subtype: 'success', is_error: false, result: 'UserPromptSubmit operation blocked by hook:\\n本会话上下文约 681836 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理。', prompt_ending: { kind: 'blocked_by_hook' }, session_id: 'old-sess' });",
      "} else {",
      "  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'new-sess' });",
      "  emit({ type: 'assistant', message: { content: [{ type: 'text', text: '新会话开始处理' }] } });",
      "  emit({ type: 'result', subtype: 'success', is_error: false, result: '选2 已在新会话执行完成', session_id: 'new-sess' });",
      "}",
    ].join('\n'),
    'utf8',
  );
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, 'utf8');
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const fakeHome = tempDir('fb-tm-overflow-home-');
  const projectDir = path.join(fakeHome, '.claude', 'projects', path.resolve(dir).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(projectDir, 'old-sess.jsonl');
  fs.writeFileSync(transcriptPath, '{"type":"user","message":{"content":"previous work"}}\n', 'utf8');
  const oldHome = process.env.HOME;
  process.env.HOME = fakeHome;
  cleanups.push(() => {
    process.env.HOME = oldHome;
  });
  const { manager, events } = createManager(dir, { agent: 'claude' });
  const task = manager.enqueue({ prompt: '选2', source: 'cli', chatId: 'oc_chat', scopeId: 'oc_chat', resumeSessionId: 'old-sess' });
  await waitFor(
    () => events.some((e) => e.kind === 'finished' && e.task.id === task.id),
    10000,
    'context overflow task finished after retry',
  );
  const done = manager.getTask(task.id)!;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.sessionId, 'new-sess');
  assert.match(done.result ?? '', /旧会话上下文超限/);
  assert.match(done.result ?? '', /已自动切换到新会话/);
  assert.match(done.result ?? '', /选2 已在新会话执行完成/);
  assert.doesNotMatch(done.result ?? '', /UserPromptSubmit operation blocked by hook/);
  assert.ok((done.steps ?? []).some((step) => /上下文超限/.test(step)), 'switch step recorded');
  const calls = fs
    .readFileSync(callsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, 2, 'should invoke old session then a fresh session');
  assert.ok(calls[0].args.includes('--resume'), 'first attempt resumed the old session');
  assert.ok(!calls[1].args.includes('--resume'), 'retry starts a fresh session');
  assert.equal(calls[0].defer, '1');
  assert.equal(calls[1].defer, '1');
  const continuationPrompt = String(calls[1].args[calls[1].args.length - 1] ?? '');
  assert.match(continuationPrompt, /选2/);
  assert.match(continuationPrompt, /old-sess/);
  assert.match(continuationPrompt, /旧会话完整记录/);
  assert.ok(continuationPrompt.includes(transcriptPath), 'continuation prompt points at the old transcript');
  const sessionKey = `oc_chat|${done.workspace}|claude`;
  assert.equal(manager.sessions.get(sessionKey)?.sessionId, 'new-sess');
  await manager.dispose();
});

test('task manager: side question retries in a fresh read-only session when the old session is over context threshold', async () => {
  const dir = tempDir('fb-tm-side-overflow-');
  const binDir = tempDir('fb-tm-side-overflow-bin-');
  const callsFile = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'side-overflow-agent.mjs');
  fs.writeFileSync(
    script,
    [
      "import fs from 'node:fs';",
      `const calls = ${JSON.stringify(callsFile)};`,
      'const args = process.argv.slice(2);',
      "fs.appendFileSync(calls, JSON.stringify({ args }) + '\\n');",
      "const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "if (args.includes('--resume')) {",
      "  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'old-sess' });",
      "  emit({ type: 'system', subtype: 'informational', content: 'UserPromptSubmit operation blocked by hook:\\n本会话上下文约 620840 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理。', level: 'warning', prevent_continuation: true, prompt_submit_outcome: { kind: 'blocked_by_hook' }, session_id: 'old-sess' });",
      "  emit({ type: 'result', subtype: 'success', is_error: false, result: 'UserPromptSubmit operation blocked by hook:\\n本会话上下文约 620840 tokens，已超过阈值 600000；调用方将自动切换到新会话继续处理。', prompt_ending: { kind: 'blocked_by_hook' }, session_id: 'old-sess' });",
      '} else {',
      "  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'fresh-sess' });",
      "  emit({ type: 'assistant', message: { content: [{ type: 'text', text: '目前仍在跑矩阵测试（新会话只读回答）' }] } });",
      "  emit({ type: 'result', subtype: 'success', is_error: false, result: '目前仍在跑矩阵测试（新会话只读回答）', session_id: 'fresh-sess' });",
      '}',
    ].join('\n'),
    'utf8',
  );
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, 'utf8');
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const { manager } = createManager(dir, { agent: 'claude' });
  const logFile = path.join(dir, 'parent.log');
  fs.writeFileSync(logFile, '');
  const parent = {
    id: 7,
    prompt: '跑一遍矩阵测试',
    workspace: dir,
    workspaceName: 'demo',
    agent: 'claude',
    sessionId: 'old-sess',
    progress: '正在跑矩阵测试',
    steps: ['等待矩阵测试完成'],
    logFile,
    status: 'running',
    source: 'cli',
    createdAt: Date.now(),
  } as Task;
  const res = await manager.runSideQuestion(parent, '还有任务在运行么');
  assert.equal(res.ok, true, res.error);
  assert.match(res.text, /目前仍在跑矩阵测试/);
  assert.doesNotMatch(res.text, /UserPromptSubmit operation blocked|会话已启动/);
  const calls = fs
    .readFileSync(callsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, 2, 'resume attempt blocked then fresh read-only retry');
  assert.ok(calls[0].args.includes('--resume'), 'first attempt tried the parent session');
  assert.ok(!calls[1].args.includes('--resume'), 'second attempt uses a fresh session');
  assert.ok(calls[1].args.includes('--permission-mode') && calls[1].args.includes('plan'), 'fresh retry stays read-only');
  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /改用只读新会话重试/);
  assert.match(log, /Side question 回答/);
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

test('task manager: different sessions and workspaces run concurrently, same session/workspace stays serial', async () => {
  const root = tempDir('fb-tm-lanes-');
  const wsA = path.join(root, 'ws-a');
  const wsB = path.join(root, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const events: Array<{ kind: string; task: Task }> = [];
  const manager = new TaskManager({
    dataDir: path.join(root, 'data'),
    getSettings: () => makeSettings({ agent: 'custom', maxConcurrentTasks: 3 }),
    getWorkspaces: () => [
      { name: 'ws-a', path: wsA },
      { name: 'ws-b', path: wsB },
    ],
    log: () => undefined,
  });
  manager.on('task', (task: Task, kind: string) => events.push({ kind, task }));
  cleanups.push(() => manager.dispose());

  const longA = manager.enqueue({ prompt: 'LONG a', source: 'feishu', chatId: 'oc_a', scopeId: 'oc_a', workspacePath: wsA });
  const sameSessionA = manager.enqueue({
    prompt: 'same session a',
    source: 'feishu',
    chatId: 'oc_a',
    scopeId: 'oc_a',
    workspacePath: wsA,
  });
  const otherChatSameWs = manager.enqueue({
    prompt: 'other chat same workspace',
    source: 'feishu',
    chatId: 'oc_b',
    scopeId: 'oc_b',
    workspacePath: wsA,
  });
  const otherWs = manager.enqueue({
    prompt: 'other session b',
    source: 'feishu',
    chatId: 'oc_b',
    scopeId: 'oc_b',
    workspacePath: wsB,
  });

  await waitFor(
    () => manager.getTask(longA.id)?.status === 'running' && manager.getTask(otherWs.id)?.status === 'running',
    5000,
    'parallel tasks running',
  );
  assert.equal(manager.getTask(sameSessionA.id)?.status, 'queued', 'same session waits');
  assert.equal(manager.getTask(otherChatSameWs.id)?.status, 'queued', 'same workspace waits');
  await waitFor(() => manager.getTask(otherWs.id)?.status === 'succeeded', 8000, 'other workspace finished');
  assert.equal(manager.getTask(sameSessionA.id)?.status, 'queued');
  assert.equal(manager.getTask(otherChatSameWs.id)?.status, 'queued');

  manager.stop(longA.id);
  await waitFor(() => manager.getTask(longA.id)?.status === 'stopped', 8000, 'long task stopped');
  // Only one of the two ws-a tasks may run at a time; both eventually finish without overlap.
  await waitFor(
    () => [sameSessionA, otherChatSameWs].every((t) => manager.getTask(t.id)?.status === 'succeeded'),
    12000,
    'remaining ws-a tasks finished',
  );
  const doneTasks = [sameSessionA, otherChatSameWs].map((t) => manager.getTask(t.id)!);
  const [firstDone, secondDone] =
    (doneTasks[0].startedAt ?? 0) <= (doneTasks[1].startedAt ?? 0) ? doneTasks : [doneTasks[1], doneTasks[0]];
  assert.ok((secondDone.startedAt ?? 0) >= (firstDone.endedAt ?? 0), 'same-workspace tasks do not overlap');
  assert.ok(events.filter((e) => e.kind === 'finished').length >= 4);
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
    extraWorkspaces?: Array<{ name: string; path: string; virtual?: boolean }>;
    deliverClaudeChat?: (request: QuotedDeliveryRequest) => Promise<QuotedDeliveryResult>;
    quotaProvider?: () => Promise<{ data?: any; error?: string; now?: number }>;
    sessionTitleProvider?: (input: { sessionId: string; workspace?: string; agent?: string }) => string | undefined;
    userHomeDir?: string;
    replyWatchPollMs?: number;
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
    userHomeDir: extra.userHomeDir ?? home,
    getSettings: () => settings,
    getWorkspaces: () => workspaces,
    log: () => undefined,
    transcribeAudio: extra.transcribeAudio,
    quotaProvider: extra.quotaProvider,
    sessionTitleProvider: extra.sessionTitleProvider,
    deliverClaudeChat: extra.deliverClaudeChat,
    replyWatchPollMs: extra.replyWatchPollMs,
  });
  cleanups.push(() => bridge.dispose());
  await bridge.start();
  const mock = bridge.transport as MockTransport;
  assert.ok(mock instanceof MockTransport);
  return { bridge, mock, home, ws, settings, workspaces };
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

test('bridge: in-flight completion delivery keeps status busy for idle hot restart guard', async () => {
  const { bridge, mock } = await startBridge();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const origPatchCard = mock.patchCard.bind(mock);
  mock.patchCard = async (messageId: string, card: object) => {
    if (cardText(card).includes('结果：hello busy 完成')) await gate;
    return origPatchCard(messageId, card);
  };
  await mock.injectMessage(incoming('hello busy'));
  await waitFor(() => bridge.tasks.tasks[0]?.status === 'succeeded', 10000, 'task succeeded');
  const busyCounts = bridge.getStatus().counts as { running: number; queued: number; pending: number };
  assert.ok(busyCounts.pending >= 1, `expected pending delivery >= 1, got ${busyCounts.pending}`);
  assert.ok(busyCounts.running >= 1, 'in-flight delivery must count as running for the hot restart guard');
  release();
  await waitFor(() => {
    const counts = bridge.getStatus().counts as { running: number; queued: number; pending: number };
    return counts.pending === 0 && counts.running === 0;
  }, 8000, 'delivery finished');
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

  const notify = await runCli(['notify', '测试提醒', '部署已完成', '--level', 'success', '--task-summary', '上线新版本']);
  assert.equal(notify.code, 0, notify.stderr);
  assert.match(notify.stdout, /已发送到飞书/);
  const notifyCard = cardText(mock.lastRecord()!.card);
  assert.match(notifyCard, /测试提醒/);
  assert.match(notifyCard, /部署已完成/);
  assert.match(notifyCard, /\*\*任务概述\*\*：上线新版本/);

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
  assert.equal(first.sessionMode, 'new');
  assert.equal(first.result, '结果：first question 完成');
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.messageId === first.cardMessageId && cardText(r.card).includes('**会话**：🆕 新建会话'),
      ),
    3000,
    'first task card says new session',
  );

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
  assert.equal(second.sessionMode, 'resume');
  assert.equal(second.resumedSessionId, first.sessionId);
  assert.match(second.result ?? '', /续接/);
  assert.match(second.result ?? '', new RegExp(first.sessionId!.slice(0, 16)));
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.messageId === second.cardMessageId && cardText(r.card).includes('**会话**：♻️ 续接会话'),
      ),
    3000,
    'second task card says resumed session',
  );

  // A different Feishu chat has its own fresh session.
  await mock.injectMessage(incoming('other chat question', { chatId: 'oc_other_chat' }));
  await waitFor(() => bridge.tasks.tasks.some((t) => t.prompt === 'other chat question'), 5000, 'task3 enqueued');
  const other = await waitTask(bridge.tasks.tasks.find((t) => t.prompt === 'other chat question')!.id, 'task3');
  assert.equal(other.status, 'succeeded');
  assert.ok(other.sessionId && other.sessionId !== first.sessionId);
  assert.equal(other.sessionMode, 'new');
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

test('session titles: resolves Claude ai-title (latest), first-prompt fallback, Codex thread_name and Antigravity title', () => {
  const home = tempDir('fb-title-home-');
  const ws = tempDir('fb-title-ws-');
  const projectsRoot = path.join(home, '.claude', 'projects');
  const projectDir = claudeProjectDir(ws, projectsRoot);
  fs.mkdirSync(projectDir, { recursive: true });
  const claudeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const transcript = path.join(projectDir, `${claudeId}.jsonl`);
  fs.writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我把飞书消息加上主标题' } }),
      JSON.stringify({ type: 'ai-title', aiTitle: '旧标题', sessionId: claudeId }),
      JSON.stringify({ type: 'ai-title', aiTitle: '会话消息主标题', sessionId: claudeId }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '好的' }] } }),
    ].join('\n') + '\n',
  );
  assert.equal(
    resolveSessionTitle({ sessionId: claudeId, workspace: ws, agent: 'claude', projectsRoot, homeDir: home }),
    '会话消息主标题',
  );
  // Workspace mismatch still finds the transcript under projectsRoot.
  assert.equal(
    resolveSessionTitle({ sessionId: claudeId, workspace: '/some/other/cwd', agent: 'claude', projectsRoot, homeDir: home }),
    '会话消息主标题',
  );

  // No ai-title yet -> fall back to the first real user prompt.
  const claudeNoTitle = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  fs.writeFileSync(
    path.join(projectDir, `${claudeNoTitle}.jsonl`),
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '<ide_opened_file>x</ide_opened_file>' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: '排查登录超时' } }),
    ].join('\n') + '\n',
  );
  assert.equal(
    resolveSessionTitle({ sessionId: claudeNoTitle, workspace: ws, agent: 'claude', projectsRoot, homeDir: home }),
    '排查登录超时',
  );

  // Codex thread_name from session_index.jsonl.
  const codexRoot = path.join(home, '.codex');
  fs.mkdirSync(codexRoot, { recursive: true });
  const codexId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  fs.writeFileSync(
    path.join(codexRoot, 'session_index.jsonl'),
    JSON.stringify({ id: codexId, thread_name: '审查自研闭环剩余问题', updated_at: '2026-12-27T07:05:55Z' }) + '\n',
  );
  assert.equal(
    resolveSessionTitle({ sessionId: codexId, workspace: ws, agent: 'codex', codexRoot, homeDir: home }),
    '审查自研闭环剩余问题',
  );

  // Antigravity annotation pbtxt title.
  const agRoot = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(path.join(agRoot, 'annotations'), { recursive: true });
  const agId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  fs.writeFileSync(
    path.join(agRoot, 'annotations', `${agId}.pbtxt`),
    'title:"初始化 Antigravity 会话"  plan_execute:true\n',
  );
  assert.equal(
    resolveSessionTitle({ sessionId: agId, workspace: ws, agent: 'antigravity', antigravityRoots: [agRoot], homeDir: home }),
    '初始化 Antigravity 会话',
  );
  // Unknown session -> undefined, cards stay unchanged.
  assert.equal(resolveSessionTitle({ sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', homeDir: home }), undefined);
});

test('cards: session main title is shown in the header and before session/task lines', () => {
  const task = {
    id: 7,
    prompt: '修复飞书卡片标题',
    workspace: '/tmp/demo',
    workspaceName: 'demo',
    agent: 'claude',
    status: 'succeeded',
    createdAt: Date.now() - 2000,
    startedAt: Date.now() - 1500,
    endedAt: Date.now(),
    result: '完成',
    logFile: '/tmp/demo.log',
    source: 'feishu',
    sessionId: '12345678-1234-1234-1234-1234567890ab',
    sessionMode: 'new',
  } as any;
  const card = taskCard(task, { sessionTitle: '会话消息主标题' });
  assert.match((card as any).header.title.content, /^【会话消息主标题】✅/);
  assert.match(cardText(card), /\*\*主标题\*\*：会话消息主标题\n+\*\*会话\*\*/);

  const log = taskCard(task, { logView: true, logText: 'line', sessionTitle: '会话消息主标题' });
  assert.match((log as any).header.title.content, /^【会话消息主标题】📜/);
  assert.match(cardText(log), /\*\*主标题\*\*：会话消息主标题\n+\*\*会话\*\*/);

  const notify = notifyCard({
    title: 'Claude Code 完成 · demo',
    body: '**来源**：VS Code\n\n**会话**：`12345678`\n\n**任务概述**：修复标题\n\n完成',
    level: 'success',
    taskSummary: '修复标题',
    sessionId: '12345678-1234-1234-1234-1234567890ab',
    sessionTitle: '会话消息主标题',
  });
  assert.match((notify as any).header.title.content, /^【会话消息主标题】✅ Claude Code 完成/);
  const notifyText = cardText(notify);
  assert.match(notifyText, /^【会话消息主标题】/);
  assert.match(notifyText, /\*\*主标题\*\*：会话消息主标题\n\n\*\*来源\*\*/);
  assert.equal((notifyText.match(/\*\*主标题\*\*/g) ?? []).length, 1);

  // Body already carrying a main-title line is not duplicated.
  const already = notifyCard({
    title: '已有主标题',
    body: '**主标题**：已有的标题\n\n**任务概述**：任务\n\n结果',
    sessionId: '12345678',
    sessionTitle: '会话消息主标题',
  });
  assert.equal((cardText(already).match(/\*\*主标题\*\*/g) ?? []).length, 1);
  assert.doesNotMatch(cardText(already), /\*\*主标题\*\*：会话消息主标题/);

  const ask = askCard({
    id: 'ask_1',
    question: '是否继续？',
    options: [{ id: 'a', label: '继续' }, { id: 'b', label: '停止' }],
    status: 'pending',
    sessionId: '12345678-1234-1234-1234-1234567890ab',
    sessionTitle: '会话消息主标题',
  });
  assert.match((ask as any).header.title.content, /^【会话消息主标题】❓/);
  assert.match(cardText(ask), /\*\*主标题\*\*：会话消息主标题\n+\*\*会话\*\*/);

  const text = textCard('💻 已投递到 VS Code Claude 聊天', '正文', 'green', '会话消息主标题');
  assert.match((text as any).header.title.content, /^【会话消息主标题】💻/);
  assert.match(cardText(text), /\*\*主标题\*\*：会话消息主标题\n\n正文/);
});

test('bridge: task and notify cards use the session main title resolved from the agent session', async () => {
  const { bridge, mock, ws } = await startBridge(
    { agent: 'claude' },
    {
      sessionTitleProvider: ({ sessionId }) =>
        sessionId.includes('sess-') || sessionId.includes('task-title') ? '飞书卡片主标题' : undefined,
    },
  );
  const notify = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: '**来源**：VS Code\n\n**任务概述**：修复标题\n\n完成',
    level: 'success',
    workspace: ws,
    agent: 'claude',
    sessionId: 'task-title-1234',
    taskSummary: '修复标题',
  });
  const notifyCardData = mock.records.find((r) => r.messageId === notify.messageId)!.card as any;
  assert.match(notifyCardData.header.title.content, /^【飞书卡片主标题】✅ Claude Code 完成/);
  const notifyBody = cardText(notifyCardData);
  assert.match(notifyBody, /\*\*主标题\*\*：飞书卡片主标题/);
  assert.ok(notifyBody.indexOf('**主标题**') < notifyBody.indexOf('**任务概述**'));

  const task = bridge.dispatchLocalTask('带主标题的任务', { workspace: ws, source: 'vscode', agent: 'claude' } as any);
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 10000, 'titled task finished');
  const fresh = bridge.tasks.getTask(task.id)!;
  const taskRecord = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'patch' && cardText(r.card).includes('带主标题的任务'));
  assert.ok(taskRecord, 'final task card patch');
  const taskCardData = taskRecord!.card as any;
  assert.match(taskCardData.header.title.content, /^【飞书卡片主标题】/);
  assert.match(cardText(taskCardData), /\*\*主标题\*\*：飞书卡片主标题\n+\*\*会话\*\*/);
  assert.ok(fresh.sessionId);
  await bridge.dispose();
});

test('voice command normalization maps short spoken commands and passes tasks through', () => {
  assert.equal(normalizeVoiceCommand('切换到 codex'), '/agent codex');
  assert.equal(normalizeVoiceCommand('换成 claude'), '/agent claude');
  assert.equal(normalizeVoiceCommand('用 codex cli'), '/agent codex');
  assert.equal(normalizeVoiceCommand('切换到 antigravity'), '/agent antigravity');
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
  assert.equal(normalizeVoiceCommand('重试'), '/retry');
  assert.equal(normalizeVoiceCommand('日志'), '/log');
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
  assert.match(cardText(panel), /antigravity/);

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

  // Antigravity is selectable from the panel too.
  const agResp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'agent', value: 'antigravity', scopeId: 'oc_chat' },
  });
  assert.equal(agResp.toast?.type, 'success');
  assert.match(String(agResp.toast?.content), /antigravity/);
  assert.match(cardText(agResp.card!.data), /✅ antigravity/);
  assert.equal(bridge.chatAgent.get('oc_chat'), 'antigravity');
  await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'agent', value: 'codex', scopeId: 'oc_chat' },
  });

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

test('bridge: each notification group only receives its /ws workspace (all agents/tasks); switching ws changes scope', async () => {
  const binDir = tempDir('fb-bin-');
  const codexShim = path.join(binDir, 'codex');
  fs.writeFileSync(
    codexShim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"\n`,
    'utf8',
  );
  fs.chmodSync(codexShim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const wsAlpha = tempDir('fb-alpha-');
  const wsBeta = tempDir('fb-beta-');
  const { bridge, mock, home, ws } = await startBridge(
    { allowGroupChats: true },
    { extraWorkspaces: [{ name: 'alpha', path: wsAlpha }, { name: 'beta', path: wsBeta }] },
  );
  const groupA = { chatId: 'oc_group_a', chatType: 'group', mentionedBot: true };
  const groupB = { chatId: 'oc_group_b', chatType: 'group', mentionedBot: true };
  // /notify on binds the group's current workspace; later /ws switches its notification scope.
  await mock.injectMessage(incoming('/notify on', groupA));
  await mock.injectMessage(incoming('/notify on', groupB));
  await waitFor(
    () => mock.records.filter((r) => cardText(r.card).includes('已开启本群通知')).length >= 2,
    3000,
    'notify on both groups',
  );
  await mock.injectMessage(incoming('/ws beta', groupA));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'group A -> beta');
  assert.match(cardText(mock.lastRecord()!.card), /只接收 \*\*beta\*\* 工作区/);
  await mock.injectMessage(incoming('/agent claude', groupB));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换 Agent'), 3000, 'group B agent claude');
  // groupA is bound to beta; groupB stays on the default demo workspace.

  const sendsSince = (from: number) =>
    mock.records
      .slice(from)
      .filter((r) => r.kind === 'send')
      .map((r) => `${r.target?.receiveIdType}:${r.target?.receiveId}`)
      .sort();

  // Notification for beta goes only to group A (never group B / private).
  let before = mock.records.length;
  let result = await bridge.notify({ title: 'note beta', body: 'x', workspace: wsBeta });
  assert.ok(result.messageId);
  assert.deepEqual(sendsSince(before), ['chat_id:oc_group_a']);

  // Notification for demo workspace goes only to group B.
  before = mock.records.length;
  result = await bridge.notify({ title: 'note demo', body: 'x', workspace: ws });
  assert.ok(result.messageId);
  assert.deepEqual(sendsSince(before), ['chat_id:oc_group_b']);

  // Notification for a workspace no group is bound to is skipped entirely.
  before = mock.records.length;
  result = await bridge.notify({ title: 'note alpha', body: 'x', workspace: wsAlpha });
  assert.equal(result.skipped, true);
  assert.deepEqual(sendsSince(before), []);

  // Local tasks are mirrored only to the group bound to their workspace (any agent).
  before = mock.records.length;
  const betaTask = bridge.dispatchLocalTask('beta local task', { workspace: wsBeta, source: 'vscode', agent: 'codex' });
  await waitFor(() => bridge.tasks.getTask(betaTask.id)?.status === 'succeeded', 10000, 'beta local task');
  const betaSends = mock.records
    .slice(before)
    .filter((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${betaTask.id}`))
    .map((r) => r.target?.receiveId);
  assert.deepEqual(betaSends, ['oc_group_a']);
  // Its updates patch only the card in group A.
  assert.ok(
    mock.records.some((r) => r.kind === 'patch' && cardText(r.card).includes('beta local task')),
  );

  before = mock.records.length;
  const demoTask = bridge.dispatchLocalTask('demo local task', { workspace: ws, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(demoTask.id)?.status === 'succeeded', 10000, 'demo local task');
  const demoSends = mock.records
    .slice(before)
    .filter((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${demoTask.id}`))
    .map((r) => r.target?.receiveId);
  assert.deepEqual(demoSends, ['oc_group_b']);

  // Chat workspace/agent prefs persist and are restored by a fresh Bridge.
  const prefs = JSON.parse(fs.readFileSync(path.join(home, 'data', 'chat-prefs.json'), 'utf8')) as any;
  assert.equal(prefs.oc_group_a.workspacePath, wsBeta);
  assert.equal(prefs.oc_group_b.workspacePath, ws);
  assert.equal(prefs.oc_group_b.agent, 'claude');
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
  assert.equal(b2.resolveChatWorkspace('oc_group_a')?.path, wsBeta);
  assert.equal(b2.resolveChatWorkspace('oc_group_b')?.path, ws);
  assert.equal(b2.currentAgent('oc_group_b'), 'claude');
  await bridge.dispose();
});

test('bridge: quoting a task card routes follow-up and controls to that task context without switching chat/agent', async () => {
  const binDir = tempDir('fb-bin-');
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"\n`, 'utf8');
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const wsBeta = tempDir('fb-beta-');
  const { bridge, mock } = await startBridge(
    { allowGroupChats: true, requireMentionInGroup: true, agent: 'claude' },
    { extraWorkspaces: [{ name: 'beta', path: wsBeta }] },
  );
  const groupA = { chatId: 'oc_group_a', chatType: 'group', mentionedBot: true };
  const groupB = { chatId: 'oc_group_b', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/notify on', groupA));
  await mock.injectMessage(incoming('/notify on', groupB));
  await waitFor(
    () => mock.records.filter((r) => cardText(r.card).includes('已开启本群通知')).length >= 2,
    3000,
    'notify on both',
  );
  // Both groups are on beta (so group B receives mirrored beta cards); group B uses a different agent.
  await mock.injectMessage(incoming('/ws beta', groupA));
  await mock.injectMessage(incoming('/ws beta', groupB));
  await mock.injectMessage(incoming('/agent custom', groupB));
  await waitFor(
    () => cardText(mock.lastRecord()!.card).includes('已切换 Agent'),
    3000,
    'group B workspace beta + agent custom',
  );
  assert.equal(bridge.resolveChatWorkspace('oc_group_b')?.path, wsBeta);

  // Task 1 is created in group A (beta + claude).
  const msgA = incoming('base task', groupA);
  await mock.injectMessage(msgA);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'base task' && t.status === 'succeeded'),
    10000,
    'base task done',
  );
  const task1 = bridge.tasks.tasks.find((t) => t.prompt === 'base task')!;
  assert.equal(task1.workspace, wsBeta);
  assert.equal(task1.agent, 'claude');
  assert.ok(task1.sessionId);
  assert.ok((task1.cardMessageIds ?? []).length >= 2, 'origin reply card + mirror cards');

  // Group B received a mirrored status card; quote it FROM group B (no @mention).
  const mirrorB = mock.records.find(
    (r) =>
      r.kind === 'send' &&
      r.target?.receiveId === 'oc_group_b' &&
      cardText(r.card).includes(`任务 #${task1.id}`) &&
      r.messageId !== msgA.messageId,
  );
  assert.ok(mirrorB, 'task card mirrored into group B');
  const mirrorId = mirrorB!.messageId;

  // Follow-up text quoting the mirror card: uses task1's workspace/agent/scope/session and routes to group A.
  const followMsg = {
    ...incoming('继续补充：加上日志', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: mirrorId,
  };
  await mock.injectMessage(followMsg);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '继续补充：加上日志' && t.status === 'succeeded'),
    10000,
    'quoted follow-up done',
  );
  const task2 = bridge.tasks.tasks.find((t) => t.prompt === '继续补充：加上日志')!;
  assert.equal(task2.workspace, wsBeta, 'follow-up uses quoted task workspace');
  assert.equal(task2.agent, 'claude', 'follow-up uses quoted task agent, not group B agent');
  assert.equal(task2.scopeId, task1.scopeId, 'follow-up keeps quoted session scope');
  assert.equal(task2.chatId, 'oc_group_a', 'follow-up is routed to the corresponding chat');
  assert.equal(task2.sessionId, task1.sessionId, 'follow-up resumes quoted task session');
  assert.equal(task2.sessionMode, 'resume');
  assert.equal(task2.resumedSessionId, task1.sessionId);
  assert.match(task2.result ?? '', /续接/);
  assert.ok(
    mock.records.some(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveId === 'oc_group_a' &&
        cardText(r.card).includes('继续补充：加上日志') &&
        cardText(r.card).includes('**会话**：♻️ 续接会话'),
    ),
    'follow-up card says it resumed the quoted session',
  );
  // Origin chat A gets a top-level follow-up card in the corresponding chat.
  assert.ok(
    mock.records.some(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveId === 'oc_group_a' &&
        cardText(r.card).includes('继续补充：加上日志'),
    ),
    'follow-up card sent to corresponding chat',
  );
  // Group B also sees the follow-up status via mirror.
  assert.ok(
    mock.records.some(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveId === 'oc_group_b' &&
        cardText(r.card).includes('继续补充：加上日志'),
    ),
    'follow-up card mirrored into group B',
  );

  // Quoted /log targets the quoted task (not latest) and replies in the current group.
  const logMsg = {
    ...incoming('/log', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: mirrorId,
  };
  await mock.injectMessage(logMsg);
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.kind === 'reply' && r.replyTo === logMsg.messageId && cardText(r.card).includes('base task'),
      ),
    3000,
    'quoted /log reply',
  );

  // Quoted /retry (no task id) re-runs the quoted task in its context.
  const countBeforeRetry = bridge.tasks.tasks.length;
  const retryMsg = {
    ...incoming('/retry', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: mirrorId,
  };
  await mock.injectMessage(retryMsg);
  await waitFor(
    () => bridge.tasks.tasks.length === countBeforeRetry + 1 && bridge.tasks.tasks[countBeforeRetry].status === 'succeeded',
    10000,
    'quoted /retry done',
  );
  const retryTask = bridge.tasks.tasks[countBeforeRetry];
  assert.equal(retryTask.prompt, 'base task');
  assert.equal(retryTask.workspace, wsBeta);
  assert.equal(retryTask.agent, 'claude');
  assert.equal(retryTask.sessionId, task1.sessionId);
  assert.match(retryTask.result ?? '', /续接/);

  // Quoted /stop controls only the quoted running task.
  const longTask = bridge.dispatchLocalTask('LONG quoted stop', { workspace: wsBeta, agent: 'claude', source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(longTask.id)?.status === 'running', 5000, 'long task running');
  const longCard = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${longTask.id}`));
  assert.ok(longCard, 'long task card sent');
  await waitFor(
    () => bridge.tasks.getTask(longTask.id)?.cardMessageIds?.includes(longCard!.messageId) ?? false,
    3000,
    'long task card ids stored',
  );
  const stopMsg = {
    ...incoming('停止', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: longCard!.messageId,
  };
  await mock.injectMessage(stopMsg);
  await waitFor(() => bridge.tasks.getTask(longTask.id)?.status === 'stopped', 5000, 'quoted task stopped');
  assert.equal(bridge.tasks.getTask(task1.id)?.status, 'succeeded', 'other task untouched by quoted /stop');

  // After switching group B to another workspace, quoting beta task cards is rejected with a /ws hint.
  await mock.injectMessage(incoming('/ws demo', groupB));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'group B -> demo');
  const taskCountBefore = bridge.tasks.tasks.length;
  const mismatchMsg = {
    ...incoming('cross workspace follow-up', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: mirrorId,
  };
  await mock.injectMessage(mismatchMsg);
  await waitFor(
    () =>
      mock.records.some(
        (r) =>
          r.kind === 'reply' &&
          r.replyTo === mismatchMsg.messageId &&
          cardText(r.card).includes('工作区不匹配') &&
          cardText(r.card).includes('/ws beta'),
      ),
    3000,
    'cross-workspace quote blocked',
  );
  const logMismatch = {
    ...incoming('/log', { chatId: 'oc_group_b', chatType: 'group', mentionedBot: false }),
    quotedMessageId: mirrorId,
  };
  await mock.injectMessage(logMismatch);
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.kind === 'reply' && r.replyTo === logMismatch.messageId && cardText(r.card).includes('工作区不匹配'),
      ),
    3000,
    'cross-workspace /log blocked',
  );
  assert.equal(bridge.tasks.tasks.length, taskCountBefore, 'blocked cross-workspace quotes create no tasks');
  await bridge.dispose();
});

test('bridge: quoting a local task card continues it in the same workspace/agent/session and replies in current chat', async () => {
  const wsBeta = tempDir('fb-beta-');
  const { bridge, mock } = await startBridge(
    { allowGroupChats: true, requireMentionInGroup: true, customArgs: [fakeAgent, '--resume', '{sessionId}', '{prompt}'] },
    { extraWorkspaces: [{ name: 'beta', path: wsBeta }] },
  );
  const group = { chatId: 'oc_group', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/ws beta', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'group -> beta');
  await mock.injectMessage(incoming('/notify on', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已开启本群通知'), 3000, 'notify on');

  const local = bridge.dispatchLocalTask('local base', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(local.id)?.status === 'succeeded', 10000, 'local base done');
  assert.equal(local.workspace, wsBeta);
  assert.equal(local.agent, 'custom');
  assert.ok(local.sessionId);
  const card = mock.records.find(
    (r) => r.kind === 'send' && r.target?.receiveId === 'oc_group' && cardText(r.card).includes(`任务 #${local.id}`),
  );
  assert.ok(card, 'local task card sent to group');

  const followMsg = {
    ...incoming('local followup', { chatId: 'oc_group', chatType: 'group', mentionedBot: false }),
    quotedMessageId: card!.messageId,
  };
  await mock.injectMessage(followMsg);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'local followup' && t.status === 'succeeded'),
    10000,
    'local followup done',
  );
  const follow = bridge.tasks.tasks.find((t) => t.prompt === 'local followup')!;
  assert.equal(follow.workspace, wsBeta);
  assert.equal(follow.agent, 'custom');
  assert.equal(follow.chatId, 'oc_group');
  assert.equal(follow.sessionId, local.sessionId);
  assert.match(follow.result ?? '', /续接/);
  assert.ok(
    mock.records.some(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveId === 'oc_group' &&
        cardText(r.card).includes('local followup'),
    ),
    'local follow-up card appears in the current chat',
  );
  await bridge.dispose();
});

test('bridge: terminal-cli virtual workspace selection persists by key and follows latest terminal directory', async () => {
  const termDir1 = tempDir('fb-term1-');
  const termDir2 = tempDir('fb-term2-');
  const { bridge, mock, home, workspaces } = await startBridge(
    { allowGroupChats: true },
    { extraWorkspaces: [{ name: 'terminal-cli', path: termDir1, virtual: true }] },
  );
  // /ws terminal-cli selects the virtual workspace (stored as a stable key, not a path).
  await mock.injectMessage(incoming('/ws terminal-cli'));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws terminal-cli reply');
  assert.match(cardText(mock.lastRecord()!.card), /terminal-cli/);
  const prefs = JSON.parse(fs.readFileSync(path.join(home, 'data', 'chat-prefs.json'), 'utf8')) as any;
  assert.equal(prefs.oc_chat.workspacePath, '@terminal-cli');
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.name, 'terminal-cli');
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.path, termDir1);

  // When the latest terminal cwd changes, the same binding follows it.
  workspaces[1].path = termDir2;
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.path, termDir2);

  // Tasks sent in this chat run locally in terminal-cli with the latest directory.
  await mock.injectMessage(incoming('terminal cli task'));
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'terminal cli task' && t.status === 'succeeded'),
    10000,
    'terminal-cli task done',
  );
  const task = bridge.tasks.tasks.find((t) => t.prompt === 'terminal cli task')!;
  assert.equal(task.workspaceName, 'terminal-cli');
  assert.equal(task.workspace, termDir2);
  assert.equal(task.windowId, undefined);
  assert.equal(task.agent, 'custom');

  // Panel button for terminal-cli uses the stable key and shows the virtual workspace.
  await mock.injectMessage(incoming('/ws demo'));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'back to demo');
  await mock.injectMessage(incoming('/panel'));
  assert.match(cardText(mock.lastRecord()!.card), /terminal-cli/);
  const resp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'workspace', value: '@terminal-cli', scopeId: 'oc_chat' },
  });
  assert.equal(resp.toast?.type, 'success');
  const prefs2 = JSON.parse(fs.readFileSync(path.join(home, 'data', 'chat-prefs.json'), 'utf8')) as any;
  assert.equal(prefs2.oc_chat.workspacePath, '@terminal-cli');
  await bridge.dispose();
});

test('bridge: notify cards always show a task overview line and include taskSummary in the title', async () => {
  const { bridge, mock } = await startBridge();
  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: '**来源**：VS Code',
    taskSummary: '帮我排查登录超时问题',
    sessionId: '8f365d4b-83bc-4745-be0d-5fc659a9492d',
  });
  assert.ok(sent.messageId);
  const rec = mock.records.find((r) => r.messageId === sent.messageId)!;
  const text = cardText(rec.card);
  assert.match(text, /\*\*会话\*\*：`8f365d4b-83bc-4745-be0d-5fc659a9492d`\n+\*\*任务概述\*\*：帮我排查登录超时问题/);
  assert.match(text, /\*\*任务概述\*\*：帮我排查登录超时问题/);
  assert.match(
    (rec.card as any).header.title.content,
    /· 会话 8f365d4b · 帮我排查登录超时问题/,
  );

  // Fallback: notify without taskSummary still includes a task overview taken from the title.
  const sent2 = await bridge.notify({ title: '手动提醒', body: '正文内容' });
  const text2 = cardText(mock.records.find((r) => r.messageId === sent2.messageId)!.card);
  assert.match(text2, /\*\*任务概述\*\*：手动提醒/);
  assert.match(text2, /正文内容/);

  // Body already carrying the overview line is not duplicated.
  const sent3 = await bridge.notify({
    title: '已有概述',
    body: '**来源**：终端\n\n**任务概述**：正文里的任务\n\n结果',
    taskSummary: '正文里的任务',
  });
  const text3 = cardText(mock.records.find((r) => r.messageId === sent3.messageId)!.card);
  assert.equal((text3.match(/\*\*任务概述\*\*/g) ?? []).length, 1);

  // Body already carrying the session line is not duplicated either.
  const sent4 = await bridge.notify({
    title: '已有会话',
    body: '**来源**：终端\n\n**会话**：`sess-body`\n\n**任务概述**：正文里的任务\n\n结果',
    taskSummary: '正文里的任务',
    sessionId: 'sess-body',
  });
  const text4 = cardText(mock.records.find((r) => r.messageId === sent4.messageId)!.card);
  assert.equal((text4.match(/\*\*会话\*\*/g) ?? []).length, 1);
  await bridge.dispose();
});

test('extra workspaces: loads fixed virtual directories, skips missing/duplicate/terminal-cli entries', () => {
  const home = tempDir('fb-extra-home-');
  const brain = tempDir('fb-extra-brain-');
  const bridge = tempDir('fb-extra-bridge-');
  const dup = path.join(home, 'data', 'extra-workspaces.json');
  fs.mkdirSync(path.dirname(dup), { recursive: true });
  const missing = path.join(home, 'missing-dir');
  fs.writeFileSync(
    dup,
    JSON.stringify([
      { name: 'allen-agent-brain', path: brain },
      bridge,
      { name: 'dup-again', path: brain },
      { name: 'terminal-cli', path: missing },
      { name: 'gone', path: missing },
      { name: 'bad', path: path.join(home, 'extra-workspaces.json') },
    ]),
    'utf8',
  );
  const list = loadExtraWorkspaces(home);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { name: 'allen-agent-brain', path: path.resolve(brain), virtual: true });
  assert.deepEqual(list[1], { name: path.basename(bridge), path: path.resolve(bridge), virtual: true });
  // Missing / malformed file just yields an empty list.
  assert.deepEqual(loadExtraWorkspaces(tempDir('fb-no-extra-')), []);
});

test('bridge: fixed extra virtual workspace is selectable, runs locally and keeps terminal-cli key separate', async () => {
  const brainDir = tempDir('fb-extra-brain-');
  const termDir = tempDir('fb-extra-term-');
  const { bridge, mock, home } = await startBridge(
    { allowGroupChats: true },
    {
      extraWorkspaces: [
        { name: 'allen-agent-brain', path: brainDir, virtual: true },
        { name: 'terminal-cli', path: termDir, virtual: true },
      ],
    },
  );
  await mock.injectMessage(incoming('/panel'));
  const panelText = cardText(mock.lastRecord()!.card);
  assert.match(panelText, /allen-agent-brain/);
  const resp = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'workspace', value: brainDir, scopeId: 'oc_chat' },
  });
  assert.equal(resp.toast?.type, 'success');
  const prefs = JSON.parse(fs.readFileSync(path.join(home, 'data', 'chat-prefs.json'), 'utf8')) as any;
  assert.equal(prefs.oc_chat.workspacePath, brainDir);
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.name, 'allen-agent-brain');

  await mock.injectMessage(incoming('/ws allen-agent-brain'));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws extra virtual');
  await mock.injectMessage(incoming('梳理任务概述逻辑'));
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '梳理任务概述逻辑' && t.status === 'succeeded'),
    10000,
    'extra virtual workspace task done',
  );
  const task = bridge.tasks.tasks.find((t) => t.prompt === '梳理任务概述逻辑')!;
  assert.equal(task.workspace, brainDir);
  assert.equal(task.workspaceName, 'allen-agent-brain');
  assert.equal(task.windowId, undefined);
  const finalCard = mock.records.filter((r) => r.messageId === task.cardMessageId).at(-1)!;
  assert.match(cardText(finalCard.card), /\*\*任务概述\*\*：梳理任务概述逻辑/);
  assert.match((finalCard.card as any).header.title.content, /· 会话 [^ ·]+ · 梳理任务概述逻辑/);
  const order = (finalCard.card as any).elements[0].content as string;
  assert.ok(order.indexOf('**会话**：') >= 0 && order.indexOf('**会话**：') < order.indexOf('**任务概述**：'));

  // terminal-cli still resolves through its stable key even when an extra virtual workspace precedes it.
  await mock.injectMessage(incoming('/ws terminal-cli'));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws terminal-cli');
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.name, 'terminal-cli');
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.path, termDir);
  const resp2 = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    chatId: 'oc_chat',
    value: { act: 'panel', kind: 'workspace', value: '@terminal-cli', scopeId: 'oc_chat' },
  });
  assert.equal(resp2.toast?.type, 'success');
  assert.equal(bridge.resolveChatWorkspace('oc_chat')?.name, 'terminal-cli');
  await bridge.dispose();
});

test('bridge: quoted VS Code Claude notification is delivered into the VS Code chat UI', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'panel-input' };
      },
    },
  );
  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'sess-vscode-123',
    agent: 'claude',
    source: 'vscode',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('帮我看下这个报错'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Claude 聊天')),
    5000,
    'VS Code delivery ack',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes('VS Code Claude 聊天界面')),
    'ack mentions the VS Code Claude chat UI (not a terminal)',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some(
        (r) =>
          r.kind === 'reply' &&
          cardText(r.card).includes('♻️ 续接会话') &&
          cardText(r.card).includes('未新建会话'),
      ),
    'ack says the quoted follow-up resumed the existing session',
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    workspace: ws,
    sessionId: 'sess-vscode-123',
    prompt: '帮我看下这个报错',
    agent: 'claude',
    source: 'vscode',
  });
  assert.equal(bridge.tasks.tasks.length, 0, 'delivered message must not create a headless task');
  await bridge.dispose();
});

test('replyWatcher: incremental JSONL reading and Claude/Codex assistant text extraction', () => {
  const dir = tempDir('fb-reply-watch-');
  const file = path.join(dir, 'session.jsonl');
  const oldLine = JSON.stringify({
    type: 'assistant',
    uuid: 'old-1',
    timestamp: '2026-12-28T00:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '旧的回复' }] },
  });
  fs.writeFileSync(file, `${oldLine}\n`);
  const baseline = fs.statSync(file).size;
  assert.equal(readNewTranscriptItems(file, baseline).items.length, 0);

  const a1 = JSON.stringify({
    type: 'assistant',
    uuid: 'a-1',
    timestamp: '2026-12-28T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '第一段中间回复' }] },
  });
  const a2 = JSON.stringify({
    type: 'assistant',
    uuid: 'a-2',
    timestamp: '2026-12-28T10:01:00.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '第二段中间回复' }] },
  });
  const partial = '{"type":"assistant","uuid":"a-3"';
  fs.appendFileSync(file, `${a1}\n${a2}\n${partial}`);
  const chunk1 = readNewTranscriptItems(file, baseline);
  assert.deepEqual(
    extractClaudeAssistantTexts(chunk1.items).map((item) => item.text),
    ['第一段中间回复', '第二段中间回复'],
  );
  assert.equal(readNewTranscriptItems(file, chunk1.nextOffset).items.length, 0, 'partial line waits for completion');

  fs.appendFileSync(
    file,
    ',"timestamp":"2026-12-28T10:02:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"第三段"}]}}\n',
  );
  const chunk2 = readNewTranscriptItems(file, chunk1.nextOffset);
  assert.deepEqual(extractClaudeAssistantTexts(chunk2.items).map((item) => item.text), ['第三段']);

  // Older transcript records are skipped when a late-resolved transcript is scanned from the start.
  assert.deepEqual(
    extractClaudeAssistantTexts(
      [
        JSON.parse(oldLine),
        JSON.parse(a1),
      ],
      Date.parse('2026-12-28T09:59:00.000Z'),
    ).map((item) => item.text),
    ['第一段中间回复'],
  );

  const codexItems = [
    {
      timestamp: '2026-12-28T10:00:00.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex 中间回复' }] },
    },
  ];
  assert.deepEqual(extractCodexAssistantTexts(codexItems).map((item) => item.text), ['Codex 中间回复']);
});

test('bridge: quoted VS Code Claude turn pushes intermediate replies to Feishu and stops on completion', async () => {
  const userHome = tempDir('fb-userhome-reply-');
  const sessionId = 'a1ef6d56-b583-4dfa-81a9-f5ca3b662f76';
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      userHomeDir: userHome,
      replyWatchPollMs: 40,
      deliverClaudeChat: async () => ({ ok: true, mode: 'panel-input' }),
    },
  );
  const projectDir = claudeProjectDir(ws, path.join(userHome, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    transcript,
    JSON.stringify({
      type: 'assistant',
      uuid: 'old-msg',
      timestamp: '2026-12-28T09:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '这条旧回复不应推送' }] },
    }) + '\n',
  );

  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId,
    agent: 'claude',
    source: 'vscode',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('现在进度怎么样？'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Claude 聊天')),
    5000,
    'delivery ack',
  );

  const appendAssistant = (uuid: string, text: string, timestamp: string) => {
    fs.appendFileSync(
      transcript,
      JSON.stringify({
        type: 'assistant',
        uuid,
        timestamp,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      }) + '\n',
    );
  };
  appendAssistant('a-1', '还差最后 3 轮，正在跑 cross-19', '2026-12-28T10:00:00.000Z');
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('Claude Code 中间回复') && cardText(r.card).includes('还差最后 3 轮')),
    5000,
    'first intermediate reply pushed',
  );
  const allText = mock.records.slice(before).map((r) => cardText(r.card)).join('\n');
  assert.doesNotMatch(allText, /这条旧回复不应推送/);

  appendAssistant('a-2', 'cross-19 已完成，开始 cross-20', '2026-12-28T10:05:00.000Z');
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('cross-19 已完成')),
    5000,
    'second intermediate reply pushed',
  );
  const secondReplyRecord = mock.records
    .slice(before)
    .find((r) => r.kind === 'reply' && cardText(r.card).includes('cross-19 已完成'))!;
  assert.ok(secondReplyRecord);

  // The Stop hook final summary equals the last intermediate reply: patch that card instead of
  // sending a duplicate, and stop watching the transcript.
  const countBeforeStop = mock.records.length;
  const stopped = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body:
      `**来源**：VS Code\n\n**工作区**：\`${ws}\`\n\n**会话**：\`${sessionId}\`\n\n` +
      '**任务概述**：现在进度怎么样？\n\ncross-19 已完成，开始 cross-20',
    level: 'success',
    workspace: ws,
    sessionId,
    agent: 'claude',
    source: 'vscode',
    taskSummary: '现在进度怎么样？',
    turnKey: `claude|${sessionId}|u-final`,
  });
  assert.equal(stopped.updated, true);
  const afterStop = mock.records.slice(countBeforeStop);
  assert.ok(
    afterStop.some((r) => r.kind === 'patch' && r.messageId === secondReplyRecord.messageId && cardText(r.card).includes('完成')),
    'final completion patches the last intermediate card in place',
  );
  assert.ok(
    !afterStop.some((r) => r.kind === 'send' && cardText(r.card).includes('cross-19 已完成')),
    'no duplicate completion message for the same assistant text',
  );

  appendAssistant('a-3', 'turn 结束后不应再推送', '2026-12-28T10:06:00.000Z');
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.ok(
    !mock.records.slice(countBeforeStop).some((r) => cardText(r.card).includes('turn 结束后不应再推送')),
    'watcher stopped after Stop hook notification',
  );
  await bridge.dispose();
});

test('bridge: slow Feishu send and repeated transcript text never double-push intermediate replies', async () => {
  const userHome = tempDir('fb-userhome-dedupe-');
  const sessionId = 'b2ef6d56-b583-4dfa-81a9-f5ca3b662f77';
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      userHomeDir: userHome,
      replyWatchPollMs: 25,
      deliverClaudeChat: async () => ({ ok: true, mode: 'panel-input' }),
    },
  );
  const projectDir = claudeProjectDir(ws, path.join(userHome, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, '');

  const originalReplyCard = mock.replyCard.bind(mock);
  mock.replyCard = async (messageId, card, opts) => {
    await new Promise((resolve) => setTimeout(resolve, 140));
    return originalReplyCard(messageId, card, opts);
  };

  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId,
    agent: 'claude',
    source: 'vscode',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('进展呢？'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Claude 聊天')),
    5000,
    'delivery ack',
  );

  const append = (uuid: string, text: string) =>
    fs.appendFileSync(
      transcript,
      JSON.stringify({
        type: 'assistant',
        uuid,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      }) + '\n',
    );
  const replyText = '慢发送期间不应重复推送';
  append('slow-1', replyText);
  // Several 25ms poll ticks elapse while the 140ms Feishu send is in flight.
  await waitFor(
    () => mock.records.slice(before).filter((r) => r.kind === 'reply' && cardText(r.card).includes(replyText)).length >= 1,
    5000,
    'slow intermediate reply',
  );
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(
    mock.records.slice(before).filter((r) => r.kind === 'reply' && cardText(r.card).includes(replyText)).length,
    1,
    'overlapping poll ticks must not send the same reply twice',
  );

  // Same text repeated with a different transcript key is deduped by content too.
  append('slow-2', replyText);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    mock.records.slice(before).filter((r) => r.kind === 'reply' && cardText(r.card).includes(replyText)).length,
    1,
    'identical assistant text within the dedupe window is only pushed once',
  );
  await bridge.dispose();
});

test('bridge: VS Code delivery failure falls back to a headless quoted follow-up task', async () => {
  const { bridge, mock, ws } = await startBridge(
    {},
    { deliverClaudeChat: async () => ({ ok: false, error: 'Claude Code 扩展不可用' }) },
  );
  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'sess-vscode-fail',
    agent: 'claude',
    source: 'vscode',
  });
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续排查'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('VS Code 聊天投递失败，改走后台任务')),
    5000,
    'delivery failure note',
  );
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '继续排查' && t.status === 'succeeded'),
    10000,
    'fallback headless task done',
  );
  await bridge.dispose();
});

test('bridge: quoted terminal Claude card is delivered into the running terminal session', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'terminal-input' };
      },
    },
  );
  const sent = await bridge.notify({
    title: 'Claude Code 完成（终端） · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'sess-terminal-claude',
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('看下刚那个报错'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到终端会话')),
    5000,
    'terminal Claude delivery ack',
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    workspace: ws,
    sessionId: 'sess-terminal-claude',
    prompt: '看下刚那个报错',
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes('正在运行的终端 Claude Code 会话')),
    'ack mentions direct terminal input',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some(
        (r) =>
          r.kind === 'reply' &&
          cardText(r.card).includes('♻️ 续接会话') &&
          cardText(r.card).includes('未新建会话'),
      ),
    'ack says the terminal session was resumed',
  );
  assert.equal(bridge.tasks.tasks.length, 0, 'delivered message must not create a headless task');
  await bridge.dispose();
});

test('bridge: quoted VS Code Codex card is delivered to the VS Code Codex chat and old mislabeled cards self-correct', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, home, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'terminal-input' };
      },
    },
  );
  const sessionId = '01a2b4fc-188a-7cd0-9d21-9f5bb4c13184';
  const codexDay = path.join(home, '.codex', 'sessions', '2026', '12', '26');
  fs.mkdirSync(codexDay, { recursive: true });
  fs.writeFileSync(
    path.join(codexDay, `rollout-2026-12-26T16-52-29-${sessionId}.jsonl`),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'session_meta',
      payload: { id: sessionId, session_id: sessionId, cwd: ws, originator: 'codex_vscode', source: 'vscode' },
    }) + '\n',
  );
  // Older hook recorded this VS Code Codex card as source=terminal.
  const sent = await bridge.notify({
    title: `Codex 完成（终端） · demo · 会话 ${sessionId.slice(0, 8)}`,
    body: 'ok',
    workspace: ws,
    sessionId,
    agent: 'codex',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续这个'), quotedMessageId: sent.messageId });
  await waitFor(() => calls.length === 1, 5000, 'VS Code Codex delivery');
  // Transport still uses source=terminal so older extension builds hit `codex queue --thread`.
  assert.deepEqual(calls[0], {
    workspace: ws,
    sessionId,
    prompt: '继续这个',
    agent: 'codex',
    source: 'terminal',
  });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Codex 聊天')),
    5000,
    'VS Code Codex delivery ack',
  );
  const ack = mock.records
    .slice(before)
    .filter((r) => r.kind === 'reply')
    .map((r) => cardText(r.card))
    .join('\n');
  assert.match(ack, /VS Code Codex 聊天/);
  assert.doesNotMatch(ack, /终端会话/);
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'data', 'quoted-contexts.json'), 'utf8')) as any;
  assert.equal(stored[sent.messageId].source, 'vscode');
  assert.equal(bridge.tasks.tasks.length, 0, 'delivered message must not create a headless task');
  await bridge.dispose();
});

test('bridge: quoting a delivery confirmation card continues the same session instead of the chat default', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'panel-input' };
      },
    },
  );
  const sessionId = '01a2bcb2-21c7-7691-9ca6-a6cf62efb6e2';
  const sent = await bridge.notify({
    title: 'Codex 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId,
    agent: 'codex',
    source: 'vscode',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('跑完了么'), quotedMessageId: sent.messageId });
  await waitFor(() => calls.length === 1, 5000, 'first delivery');
  const ack = mock.records
    .slice(before)
    .find((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Codex 聊天'));
  assert.ok(ack?.messageId, 'delivery ack message id captured');

  // Quoting the "已投递到…" confirmation card must keep continuing that same Codex session,
  // not fall back to the chat's default agent / old remembered session.
  await mock.injectMessage({ ...incoming('继续这个'), quotedMessageId: ack!.messageId });
  await waitFor(() => calls.length === 2, 5000, 'second delivery via ack quote');
  assert.equal(calls[1].agent, 'codex');
  assert.equal(calls[1].sessionId, sessionId);
  assert.equal(calls[1].prompt, '继续这个');
  assert.equal(bridge.tasks.tasks.length, 0, 'quoting the ack card must not create a headless task');
  await bridge.dispose();
});

test('bridge: quoted terminal Codex card opens a resumed Codex terminal', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'terminal-opened' };
      },
    },
  );
  const sent = await bridge.notify({
    title: 'Codex 完成（终端） · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'thread-codex-123',
    agent: 'codex',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续这个线程'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到终端会话')),
    5000,
    'terminal Codex delivery ack',
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    workspace: ws,
    sessionId: 'thread-codex-123',
    prompt: '继续这个线程',
    agent: 'codex',
    source: 'terminal',
  });
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes('恢复 Codex 会话')),
    'ack mentions resumed Codex session',
  );
  assert.equal(bridge.tasks.tasks.length, 0);
  await bridge.dispose();
});

test('bridge: terminal delivery failure falls back to a headless quoted follow-up task', async () => {
  const { bridge, mock, ws } = await startBridge(
    {},
    { deliverClaudeChat: async () => ({ ok: false, error: '找不到对应终端' }) },
  );
  const sent = await bridge.notify({
    title: 'Claude Code 完成（终端） · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'sess-terminal-fail',
    agent: 'claude',
    source: 'terminal',
  });
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续排查'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('终端会话投递失败，改走后台任务')),
    5000,
    'terminal delivery failure note',
  );
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '继续排查' && t.status === 'succeeded'),
    10000,
    'terminal fallback headless task done',
  );
  await bridge.dispose();
});

test('bridge: quoting a terminal/chat completion card continues its session in terminal-cli', async () => {
  const binDir = tempDir('fb-bin-');
  const shim = path.join(binDir, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgent)} "$@"\n`, 'utf8');
  fs.chmodSync(shim, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const termDir = tempDir('fb-term-');
  const { bridge, mock, home } = await startBridge(
    { allowGroupChats: true, requireMentionInGroup: true, agent: 'claude' },
    { extraWorkspaces: [{ name: 'terminal-cli', path: termDir, virtual: true }] },
  );
  const group = { chatId: 'oc_group', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/ws terminal-cli', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'group -> terminal-cli');
  await mock.injectMessage(incoming('/notify on', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已开启本群通知'), 3000, 'notify on');

  // Terminal hook calls notify with session_id + cwd (source=terminal).
  const sent = await bridge.notify({
    title: 'Claude Code 完成（终端） · term',
    body: '**来源**：终端\n\nsummary',
    level: 'success',
    workspace: termDir,
    sessionId: 'ext-sess-123',
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  // Terminal cwd recorded for the virtual terminal-cli workspace.
  const termFile = JSON.parse(fs.readFileSync(path.join(home, 'data', 'terminal-workspace.json'), 'utf8')) as any;
  assert.equal(termFile.workspace, termDir);
  // Quoted context persisted.
  const ctxFile = JSON.parse(fs.readFileSync(path.join(home, 'data', 'quoted-contexts.json'), 'utf8')) as any;
  assert.equal(ctxFile[sent.messageId!].sessionId, 'ext-sess-123');

  // Quoting the card (without @mention) + text continues the session via terminal-cli.
  const quoteMsg = {
    ...incoming('继续终端会话', { chatId: 'oc_group', chatType: 'group', mentionedBot: false }),
    quotedMessageId: sent.messageId,
  };
  await mock.injectMessage(quoteMsg);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '继续终端会话' && t.status === 'succeeded'),
    10000,
    'terminal quoted follow-up done',
  );
  const task = bridge.tasks.tasks.find((t) => t.prompt === '继续终端会话')!;
  assert.equal(task.workspace, termDir);
  assert.equal(task.workspaceName, 'terminal-cli');
  assert.equal(task.agent, 'claude');
  assert.equal(task.sessionId, 'ext-sess-123');
  assert.match(task.result ?? '', /续接 ext-sess-123/);
  assert.equal(task.chatId, 'oc_group');
  assert.ok(
    mock.records.some(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveId === 'oc_group' &&
        cardText(r.card).includes('继续终端会话'),
    ),
    'quoted terminal follow-up card appears in the current chat',
  );

  // Quoted /status shows the terminal context; /stop explains it is not a bridge-managed task.
  const statusMsg = {
    ...incoming('/status', { chatId: 'oc_group', chatType: 'group', mentionedBot: false }),
    quotedMessageId: sent.messageId,
  };
  await mock.injectMessage(statusMsg);
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.kind === 'reply' && r.replyTo === statusMsg.messageId && cardText(r.card).includes('ext-sess-123'),
      ),
    3000,
    'quoted terminal /status',
  );
  const stopMsg = {
    ...incoming('/stop', { chatId: 'oc_group', chatType: 'group', mentionedBot: false }),
    quotedMessageId: sent.messageId,
  };
  await mock.injectMessage(stopMsg);
  await waitFor(
    () =>
      mock.records.some(
        (r) => r.kind === 'reply' && r.replyTo === stopMsg.messageId && cardText(r.card).includes('无法直接停止'),
      ),
    3000,
    'quoted terminal /stop hint',
  );
  await bridge.dispose();
});

test('terminal hook scripts: Claude terminal/vscode payloads, bridge-task skip, and Codex notify', () => {
  const claudeHook = path.join(here, '..', 'scripts', 'feishu-stop-notify.py');
  const codexHook = path.join(here, '..', 'scripts', 'feishu-codex-notify.py');
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, FEISHU_HOOK_DRY_RUN: '1' };
  delete baseEnv.FEISHU_BRIDGE_TASK_ID;
  const run = (script: string, args: string[], input: string | undefined, env: Record<string, string>) =>
    execFileSync('python3', [script, ...args], {
      input,
      env: { ...baseEnv, ...env },
      encoding: 'utf8',
    });
  const projectDir = tempDir('fb-hook-');
  const claudeTranscript = path.join(projectDir, 'claude-transcript.jsonl');
  fs.writeFileSync(
    claudeTranscript,
    JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我修复飞书通知' } }) + '\n' +
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '已修复' }] } }) + '\n' +
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } }) + '\n' +
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'irrelevant' }] } }) + '\n',
    'utf8',
  );

  const claudeTerminal = JSON.parse(
    run(claudeHook, [], JSON.stringify({ cwd: projectDir, session_id: 'sess-term', transcript_path: claudeTranscript }), {
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    }),
  );
  assert.equal(claudeTerminal.source, 'terminal');
  assert.equal(claudeTerminal.agent, 'claude');
  assert.equal(claudeTerminal.sessionId, 'sess-term');
  assert.equal(claudeTerminal.workspace, projectDir);
  assert.equal(claudeTerminal.taskSummary, '帮我修复飞书通知');
  assert.match(claudeTerminal.body, /\*\*会话\*\*：`sess-term`\n+\*\*任务概述\*\*：帮我修复飞书通知/);
  assert.match(claudeTerminal.body, /\*\*任务概述\*\*：帮我修复飞书通知/);
  assert.match(claudeTerminal.title, /终端/);
  assert.match(claudeTerminal.title, /会话 sess-ter/);

  const claudeVscode = JSON.parse(
    run(claudeHook, [], JSON.stringify({ cwd: projectDir, session_id: 'sess-vs', transcript_path: '' }), {
      CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
    }),
  );
  assert.equal(claudeVscode.source, 'vscode');
  assert.equal(claudeVscode.sessionId, 'sess-vs');
  assert.equal(claudeVscode.taskSummary, '（未读取到任务内容）');

  const skipped = run(claudeHook, [], JSON.stringify({ cwd: projectDir, session_id: 'sess-task' }), {
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    FEISHU_BRIDGE_TASK_ID: '12',
  });
  assert.equal(skipped.trim(), '');

  const codex = JSON.parse(
    run(
      codexHook,
      [
        JSON.stringify({
          type: 'agent-turn-complete',
          'thread-id': 'tid-term',
          cwd: projectDir,
          'last-assistant-message': 'done',
          'input-messages': ['上一轮', '检查部署脚本'],
        }),
      ],
      undefined,
      {},
    ),
  );
  assert.equal(codex.source, 'terminal');
  assert.equal(codex.agent, 'codex');
  assert.equal(codex.sessionId, 'tid-term');
  assert.equal(codex.workspace, projectDir);
  assert.equal(codex.taskSummary, '检查部署脚本');
  assert.match(codex.body, /\*\*会话\*\*：`tid-term`\n+\*\*任务概述\*\*：检查部署脚本/);
  assert.match(codex.body, /\*\*任务概述\*\*：检查部署脚本/);
  assert.match(codex.title, /Codex 完成/);
  assert.match(codex.title, /会话 tid-term/);
});

test('sanitizeFeishuMarkdown: flexible table formats (one-dash separator, no-header grid, blockquote, truncated rows)', () => {
  assert.equal(sanitizeFeishuMarkdown('| A | B |\n| - | - |\n| 1 | 2 |'), '- **A**：1 · **B**：2\n');
  assert.equal(
    sanitizeFeishuMarkdown('| A | B |\n| 1 | 2 |\n| 3 | 4 |'),
    '- **A**：1 · **B**：2\n- **A**：3 · **B**：4\n',
  );
  assert.equal(
    sanitizeFeishuMarkdown('> | 位置 | 内容 |\n> | --- | --- |\n> | a | b |\n> | c | d |'),
    '- **位置**：a · **内容**：b\n- **位置**：c · **内容**：d\n',
  );
  // A table cut off by truncation (no header/separator) still renders as readable bullets.
  assert.equal(sanitizeFeishuMarkdown('| A | B |\n| 1 | 2 |\n| 3 | 4 |'), '- **A**：1 · **B**：2\n- **A**：3 · **B**：4\n');
  // Normal prose with a pipe is left alone.
  assert.equal(sanitizeFeishuMarkdown('a | b just text'), 'a | b just text');
});

test('feishuMarkdownElements: GFM tables become native card table components with scroll/freeze settings', () => {
  const elements = feishuMarkdownElements(
    [
      '## 结果对比',
      '',
      '正文开头',
      '',
      '| 算法 | 耗时 | 说明 |',
      '| --- | ---: | --- |',
      '| A* | 12ms | **最优** $E = mc^2$ |',
      '| RRT | 30ms | 采样 \\| 备选 |',
      '| 第三行 | 40ms | 末尾 |',
      '',
      '正文结尾',
    ].join('\n'),
  );
  assert.equal(elements.length, 3);
  assert.equal((elements[0] as any).tag, 'markdown');
  assert.match((elements[0] as any).content, /\*\*结果对比\*\*/);
  assert.match((elements[0] as any).content, /正文开头/);
  assert.doesNotMatch((elements[0] as any).content, /\| ---/);

  const table = elements[1] as any;
  assert.equal(table.tag, 'table');
  assert.equal(table.freeze_first_column, true);
  assert.equal(table.page_size, 3);
  assert.equal(table.columns.length, 3);
  assert.deepEqual(
    table.columns.map((c: any) => [c.name, c.display_name, c.data_type]),
    [
      ['c0', '算法', 'lark_md'],
      ['c1', '耗时', 'lark_md'],
      ['c2', '说明', 'lark_md'],
    ],
  );
  for (const col of table.columns) {
    const m = /^(\d+)px$/.exec(col.width);
    assert.ok(m, `width is px: ${col.width}`);
    const px = Number(m[1]);
    assert.ok(px >= 80 && px <= 600 && Number.isInteger(px));
  }
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0].c0, 'A*');
  assert.equal(table.rows[0].c2, '**最优** `E = mc^2`');
  assert.equal(table.rows[1].c2, '采样 | 备选');

  assert.equal((elements[2] as any).tag, 'markdown');
  assert.match((elements[2] as any).content, /正文结尾/);
});

test('feishuMarkdownElements: pipes inside inline code stay in one cell; stray truncated grid rows become bullets', () => {
  const elements = feishuMarkdownElements(['| 命令 | 说明 |', '| --- | --- |', '| `a|b` | 管道 |'].join('\n'));
  const table = elements.find((el: any) => el.tag === 'table') as any;
  assert.ok(table);
  assert.equal(table.columns.length, 2);
  assert.equal(table.rows[0].c0, '`a|b`');
  assert.equal(table.rows[0].c1, '管道');

  const stray = feishuMarkdownElements('| only | row |');
  assert.equal(stray.length, 1);
  assert.match((stray[0] as any).content, /- only · row/);
});

test('feishuMarkdownElements: wide tables get fixed px widths, frozen first column and a swipe/landscape hint', () => {
  const header = '| 模块 | 负责人 | 当前进度 | 风险等级 | 交付日期 | 备注说明 |';
  const sep = '| --- | --- | --- | --- | --- | --- |';
  const row =
    '| 飞书桥卡片表格渲染 | 张三 | 已完成原生 table 组件适配 | 低 | 2026-12-31 | 需要支持手机横向拖动查看 |';
  const elements = feishuMarkdownElements([header, sep, row].join('\n'));
  const table = elements.find((el: any) => el.tag === 'table') as any;
  assert.ok(table, 'table element rendered');
  assert.equal(table.columns.length, 6);
  assert.equal(table.freeze_first_column, true);
  const totalWidth = table.columns.reduce((sum: number, col: any) => sum + Number.parseInt(col.width, 10), 0);
  assert.ok(totalWidth > 480, `wide table total width ${totalWidth}`);
  const hint = elements.find((el: any) => el.tag === 'markdown' && /左右拖动/.test(el.content)) as any;
  assert.ok(hint, 'wide table shows swipe hint');
  assert.match(hint.content, /横屏/);
});

test('feishuMarkdownElements: fenced code tables stay untouched and >5 tables fall back to bullets', () => {
  const fenced = feishuMarkdownElements('```\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```');
  assert.equal(fenced.length, 1);
  assert.equal((fenced[0] as any).tag, 'markdown');
  assert.match((fenced[0] as any).content, /\| A \| B \|/);

  const parts: string[] = [];
  for (let n = 1; n <= 6; n += 1) {
    parts.push(`表 ${n}：`, '', '| A | B |', '| --- | --- |', `| ${n} | v${n} |`, '');
  }
  const elements = feishuMarkdownElements(parts.join('\n'));
  const tables = elements.filter((el: any) => el.tag === 'table');
  assert.equal(tables.length, 5);
  const markdown = elements
    .filter((el: any) => el.tag === 'markdown')
    .map((el: any) => el.content)
    .join('\n');
  assert.match(markdown, /- \*\*A\*\*：6 · \*\*B\*\*：v6/);
});

test('feishuMarkdownElements: very long tables are row-capped with a visible note instead of blowing the card limit', () => {
  const rows = Array.from({ length: 400 }, (_v, i) => `| 第${i + 1}行 | ${'较长的单元格内容'.repeat(4)} | 说明 ${i + 1} |`);
  const elements = feishuMarkdownElements(['| 序号 | 内容 | 备注 |', '| --- | --- | --- |', ...rows].join('\n'));
  const table = elements.find((el: any) => el.tag === 'table') as any;
  assert.ok(table);
  assert.ok(table.rows.length >= 1 && table.rows.length < 400);
  assert.ok(table.page_size >= 1 && table.page_size <= 10);
  assert.ok(byteLength(JSON.stringify(table)) <= 12000, 'table JSON stays within card budget');
  const markdown = elements
    .filter((el: any) => el.tag === 'markdown')
    .map((el: any) => el.content)
    .join('\n');
  assert.match(markdown, /表格共 400 行，卡片展示前 \d+ 行/);
});

test('cards: taskCard / notifyCard / textCard render pipe tables as native table elements', () => {
  const md = ['| 项目 | 状态 |', '| --- | --- |', '| 表格渲染 | 已完成 |'].join('\n');
  const task = {
    id: 7,
    prompt: '对比结果',
    workspace: '/tmp/ws',
    workspaceName: 'ws',
    agent: 'claude',
    status: 'succeeded' as const,
    createdAt: Date.now() - 1000,
    startedAt: Date.now() - 900,
    endedAt: Date.now(),
    result: `## 结果\n\n${md}`,
    logFile: '/tmp/task.log',
    source: 'feishu' as const,
  };
  const taskElements = (taskCard(task) as any).elements;
  const taskTable = taskElements.find((el: any) => el.tag === 'table');
  assert.ok(taskTable, 'task card contains native table');
  assert.equal(taskTable.rows[0].c0, '表格渲染');
  const taskMarkdown = taskElements.filter((el: any) => el.tag === 'markdown').map((el: any) => el.content).join('\n');
  assert.doesNotMatch(taskMarkdown, /\*\*项目\*\*：表格渲染/);

  const notifyElements = (notifyCard({ title: '通知', body: md, level: 'info' }) as any).elements;
  assert.ok(notifyElements.some((el: any) => el.tag === 'table'));

  const textElements = (textCard('文本卡片', md) as any).elements;
  assert.ok(textElements.some((el: any) => el.tag === 'table'));
});

test('mobileLinks: rewrite loopback URLs using LAN host + port map, preserving markdown and unknown ports', () => {
  const cfg = { host: '192.168.1.5', ports: { '3978': 13978, '8080': 18080, '8787': 18787 } };
  assert.equal(
    rewriteLoopbackUrls(
      '打开 **http://127.0.0.1:3978/** 或 http://localhost:8080/a?b=1#c，以及 http://127.0.0.1:9999/keep 和 https://localhost:8787/x',
      cfg,
    ),
    '打开 **http://192.168.1.5:13978/** 或 http://192.168.1.5:18080/a?b=1#c，以及 http://127.0.0.1:9999/keep 和 https://192.168.1.5:18787/x',
  );
  assert.equal(rewriteLoopbackUrls('http://127.0.0.1:3978/x', null), 'http://127.0.0.1:3978/x');
});

test('mobileLinks: rewrites local file media links to the LAN file gateway with encoding and root checks', () => {
  const cfg = {
    host: '192.168.1.5',
    ports: { '3978': 13978 },
    files: {
      enabled: true,
      externalPort: 18793,
      prefix: '/_files/',
      roots: ['/srv/media/videos'],
    },
  };
  const input = [
    '- 成片：[film.mp4](file:///srv/media/videos/studio/项目 a/film.mp4)',
    '- 页面：http://127.0.0.1:3978/job?project=abc',
    '- 图：![shot](/srv/media/videos/studio/shots-4.jpg)',
    '- 源码：[x](file:///srv/media/other/secret.mjs)',
    '- 编码链接：[space](file:///srv/media/videos/with%20space/video.mp4)',
  ].join('\n');
  const out = rewriteLoopbackUrls(input, cfg as any);
  assert.match(
    out,
    /\[film\.mp4\]\(http:\/\/192\.168\.1\.5:18793\/_files\/studio\/%E9%A1%B9%E7%9B%AE%20a\/film\.mp4\)/,
  );
  assert.match(out, /http:\/\/192\.168\.1\.5:13978\/job\?project=abc/);
  assert.match(out, /!\[shot\]\(http:\/\/192\.168\.1\.5:18793\/_files\/studio\/shots-4\.jpg\)/);
  assert.ok(out.includes('[x](file:///srv/media/other/secret.mjs)'), 'paths outside allowed roots stay untouched');
  assert.match(
    out,
    /\[space\]\(http:\/\/192\.168\.1\.5:18793\/_files\/with%20space\/video\.mp4\)/,
  );
  // Disabled files config leaves file URLs unchanged (loopback links still rewrite).
  const disabled = rewriteLoopbackUrls(input, { ...cfg, files: { ...cfg.files, enabled: false } } as any);
  assert.ok(disabled.includes('file:///srv/media/videos/studio/项目 a/film.mp4'));
});

test('mobile file gateway: MP4 with non-AAC audio is remuxed to AAC for phone playback', async (t) => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('ffmpeg/ffprobe not available');
    return;
  }
  const dir = tempDir('fb-media-');
  const makeClip = (output: string, audioCodec: string, extra: string[]) =>
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=64x64:rate=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100',
        '-t',
        '0.4',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        audioCodec,
        ...extra,
        output,
      ],
      { stdio: 'ignore' },
    );
  const mp3Clip = path.join(dir, 'mp3-film.mp4');
  makeClip(mp3Clip, 'libmp3lame', ['-b:a', '96k']);
  const cacheDir = path.join(dir, 'media-cache');
  process.env.FEISHU_BRIDGE_MEDIA_CACHE = cacheDir;
  cleanups.push(() => {
    delete process.env.FEISHU_BRIDGE_MEDIA_CACHE;
  });
  const mod = await import('../scripts/mobile-lan-proxy.mjs');
  const served = await mod.ensureMobileCompatibleMp4(mp3Clip, fs.statSync(mp3Clip));
  assert.notEqual(served, mp3Clip, 'non-AAC MP4 is served from the remuxed cache');
  assert.ok(served.startsWith(cacheDir));
  assert.ok(fs.existsSync(served));
  const servedCodec = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', served],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(servedCodec, 'aac');
  // Already-AAC MP4 is served directly with no extra copy.
  const aacClip = path.join(dir, 'aac-film.mp4');
  makeClip(aacClip, 'aac', ['-b:a', '96k']);
  assert.equal(await mod.ensureMobileCompatibleMp4(aacClip, fs.statSync(aacClip)), aacClip);
});

test('bridge: mobile-lan.json rewrites loopback links in task cards and notify cards', async () => {
  const { bridge, mock, home } = await startBridge();
  fs.writeFileSync(
    path.join(home, 'data', 'mobile-lan.json'),
    JSON.stringify({ host: '192.168.1.5', ports: { '3978': 13978, '8080': 18080 } }),
    'utf8',
  );
  const task = bridge.dispatchLocalTask('访问 http://127.0.0.1:3978/demo 和 http://localhost:8080/x', {
    source: 'vscode',
  });
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 10000, 'url task done');
  const cardTexts = mock.records
    .filter((r) => r.card && JSON.stringify(r.card).includes('http'))
    .map((r) => JSON.stringify(r.card));
  const finalWithUrls = cardTexts.find(
    (t) => t.includes('**结果**') && t.includes('http://192.168.1.5:13978/demo'),
  );
  assert.ok(finalWithUrls, 'task card should contain LAN links');
  const resultPart = finalWithUrls.split('**结果**')[1] ?? '';
  assert.ok(resultPart.includes('http://192.168.1.5:18080/x'), 'second URL should be rewritten');
  assert.ok(!resultPart.includes('http://127.0.0.1:3978'), 'result section should not keep loopback URL');
  assert.ok(!resultPart.includes('http://localhost:8080'), 'result section should not keep localhost URL');
  const before = mock.records.length;
  await bridge.notify({ title: '网页', body: '打开 **http://127.0.0.1:3978/** 和 http://127.0.0.1:9000/none' });
  const notifyCardJson = JSON.stringify(
    mock.records.slice(before).find((r) => r.kind === 'send' && r.card && JSON.stringify(r.card).includes('打开')),
  );
  assert.ok(notifyCardJson.includes('http://192.168.1.5:13978/'));
  assert.ok(notifyCardJson.includes('http://127.0.0.1:9000/none'));
  await bridge.dispose();
});

test('bridge: group notifications default on (auto-subscribe) and /notify off/on opt out/in', async () => {
  const wsBeta = tempDir('fb-beta-');
  const { bridge, mock, home } = await startBridge(
    { allowGroupChats: true },
    { extraWorkspaces: [{ name: 'beta', path: wsBeta }] },
  );
  const group = { chatId: 'oc_default_on', chatType: 'group', mentionedBot: true };
  // Just switching workspace in a new group should auto-subscribe notifications (default on).
  await mock.injectMessage(incoming('/ws beta', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws beta');
  assert.match(cardText(mock.lastRecord()!.card), /本群已开启通知/);
  const targetsFile = () => JSON.parse(fs.readFileSync(path.join(home, 'data', 'notify-targets.json'), 'utf8')) as any[];
  assert.ok(targetsFile().some((t) => t.receiveId === 'oc_default_on'), 'group auto-subscribed');

  // Local task for beta is pushed to the group without any /notify on.
  let before = mock.records.length;
  const t1 = bridge.dispatchLocalTask('default notify task', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(t1.id)?.status === 'succeeded', 10000, 'task 1');
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_default_on' && cardText(r.card).includes(`任务 #${t1.id}`)),
    'task card sent to auto-subscribed group',
  );

  // /notify off opts out persistently; a later group message must not auto re-subscribe.
  await mock.injectMessage(incoming('/notify off', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已关闭本群通知'), 3000, '/notify off');
  const disabled = JSON.parse(fs.readFileSync(path.join(home, 'data', 'notify-disabled.json'), 'utf8')) as string[];
  assert.ok(disabled.includes('oc_default_on'));
  await mock.injectMessage(incoming('/ws beta', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws after off');
  assert.match(cardText(mock.lastRecord()!.card), /本群通知已关闭/);
  assert.ok(!targetsFile().some((t) => t.receiveId === 'oc_default_on'), 'still not subscribed after group message');
  before = mock.records.length;
  const t2 = bridge.dispatchLocalTask('disabled notify task', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(t2.id)?.status === 'succeeded', 10000, 'task 2');
  assert.ok(
    !mock.records
      .slice(before)
      .some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_default_on' && cardText(r.card).includes(`任务 #${t2.id}`)),
    'disabled group should not receive notifications',
  );

  // /notify on re-enables and removes the opt-out.
  await mock.injectMessage(incoming('/notify on', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已开启本群通知'), 3000, '/notify on');
  assert.ok(targetsFile().some((t) => t.receiveId === 'oc_default_on'));
  const disabled2 = JSON.parse(fs.readFileSync(path.join(home, 'data', 'notify-disabled.json'), 'utf8')) as string[];
  assert.ok(!disabled2.includes('oc_default_on'));
  before = mock.records.length;
  const t3 = bridge.dispatchLocalTask('re-enabled notify task', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(t3.id)?.status === 'succeeded', 10000, 'task 3');
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_default_on' && cardText(r.card).includes(`任务 #${t3.id}`)),
    'task card sent to re-enabled group',
  );
  await bridge.dispose();
});

test('bridge: a new message in the same workspace/session while running becomes a Side question', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  assert.equal(bridge.tasks.tasks.length, 1);

  const before = mock.records.length;
  await mock.injectMessage(incoming('low_speed-foot 是啥？'));
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'patch' &&
            cardText(r.card).includes('Side question 回答') &&
            cardText(r.card).includes('low_speed-foot 是啥？'),
        ),
    8000,
    'same-session message answered as side question',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes(`Side question · 任务 #${main.id} 继续运行`)),
    'side question ack reply',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'same-session message must not queue a new task');
  assert.equal(bridge.tasks.counts().queued, 0, 'same-session message must not queue behind the running task');
  assert.equal(bridge.tasks.getTask(main.id)?.status, 'running', 'main task keeps running');

  bridge.stopTask(main.id);
  await waitFor(() => bridge.tasks.getTask(main.id)?.status === 'stopped', 5000, 'main task stopped');
  await bridge.dispose();
});

test('bridge: a new message from another session/workspace keeps normal queue behavior', async () => {
  const wsBeta = tempDir('fb-other-ws-');
  const { bridge, mock } = await startBridge(
    { maxConcurrentTasks: 1 },
    { extraWorkspaces: [{ name: 'beta', path: wsBeta }] },
  );
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  const otherChat = { chatId: 'oc_other_chat', chatType: 'p2p' };
  await mock.injectMessage(incoming('/ws beta', otherChat));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws beta');
  const before = mock.records.length;
  await mock.injectMessage(incoming('另一个会话的新任务', otherChat));
  await waitFor(() => bridge.tasks.tasks.length === 2, 5000, 'other-session task enqueued');
  const follow = bridge.tasks.tasks[1];
  assert.equal(follow.prompt, '另一个会话的新任务');
  assert.equal(follow.workspace, wsBeta);
  assert.ok(['queued', 'running'].includes(follow.status), 'different workspace/session task goes through normal queue');
  assert.ok(
    !mock.records
      .slice(before)
      .some((r) => cardText(r.card).includes('Side question')),
    'different workspace/session must not become a side question',
  );
  bridge.stopTask(main.id);
  bridge.stopTask(follow.id);
  await waitFor(
    () => bridge.tasks.getTask(main.id)?.status === 'stopped' && bridge.tasks.getTask(follow.id)?.status === 'stopped',
    5000,
    'tasks stopped',
  );
  await bridge.dispose();
});

test('bridge: quoting the running task card with an ordinary message becomes a Side question', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  await waitFor(() => Boolean(bridge.tasks.getTask(main.id)?.cardMessageId), 3000, 'main task card');
  const cardId = bridge.tasks.getTask(main.id)!.cardMessageId!;

  const before = mock.records.length;
  await mock.injectMessage({
    ...incoming('现在合入 main 之前审查都是 codex 做么？'),
    quotedMessageId: cardId,
  });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'patch' &&
            cardText(r.card).includes('Side question 回答') &&
            cardText(r.card).includes('合入 main'),
        ),
    8000,
    'quoted running-task message answered as side question',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes(`Side question · 任务 #${main.id} 继续运行`)),
    'side question ack reply for quoted message',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'quoted running-task message must not create a new task/session');
  assert.equal(bridge.tasks.counts().queued, 0, 'quoted running-task message must not queue');
  assert.equal(bridge.tasks.getTask(main.id)?.status, 'running', 'main task keeps running');

  bridge.stopTask(main.id);
  await waitFor(() => bridge.tasks.getTask(main.id)?.status === 'stopped', 5000, 'main task stopped');
  await bridge.dispose();
});

test('bridge: quoting the running task card with 「进度播报」 becomes a Side question', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  await waitFor(() => Boolean(bridge.tasks.getTask(main.id)?.cardMessageId), 3000, 'main task card');
  const cardId = bridge.tasks.getTask(main.id)!.cardMessageId!;

  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('进度播报'), quotedMessageId: cardId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'patch' &&
            cardText(r.card).includes('Side question 回答') &&
            cardText(r.card).includes('进度播报'),
        ),
    8000,
    'quoted 「进度播报」 answered as side question',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'quoted 「进度播报」 must not create a new task');
  assert.equal(bridge.tasks.counts().queued, 0, 'quoted 「进度播报」 must not queue');

  const beforePlain = mock.records.length;
  await mock.injectMessage(incoming('播报一下当前进度'));
  await waitFor(
    () =>
      mock.records
        .slice(beforePlain)
        .some(
          (r) =>
            r.kind === 'patch' &&
            cardText(r.card).includes('Side question 回答') &&
            cardText(r.card).includes('播报一下当前进度'),
        ),
    8000,
    'plain progress broadcast request answered as side question',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'plain progress broadcast request must not queue');
  assert.equal(bridge.tasks.counts().queued, 0, 'plain progress broadcast request must not queue');

  bridge.stopTask(main.id);
  await waitFor(() => bridge.tasks.getTask(main.id)?.status === 'stopped', 5000, 'main task stopped');
  await bridge.dispose();
});

test('bridge: quoting a running task card with a change request queues a normal task', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  await waitFor(() => Boolean(bridge.tasks.getTask(main.id)?.cardMessageId), 3000, 'main task card');
  const cardId = bridge.tasks.getTask(main.id)!.cardMessageId!;

  const before = mock.records.length;
  await mock.injectMessage({
    ...incoming('帮我把 low_speed_foot 改成默认并提交'),
    quotedMessageId: cardId,
  });
  await waitFor(() => bridge.tasks.tasks.length === 2, 5000, 'quoted change task enqueued');
  const follow = bridge.tasks.tasks[1];
  assert.equal(follow.prompt, '帮我把 low_speed_foot 改成默认并提交');
  assert.equal(follow.workspace, main.workspace);
  assert.equal(follow.status, 'queued');
  assert.equal(follow.resumeSessionId, main.sessionId);
  assert.ok(
    !mock.records.slice(before).some((r) => cardText(r.card).includes('Side question')),
    'a change request must not become a read-only Side question',
  );
  bridge.stopTask(main.id);
  bridge.stopTask(follow.id);
  await waitFor(
    () => bridge.tasks.getTask(main.id)?.status === 'stopped' && bridge.tasks.getTask(follow.id)?.status === 'stopped',
    5000,
    'tasks stopped',
  );
  await bridge.dispose();
});

test('bridge: same-session change request while running queues a normal task, simple question stays Side question', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;

  const before = mock.records.length;
  await mock.injectMessage(incoming('把 motion_terrain 的 low_speed_foot 改成默认开启'));
  await waitFor(() => bridge.tasks.tasks.length === 2, 5000, 'change request task enqueued');
  const follow = bridge.tasks.tasks[1];
  assert.equal(follow.status, 'queued');
  assert.equal(follow.workspace, main.workspace);
  assert.ok(
    !mock.records.slice(before).some((r) => cardText(r.card).includes('Side question')),
    'change request must queue as a normal task',
  );

  const beforeQuestion = mock.records.length;
  await mock.injectMessage(incoming('现在进度怎么样？'));
  await waitFor(
    () =>
      mock.records
        .slice(beforeQuestion)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes(`Side question · 任务 #${main.id} 继续运行`)),
    5000,
    'simple question still becomes side question',
  );
  assert.equal(bridge.tasks.tasks.length, 2, 'simple question does not enqueue another task');
  bridge.stopTask(main.id);
  bridge.stopTask(follow.id);
  await waitFor(
    () => bridge.tasks.getTask(main.id)?.status === 'stopped' && bridge.tasks.getTask(follow.id)?.status === 'stopped',
    5000,
    'tasks stopped',
  );
  await bridge.dispose();
});

test('bridge: explicit /btw or btw triggers a side question without queueing', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  assert.equal(bridge.tasks.tasks.length, 1);

  let before = mock.records.length;
  await mock.injectMessage(incoming('/btw 现在做到哪一步了？'));
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'patch' && cardText(r.card).includes('Side question 回答') && cardText(r.card).includes('现在做到哪一步了？')),
    8000,
    'slash btw answer card',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes(`Side question · 任务 #${main.id} 继续运行`)),
    'side question ack reply',
  );

  before = mock.records.length;
  await mock.injectMessage(incoming('btw：还有别的风险吗？'));
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'patch' && cardText(r.card).includes('Side question 回答') && cardText(r.card).includes('还有别的风险吗？')),
    8000,
    'btw prefix answer card',
  );

  assert.equal(bridge.tasks.getTask(main.id)?.status, 'running', 'main task keeps running');
  assert.equal(bridge.tasks.tasks.length, 1, 'side question does not enqueue a task');
  assert.equal(bridge.tasks.counts().queued, 0, 'side question does not queue behind the main task');

  bridge.stopTask(main.id);
  await waitFor(() => bridge.tasks.getTask(main.id)?.status === 'stopped', 5000, 'main task stopped after check');
  await bridge.dispose();
});

test('bridge: progress question while a task is running becomes Side chat and returns progress to Feishu', async () => {
  const { bridge, mock } = await startBridge({ maxConcurrentTasks: 1 });
  await mock.injectMessage(incoming('LONG 后台任务'));
  await waitFor(() => bridge.tasks.latestTask()?.status === 'running', 5000, 'main task running');
  const main = bridge.tasks.latestTask()!;
  await waitFor(() => Boolean(bridge.tasks.getTask(main.id)?.progress), 5000, 'main task has progress');

  const before = mock.records.length;
  await mock.injectMessage(incoming('现在进度怎么样了？'));
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes(`Side question · 任务 #${main.id} 继续运行`)),
    5000,
    'progress inquiry ack',
  );
  const ack = mock.records
    .slice(before)
    .find((r) => r.kind === 'reply' && cardText(r.card).includes('Side question · 任务'))!;
  assert.match(cardText(ack.card), /当前进度/);
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'patch' &&
            cardText(r.card).includes('Side question 回答') &&
            cardText(r.card).includes('现在进度怎么样了？'),
        ),
    8000,
    'progress inquiry answer',
  );
  assert.equal(bridge.tasks.tasks.length, 1, 'progress inquiry must not enqueue a task');
  assert.equal(bridge.tasks.counts().queued, 0, 'progress inquiry must not queue');
  assert.equal(bridge.tasks.getTask(main.id)?.status, 'running', 'main task keeps running');

  bridge.stopTask(main.id);
  await waitFor(() => bridge.tasks.getTask(main.id)?.status === 'stopped', 5000, 'main task stopped');
  await bridge.dispose();
});

test('bridge: task completion patches the card and sends a fresh top-level alert', async () => {
  const wsBeta = tempDir('fb-finish-');
  const { bridge, mock, settings } = await startBridge(
    { allowGroupChats: true, notifyFinishMinSeconds: 0 },
    { extraWorkspaces: [{ name: 'beta', path: wsBeta }] },
  );
  const group = { chatId: 'oc_finish_alert', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/ws beta', group));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'ws beta');

  let before = mock.records.length;
  const t1 = bridge.dispatchLocalTask('check completion alert', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(t1.id)?.status === 'succeeded', 10000, 'task 1');
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'patch' && r.messageId === bridge.tasks.getTask(t1.id)?.cardMessageId),
    5000,
    'task card patched to final result',
  );
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'send' &&
            r.target?.receiveId === 'oc_finish_alert' &&
            cardText(r.card).includes(`任务 #${t1.id} 任务完成`),
        ),
    5000,
    'completion alert sent as a new top-level message',
  );
  const task1 = bridge.tasks.getTask(t1.id)!;
  assert.ok(task1.cardChatIds?.includes('oc_finish_alert'), 'card target chat recorded');

  settings.notifyFinishMinSeconds = 10;
  before = mock.records.length;
  const t2 = bridge.dispatchLocalTask('short task stays quiet', { workspace: wsBeta, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(t2.id)?.status === 'succeeded', 10000, 'task 2');
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(
    !mock.records
      .slice(before)
      .some((r) => r.kind === 'send' && cardText(r.card).includes(`任务 #${t2.id} 任务完成`)),
    'short task should not send a completion alert below the threshold',
  );
  await bridge.dispose();
});


test('terminalDelivery: session registry lookup, terminal process matching, and resume commands', () => {
  const dir = tempDir('fb-term-sessions-');
  const now = Date.now();
  fs.writeFileSync(
    path.join(dir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'sess-live', cwd: '/tmp/demo', kind: 'interactive', status: 'idle' }),
  );
  fs.writeFileSync(
    path.join(dir, '999999.json'),
    JSON.stringify({ pid: 999999, sessionId: 'sess-dead', cwd: '/tmp/demo', kind: 'interactive', status: 'idle' }),
  );
  fs.writeFileSync(
    path.join(dir, '999998.json'),
    JSON.stringify({ pid: 999998, sessionId: 'sess-other-cwd', cwd: '/tmp/other', kind: 'interactive', status: 'idle' }),
  );
  assert.equal(findClaudeSessionPid('sess-live', '/tmp/demo', { sessionsDir: dir }), process.pid);
  assert.equal(findClaudeSessionPid('sess-live', '/tmp/other', { sessionsDir: dir }), undefined);
  assert.equal(findClaudeSessionPid('sess-dead', '/tmp/demo', { sessionsDir: dir }), undefined);
  const rec = findClaudeSessionRecord('sess-live', '/tmp/demo', { sessionsDir: dir });
  assert.equal(rec?.status, 'idle');
  assert.equal(rec?.cwd, '/tmp/demo');

  // Synthetic /proc tree: shell 100 -> bash 110 -> claude 120; another terminal shell 200 -> node 210.
  const procRoot = tempDir('fb-proc-');
  for (const [pid, ppid] of [
    [100, 1],
    [110, 100],
    [120, 110],
    [200, 1],
    [210, 200],
  ]) {
    fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(procRoot, String(pid), 'stat'), `${pid} (claude) S ${ppid} 0 0
`);
  }
  const parents = readProcessParents(procRoot);
  assert.equal(matchTerminalIndex([200, 100], 120, parents), 1);
  assert.equal(matchTerminalIndex([undefined, 200], 120, parents), -1);
  assert.equal(matchTerminalIndex([], 120, parents), -1);

  assert.equal(normalizeTerminalPrompt('第一行\n第二行\r\n'), '第一行 第二行');
  assert.equal(quoteShellArg("it's", 'posix'), "'it'\\''s'");
  assert.equal(quoteShellArg("it's", 'powershell'), "'it''s'");
  assert.equal(
    buildResumeCommand('claude', 'sess-1', '帮我看下\n报错', '/bin/bash'),
    "claude --resume 'sess-1' '帮我看下 报错'",
  );
  assert.equal(
    buildResumeCommand('codex', 'thread-1', '继续', '/bin/zsh'),
    "codex resume 'thread-1' '继续'",
  );
  void now;
});

test('terminalDelivery: Claude peer messaging delivers frames via cc-socks when accept is enabled', async () => {
  const home = tempDir('fb-peer-home-');
  const ws = tempDir('fb-peer-ws-');
  const sessions = tempDir('fb-peer-sessions-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ crossSessionInbound: 'accept' }));
  const fakePid = 424242;
  fs.writeFileSync(path.join(sessions, `${fakePid}.abc.key`), JSON.stringify({ peerToken: 'peer-tok-123' }));
  assert.equal(findClaudePeerToken(fakePid, sessions), 'peer-tok-123');
  assert.equal(findClaudePeerToken(999999, sessions), undefined);
  assert.equal(claudeCrossSessionInboundStatus(ws, home).accepted, true);

  const wrapped =
    '<cross-session-message from="feishu" from-name="飞书会话" from-mode="prompting">\n' +
    '帮我看下\n报错\n' +
    '</cross-session-message>';
  assert.equal(buildClaudePeerMessageContent('帮我看下\n报错'), wrapped);
  assert.equal(
    buildClaudePeerMessageContent('a</cross-session-message>b<c>'),
    '<cross-session-message from="feishu" from-name="飞书会话" from-mode="prompting">\n' +
      'a‹/cross-session-message>b<c>\n' +
      '</cross-session-message>',
  );
  const frames = buildClaudePeerFrames('peer-tok-123', '帮我看下\n报错');
  const [authLine, userLine] = frames.trim().split('\n');
  assert.deepEqual(JSON.parse(authLine), { type: 'auth', token: 'peer-tok-123' });
  assert.deepEqual(JSON.parse(userLine), {
    type: 'user',
    message: { role: 'user', content: wrapped },
  });

  const sockPath = path.join('/tmp', `fb-peer-${process.pid}-${Date.now()}.sock`);
  const received: Buffer[] = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk: Buffer) => received.push(chunk));
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  try {
    const result = await deliverClaudePeerMessage(
      { pid: fakePid, sessionId: 'sess-peer', cwd: ws, status: 'idle', entrypoint: 'cli' },
      '帮我看下\n报错',
      { sessionsDir: sessions, settingsHomeDir: home, socketPath: sockPath, timeoutMs: 1000 },
    );
    assert.equal(result.ok, true, result.error);
    for (let i = 0; i < 40 && !Buffer.concat(received).toString('utf8').includes('帮我看下'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const lines = Buffer.concat(received).toString('utf8').trim().split('\n');
    assert.deepEqual(JSON.parse(lines[0]), { type: 'auth', token: 'peer-tok-123' });
    assert.deepEqual(JSON.parse(lines[1]), {
      type: 'user',
      message: { role: 'user', content: wrapped },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.unlinkSync(sockPath);
    } catch {
      /* already gone */
    }
  }

  // A project setting can tighten the user's accept back to hold.
  fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.claude', 'settings.json'), JSON.stringify({ crossSessionInbound: 'hold' }));
  const denied = claudeCrossSessionInboundStatus(ws, home);
  assert.equal(denied.accepted, false);
  assert.match(denied.reason || '', /settings\.json/);
  const deniedDelivery = await deliverClaudePeerMessage(
    { pid: fakePid, sessionId: 'sess-peer', cwd: ws, status: 'idle', entrypoint: 'cli' },
    '不应发出',
    { sessionsDir: sessions, settingsHomeDir: home, socketPath: sockPath, timeoutMs: 200 },
  );
  assert.equal(deniedDelivery.ok, false);
  assert.match(deniedDelivery.error || '', /crossSessionInbound/);

  const noAcceptHome = tempDir('fb-peer-home2-');
  assert.equal(claudeCrossSessionInboundStatus(tempDir('fb-peer-ws2-'), noAcceptHome).accepted, false);
});

test('terminalDelivery: Codex queue sends the prompt to an existing terminal thread', async () => {
  const binDir = tempDir('fb-codex-bin-');
  const log = path.join(binDir, 'args.bin');
  const okBin = path.join(binDir, 'codex-ok');
  fs.writeFileSync(
    okBin,
    `#!/bin/sh\n: > ${JSON.stringify(log)}\nfor a in "$@"; do printf '%s\\0' "$a" >> ${JSON.stringify(log)}; done\nexit 0\n`,
    'utf8',
  );
  fs.chmodSync(okBin, 0o755);
  const ok = await queueCodexSessionMessage('thread-123', '继续\n排查', { codexBin: okBin, cwd: binDir });
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(fs.readFileSync(log, 'utf8').split('\0').filter(Boolean), [
    'queue',
    '--thread',
    'thread-123',
    '--message',
    '继续\n排查',
  ]);

  const badBin = path.join(binDir, 'codex-bad');
  fs.writeFileSync(badBin, "#!/bin/sh\necho 'Error: thread not found' >&2\nexit 1\n", 'utf8');
  fs.chmodSync(badBin, 0o755);
  const failed = await queueCodexSessionMessage('thread-404', '继续', { codexBin: badBin, cwd: binDir });
  assert.equal(failed.ok, false);
  assert.match(failed.error || '', /thread not found/);
  const missing = await queueCodexSessionMessage('', '继续', { codexBin: okBin });
  assert.equal(missing.ok, false);
});

test('panelDelivery: builds Claude stream-json user frame and picks only the VS Code chat child', () => {
  const line = buildClaudePanelInputLine('帮我看下右侧聊天');
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), {
    type: 'user',
    session_id: '',
    message: { role: 'user', content: [{ type: 'text', text: '帮我看下右侧聊天' }] },
    parent_tool_use_id: null,
  });

  const records = [
    { pid: 545267, sessionId: 'sess-panel', cwd: '/tmp/demo', kind: 'interactive', status: 'busy', entrypoint: 'cli' },
    { pid: 544080, sessionId: 'sess-panel', cwd: '/tmp/demo', kind: 'interactive', status: 'idle', entrypoint: 'claude-vscode' },
  ];
  const writes: string[] = [];
  const panelChild = {
    pid: 544080,
    stdin: { write: (text: string) => (writes.push(text), true), destroyed: false, writableEnded: false },
  };
  const cliChild = {
    pid: 545267,
    stdin: { write: () => true, destroyed: false, writableEnded: false },
  };
  const picked = pickClaudePanelChild([cliChild, panelChild], records);
  assert.equal(picked, panelChild, 'picks the claude-vscode child, not the terminal cli child');
  assert.equal(pickClaudePanelChild([cliChild], records), undefined, 'terminal-only handles are not injected');
  assert.equal(
    pickClaudePanelChild([{ pid: 544080, stdin: { write: () => true, destroyed: true, writableEnded: false } }], records),
    undefined,
    'closed stdin is not injected',
  );
  assert.equal(pickClaudePanelChild([panelChild], [{ ...records[1], entrypoint: undefined }]), panelChild);

  // The session registry can contain both the extension process and a terminal CLI
  // process for the same session; list all of them (newest first) with entrypoint.
  const dir = tempDir('fb-panel-sessions-');
  for (const [pid, entrypoint] of [
    [process.pid, 'claude-vscode'],
    [process.ppid, 'cli'],
  ] as const) {
    fs.writeFileSync(
      path.join(dir, `${pid}.json`),
      JSON.stringify({ pid, sessionId: 'sess-panel', cwd: '/tmp/demo', kind: 'interactive', status: 'idle', entrypoint }),
    );
  }
  const listed = listClaudeSessionRecords('sess-panel', '/tmp/demo', { sessionsDir: dir });
  assert.equal(listed.length, 2);
  assert.deepEqual(new Set(listed.map((r) => r.entrypoint)), new Set(['claude-vscode', 'cli']));
  assert.equal(writes.length, 0);
});

// ---------------------------------------------------------------------------
// Feishu transport reliability: retries, idempotency uuid, missed-message catch-up

test('feishu transport: retry classification, idempotent retries and uuid', async () => {
  const httpError = (status: number, message = `Request failed with status code ${status}`) =>
    Object.assign(new Error(message), { response: { status } });

  assert.equal(isRetryableApiError(httpError(503)), true);
  assert.equal(isRetryableApiError(httpError(429)), true);
  assert.equal(isRetryableApiError(httpError(400)), false);
  assert.equal(isRetryableApiError(Object.assign(new Error('timeout of 12000ms exceeded'), { code: 'ECONNABORTED' })), true);
  assert.equal(isRetryableApiError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), true);
  assert.equal(isRetryableApiError(new Error('发送消息失败（code 99991400）：frequency limited')), true);
  assert.equal(isRetryableApiError(new Error('发送消息失败（code 230001）：invalid receive_id')), false);
  assert.equal(isRetryableApiError(new Error('something else')), false);

  let attempts = 0;
  const logs: string[] = [];
  const result = await runWithRetry(
    '测试发送',
    async () => {
      attempts += 1;
      if (attempts < 3) throw httpError(502);
      return 'ok';
    },
    { delaysMs: [5, 10], log: (line) => logs.push(line) },
  );
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /重试（2\/3）/);

  let permanentAttempts = 0;
  await assert.rejects(
    runWithRetry(
      '测试发送',
      async () => {
        permanentAttempts += 1;
        throw httpError(400, 'bad request');
      },
      { delaysMs: [5, 10] },
    ),
    /bad request/,
  );
  assert.equal(permanentAttempts, 1, 'non-retryable errors are not retried');

  assert.match(newMessageUuid(), /^[0-9a-f]{32}$/);
});

test('feishu transport: catch-up parses message list items and skips bot/unsupported messages', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    message_id: 'om_1',
    chat_id: 'oc_chat',
    msg_type: 'text',
    create_time: '1767000000000',
    body: { content: JSON.stringify({ text: 'hi' }) },
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    ...over,
  });
  const realItem = item();
  const event = messageListItemToEvent(realItem, 'group');
  assert.ok(event);
  assert.equal(event.message.message_type, 'text');
  assert.equal(event.message.chat_type, 'group');
  assert.equal(event.message.message_id, 'om_1');
  assert.equal(event.sender.sender_id.open_id, 'ou_user');

  const p2pAudio = messageListItemToEvent(
    { ...realItem, msg_type: 'audio', body: { content: JSON.stringify({ file_key: 'fk_1', duration: 800 }) } },
    'p2p',
  );
  assert.equal(p2pAudio.message.chat_type, 'p2p');
  assert.equal(p2pAudio.message.message_type, 'audio');

  assert.equal(messageListItemToEvent({ ...realItem, sender: { id: 'cli_bot', sender_type: 'app' } }, 'group'), null);
  assert.equal(messageListItemToEvent({ ...realItem, deleted: true }, 'group'), null);
  assert.equal(
    messageListItemToEvent({ ...realItem, sender: { id: 'u_1', id_type: 'user_id', sender_type: 'user' } }, 'group'),
    null,
  );
  assert.equal(messageListItemToEvent({ ...realItem, msg_type: 'image' }, 'group'), null);
});

test('feishu transport: catch-up replays missed user messages from groups and known p2p chats', async () => {
  const base = 1_767_000_000_000;
  const chatGetCalls: string[] = [];
  const user = { id: 'ou_user', id_type: 'open_id', sender_type: 'user' };
  const textItem = (id: string, chatId: string, created: number, text: string, over: Record<string, unknown> = {}) => ({
    message_id: id,
    chat_id: chatId,
    msg_type: 'text',
    create_time: String(created),
    body: { content: JSON.stringify({ text }) },
    sender: user,
    ...over,
  });
  const im = {
    chat: {
      list: async () => ({
        code: 0,
        data: {
          items: [
            { chat_id: 'oc_group', chat_mode: 'group' },
            { chat_id: 'oc_quiet', chat_mode: 'group' },
          ],
          has_more: false,
        },
      }),
      get: async ({ path: { chat_id } }: any) => {
        chatGetCalls.push(chat_id);
        if (chat_id === 'oc_missing') throw new Error('chat not found');
        return { code: 0, data: { chat_mode: chat_id === 'oc_p2p' ? 'p2p' : 'group' } };
      },
    },
    message: {
      list: async ({ params }: any) => {
        if (params.container_id === 'oc_group') {
          return {
            code: 0,
            data: {
              has_more: false,
              items: [
                textItem('om_new', 'oc_group', base + 5000, 'missed group'),
                textItem('om_deleted', 'oc_group', base + 6000, 'gone', { deleted: true }),
                textItem('om_seen', 'oc_group', base + 7000, 'already handled'),
              ],
            },
          };
        }
        if (params.container_id === 'oc_p2p') {
          return {
            code: 0,
            data: {
              has_more: false,
              items: [
                textItem('om_old', 'oc_p2p', base - 3_600_000, 'too old'),
                {
                  message_id: 'om_p2p',
                  chat_id: 'oc_p2p',
                  msg_type: 'audio',
                  create_time: String(base + 4000),
                  body: { content: JSON.stringify({ file_key: 'fk_1', duration: 1200 }) },
                  sender: user,
                },
              ],
            },
          };
        }
        return { code: 0, data: { has_more: false, items: [] } };
      },
    },
  };
  const events: any[] = [];
  const stats = await catchUpMissedMessages({
    im,
    sinceMs: base,
    nowMs: base + 10_000,
    knownChatIds: ['oc_p2p', 'oc_group', 'oc_missing'],
    ignoreMessageIds: new Set(['om_seen']),
    onEvent: (data) => {
      events.push(data);
    },
  });
  assert.equal(stats.delivered, 2);
  assert.equal(stats.chats, 3, 'group + quiet group + p2p (missing chat skipped)');
  assert.equal(stats.skipped, 1, 'deleted message skipped');
  assert.equal(stats.failed, true, 'missing chat failure is reported but does not abort others');
  assert.deepEqual(
    events.map((e) => e.message.message_id).sort(),
    ['om_new', 'om_p2p'],
  );
  const p2pEvent = events.find((e) => e.message.message_id === 'om_p2p');
  assert.equal(p2pEvent.message.chat_type, 'p2p');
  assert.equal(p2pEvent.message.message_type, 'audio');
  assert.deepEqual(chatGetCalls, ['oc_p2p', 'oc_missing']);
});

// ---------------------------------------------------------------------------
// Codex / Antigravity completion notifications + Antigravity headless tasks

test('parser: antigravity stream-json events', () => {
  const init = parseAntigravityLine(JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: { cwd: '/tmp' } }));
  assert.equal(init.kind, 'progress');
  assert.equal(init.sessionId, 'conv-1');
  const delta = parseAntigravityLine(JSON.stringify({
    event: 'step_update',
    step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: '好' },
  }));
  assert.equal(delta.kind, 'progress');
  assert.equal(delta.text, '好');
  const result = parseAntigravityLine(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '好的\n' },
  }));
  assert.equal(result.kind, 'result');
  assert.equal(result.text, '好的\n');
  assert.equal(result.sessionId, 'conv-1');
  const failed = parseAntigravityLine(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-1', status: 'ERROR', error: 'quota exceeded' },
  }));
  assert.equal(failed.kind, 'error');
  assert.match(failed.text ?? '', /quota exceeded/);
  assert.equal(parseAntigravityLine('').kind, 'log');
});

test('task manager: antigravity agent runs headless via agy stream-json and resumes conversation', async () => {
  const dir = tempDir('fb-tm-agy-');
  const binDir = tempDir('fb-agy-bin-');
  const record = path.join(binDir, 'args.jsonl');
  const agy = path.join(binDir, 'agy');
  fs.writeFileSync(
    agy,
    `#!${process.execPath}\n` +
      `const fs = require('fs');\n` +
      `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
      `const cid = (process.argv.find((a) => a === '--conversation') ? process.argv[process.argv.indexOf('--conversation') + 1] : 'conv-new');\n` +
      `process.stdout.write(JSON.stringify({ event: 'init', conversation_id: cid }) + '\\n');\n` +
      `process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Antigravity ' } }) + '\\n');\n` +
      `process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '\\n' } }) + '\\n');\n` +
      `process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Antigravity 回答完成\\n' } }) + '\\n');\n`,
    { mode: 0o755 },
  );
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath ?? ''}`;
  try {
    const { manager, events } = createManager(dir, { agent: 'antigravity' });
    const task = manager.enqueue({ prompt: '请问好', source: 'cli', agent: 'antigravity' });
    await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === task.id), 8000, 'agy finished');
    const done = manager.getTask(task.id)!;
    assert.equal(done.status, 'succeeded', done.error);
    assert.equal(done.result, 'Antigravity 回答完成');
    const firstArgs = JSON.parse(fs.readFileSync(record, 'utf8').split('\n')[0]);
    assert.ok(firstArgs.includes('--output-format'));
    assert.ok(firstArgs.includes('stream-json'));
    assert.ok(firstArgs.some((a: string) => a.startsWith('-p=')));
    assert.ok(!firstArgs.includes('--conversation'));

    const resumed = manager.enqueue({ prompt: '继续', source: 'cli', agent: 'antigravity', resumeSessionId: 'conv-prev-1' });
    await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === resumed.id), 8000, 'agy resumed');
    const done2 = manager.getTask(resumed.id)!;
    assert.equal(done2.status, 'succeeded', done2.error);
    const args2 = JSON.parse(fs.readFileSync(record, 'utf8').trim().split('\n').at(-1)!);
    const idx = args2.indexOf('--conversation');
    assert.ok(idx >= 0);
    assert.equal(args2[idx + 1], 'conv-prev-1');
    assert.ok(!args2.includes('\n'));
    assert.ok(!args2.includes('--app_data_dir=antigravity'), 'terminal CLI keeps the default antigravity-cli profile');

    const resumedVscode = manager.enqueue({
      prompt: '继续 vscode',
      source: 'cli',
      agent: 'antigravity',
      resumeSessionId: 'conv-vscode-1',
      sessionSource: 'vscode',
    });
    await waitFor(() => events.some((e) => e.kind === 'finished' && e.task.id === resumedVscode.id), 8000, 'agy vscode resumed');
    const done3 = manager.getTask(resumedVscode.id)!;
    assert.equal(done3.status, 'succeeded', done3.error);
    const args3 = JSON.parse(fs.readFileSync(record, 'utf8').trim().split('\n').at(-1)!);
    assert.ok(args3.includes('--app_data_dir=antigravity'));
    const idx3 = args3.indexOf('--conversation');
    assert.ok(idx3 >= 0);
    assert.equal(args3[idx3 + 1], 'conv-vscode-1');
    await manager.dispose();
  } finally {
    process.env.PATH = oldPath;
  }
});

test('antigravity delivery: finds the VS Code hub for a workspace and sends with the previous turn config', async () => {
  assert.deepEqual(
    parseAntigravityHubCmdline('/home/u/.gemini/bin/agy --hub --hub-port=38827 --app_data_dir=antigravity --add-dir=/a --add-dir /b'),
    ['/a', '/b'],
  );
  assert.equal(parseAntigravityHubCmdline('/home/u/.gemini/bin/agy --app_data_dir=antigravity-cli --add-dir=/a'), undefined);
  assert.equal(parseAntigravityHubCmdline('/home/u/.gemini/bin/agy --app_data_dir=antigravity --add-dir=/a'), undefined);

  const daemonDir = tempDir('fb-agy-daemon-');
  const ws = tempDir('fb-agy-ws-');
  const other = tempDir('fb-agy-other-');
  const calls: Array<{ path: string; body: any; csrf?: string }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    calls.push({ path: String(req.url ?? ''), body, csrf: req.headers['x-codeium-csrf-token'] as string | undefined });
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url?.endsWith('/GetConversationMetadata')) return send(200, { numSteps: 45, trajectoryId: 'traj-1' });
    if (req.url?.endsWith('/GetCascadeTrajectorySteps')) {
      const start = Number(body.stepOffset);
      const steps: any[] = [];
      for (let i = start; i < 45; i += 1) steps.push({ type: 'CORTEX_STEP_TYPE_VIEW_FILE', status: 'CORTEX_STEP_STATUS_DONE' });
      const user = steps[7];
      user.type = 'CORTEX_STEP_TYPE_USER_INPUT';
      user.userInput = {
        items: [{ text: '上一轮' }],
        userConfig: {
          plannerConfig: {
            planModel: 'MODEL_PLACEHOLDER_M556',
            planExecuteConfig: { executionModel: 'MODEL_PLACEHOLDER_M532' },
          },
        },
        userAgentSpec: { builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_HUB', planExecute: true } } },
      };
      const planner = steps[steps.length - 1];
      planner.type = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
      planner.metadata = { generatorModel: 'MODEL_PLACEHOLDER_M556', modelUsage: { model: 'MODEL_PLACEHOLDER_M556' } };
      return send(200, { steps });
    }
    if (req.url?.endsWith('/SendUserCascadeMessage')) return send(200, {});
    return send(404, { code: 'not_found', message: 'unexpected method' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as net.AddressInfo).port;
  fs.writeFileSync(
    path.join(daemonDir, 'hub_38827.json'),
    JSON.stringify({ pid: 4242, httpPort: port, csrfToken: 'csrf-test', subclientType: 'hub' }),
  );
  fs.writeFileSync(
    path.join(daemonDir, 'hub_41457.json'),
    JSON.stringify({ pid: 4243, httpPort: port + 1, csrfToken: 'csrf-other', subclientType: 'hub' }),
  );
  const readCmdline = (pid: number) => {
    if (pid === 4242) return `/home/u/.gemini/bin/agy --hub --hub-port=${port} --app_data_dir=antigravity --add-dir=${ws}`;
    if (pid === 4243) return `/home/u/.gemini/bin/agy --hub --hub-port=${port + 1} --app_data_dir=antigravity --add-dir=${other}`;
    return undefined;
  };
  const hubs = pickAntigravityHubsForWorkspace(
    [
      { pid: 1, port: 1, csrfToken: 'a', addDirs: [other], file: 'a' },
      { pid: 2, port: 2, csrfToken: 'b', addDirs: [ws], file: 'b' },
    ],
    ws,
  );
  assert.deepEqual(hubs.map((h) => h.pid), [2]);

  const result = await deliverAntigravityMessage(ws, 'conv-123', '继续处理', { daemonDir, readCmdline });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].path.endsWith('/GetConversationMetadata'));
  assert.deepEqual(calls[0].body, { conversationId: 'conv-123' });
  assert.ok(calls[1].path.endsWith('/GetCascadeTrajectorySteps'));
  assert.equal(calls[1].body.stepOffset, 5);
  assert.equal(calls[1].body.cascadeId, 'conv-123');
  assert.equal(calls[1].body.trajectoryVerbosity, 'CLIENT_TRAJECTORY_VERBOSITY_FULL');
  assert.ok(calls[2].path.endsWith('/SendUserCascadeMessage'));
  assert.equal(calls[2].body.cascadeId, 'conv-123');
  assert.deepEqual(calls[2].body.items, [{ text: '继续处理' }]);
  assert.equal(calls[2].body.cascadeConfig.plannerConfig.planModel, 'MODEL_PLACEHOLDER_M556');
  assert.equal(calls[2].body.cascadeConfig.plannerConfig.planExecuteConfig.executionModel, 'MODEL_PLACEHOLDER_M532');
  assert.equal(calls[2].body.customAgentSpec.builtinAgent.defaultAgent.planExecute, true);
  assert.match(calls[2].body.clientMessageId, /^feishu-bridge-/);
  assert.ok(calls.every((c) => c.csrf === 'csrf-test'), 'every RPC carries the hub CSRF token');

  const missing = await deliverAntigravityMessage(ws, 'conv-123', 'hi', { daemonDir, readCmdline: () => undefined });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /Antigravity 服务/);
});

test('bridge: quoted VS Code Antigravity notification is delivered into the VS Code chat UI', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'panel-input' };
      },
    },
  );
  const sent = await bridge.notify({
    title: 'Antigravity 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'agy-sess-123',
    agent: 'antigravity',
    source: 'vscode',
  });
  assert.ok(sent.messageId);
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续修改'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到 VS Code Antigravity 聊天')),
    5000,
    'Antigravity delivery ack',
  );
  assert.ok(
    mock.records
      .slice(before)
      .some((r) => r.kind === 'reply' && cardText(r.card).includes('VS Code Antigravity 聊天界面')),
    'ack mentions the VS Code Antigravity chat UI',
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    workspace: ws,
    sessionId: 'agy-sess-123',
    prompt: '继续修改',
    agent: 'antigravity',
    source: 'vscode',
  });
  assert.equal(bridge.tasks.tasks.length, 0, 'delivered message must not create a headless task');
  await bridge.dispose();
});

test('bridge: VS Code Antigravity delivery failure falls back to headless agy with the VS Code profile', async () => {
  const binDir = tempDir('fb-agy-bin-');
  const record = path.join(binDir, 'args.jsonl');
  const agy = path.join(binDir, 'agy');
  fs.writeFileSync(
    agy,
    `#!${process.execPath}\n` +
      `const fs = require('fs');\n` +
      `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
      `const idx = process.argv.indexOf('--conversation');\n` +
      `const cid = idx >= 0 ? process.argv[idx + 1] : 'conv-new';\n` +
      `process.stdout.write(JSON.stringify({ event: 'init', conversation_id: cid }) + '\\n');\n` +
      `process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '已完成\\n' } }) + '\\n');\n`,
    { mode: 0o755 },
  );
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath ?? ''}`;
  cleanups.push(() => {
    process.env.PATH = oldPath;
  });
  const { bridge, mock, ws } = await startBridge(
    {},
    { deliverClaudeChat: async () => ({ ok: false, error: '找不到 Antigravity 服务' }) },
  );
  const sent = await bridge.notify({
    title: 'Antigravity 完成 · demo',
    body: 'ok',
    workspace: ws,
    sessionId: 'agy-sess-fail',
    agent: 'antigravity',
    source: 'vscode',
  });
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续排查'), quotedMessageId: sent.messageId });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('VS Code 聊天投递失败，改走后台任务')),
    5000,
    'Antigravity delivery failure note',
  );
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === '继续排查' && t.status === 'succeeded'),
    10000,
    'Antigravity fallback done',
  );
  const task = bridge.tasks.tasks.find((t) => t.prompt === '继续排查')!;
  assert.equal(task.agent, 'antigravity');
  assert.equal(task.sessionSource, 'vscode');
  assert.equal(task.resumeSessionId, 'agy-sess-fail');
  const args = JSON.parse(fs.readFileSync(record, 'utf8').trim().split('\n')[0]);
  assert.ok(args.includes('--app_data_dir=antigravity'));
  const idx = args.indexOf('--conversation');
  assert.ok(idx >= 0);
  assert.equal(args[idx + 1], 'agy-sess-fail');
  assert.ok(mock.records.slice(before).some((r) => r.kind === 'reply' && cardText(r.card).includes('VS Code Antigravity 聊天')));
  await bridge.dispose();
});

test('bridge: vscode notifications skip terminal-cli-bound groups even when paths collide', async () => {
  const wsAlpha = tempDir('fb-termalpha-');
  const { bridge, mock } = await startBridge(
    { allowGroupChats: true },
    {
      extraWorkspaces: [
        { name: 'alpha', path: wsAlpha },
        { name: 'terminal-cli', path: wsAlpha, virtual: true },
      ],
    },
  );
  const groupA = { chatId: 'oc_group_alpha', chatType: 'group', mentionedBot: true };
  const groupT = { chatId: 'oc_group_term', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/notify on', groupA));
  await mock.injectMessage(incoming('/notify on', groupT));
  await waitFor(
    () => mock.records.filter((r) => cardText(r.card).includes('已开启本群通知')).length >= 2,
    3000,
    'notify on',
  );
  await mock.injectMessage(incoming('/ws alpha', groupA));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'groupA -> alpha');
  await mock.injectMessage(incoming('/ws terminal-cli', groupT));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'term -> terminal-cli');

  const sentTo = (from: number) =>
    mock.records
      .slice(from)
      .filter((r) => r.kind === 'send' && r.target?.receiveIdType === 'chat_id')
      .map((r) => r.target!.receiveId)
      .sort();

  const base = mock.records.length;
  await bridge.notify({ title: 'vscode antigravity', body: 'x', workspace: wsAlpha, agent: 'antigravity', source: 'vscode' });
  assert.deepEqual(sentTo(base), ['oc_group_alpha'], 'vscode notification only reaches the workspace group');

  const base2 = mock.records.length;
  await bridge.notify({ title: 'terminal codex', body: 'x', workspace: wsAlpha, agent: 'codex', source: 'terminal' });
  assert.deepEqual(sentTo(base2), ['oc_group_alpha', 'oc_group_term'], 'terminal notification also reaches terminal-cli group');
  await bridge.dispose();
});

test('notify hooks: codex and antigravity Stop scripts send workspace/session to feishu-bridge', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, '..', 'scripts', 'feishu-agent-notify.py');
  const binDir = tempDir('fb-notify-bin-');
  const calls = path.join(binDir, 'calls.jsonl');
  const fakeCli = path.join(binDir, 'feishu-bridge');
  fs.writeFileSync(
    fakeCli,
    `#!${process.execPath}\n` +
      `require('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 },
  );
  const envBase = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FEISHU_NOTIFY_DEDUP_FILE: path.join(binDir, 'dedup.json'),
  };
  delete envBase.FEISHU_HOOK_DRY_RUN;
  delete envBase.FEISHU_BRIDGE_TASK_ID;

  // Codex Stop payload (task overview read from the transcript's last real user message)
  const codexTranscript = path.join(binDir, 'codex-transcript.jsonl');
  fs.writeFileSync(
    codexTranscript,
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n...' }] },
    }) + '\n' +
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查回归测试' }] },
      }) + '\n',
  );
  const codexRun = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      'python3',
      [script, '--agent', 'codex'],
      { env: envBase },
      (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(JSON.stringify({
      hook_event_name: 'Stop',
      cwd: '/workspace/demo-app',
      session_id: 'codex-thread-1',
      transcript_path: codexTranscript,
      last_assistant_message: 'Codex 本轮结论',
    }));
  });
  assert.equal(codexRun.code, 0, codexRun.stderr);
  assert.equal(codexRun.stdout.trim(), '');

  // Same Codex session/turn again within the dedup window (e.g. legacy notify + Stop hook) is skipped.
  const codexDup = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      'python3',
      [script, '--agent', 'codex'],
      { env: envBase },
      (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(JSON.stringify({
      hook_event_name: 'Stop',
      cwd: '/workspace/demo-app',
      session_id: 'codex-thread-1',
      transcript_path: codexTranscript,
      last_assistant_message: 'Codex 本轮结论',
    }));
  });
  assert.equal(codexDup.code, 0, codexDup.stderr);

  // Antigravity Stop payload (summary read from transcript)
  const transcript = path.join(binDir, 'agy-transcript.jsonl');
  fs.writeFileSync(
    transcript,
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }) + '\n' +
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Antigravity 本轮结论' }) + '\n',
  );
  const agyRun = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      'python3',
      [script, '--agent', 'antigravity'],
      { env: envBase },
      (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(JSON.stringify({
      hookEventName: 'Stop',
      conversationId: 'agy-conv-1',
      cwd: '/workspace/sample-studio',
      transcriptPath: transcript,
      terminationReason: 'NO_TOOL_CALL',
      error: '',
      fullyIdle: true,
      continuationActive: false,
    }));
  });
  assert.equal(agyRun.code, 0, agyRun.stderr);
  assert.deepEqual(JSON.parse(agyRun.stdout.trim()), { decision: 'allow', reason: '' });

  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(lines.length, 2);
  const codexArgs = lines[0];
  assert.equal(codexArgs[0], 'notify');
  assert.match(codexArgs[1], /Codex 完成（终端） · demo-app/);
  assert.ok(codexArgs.includes('--session-id'));
  assert.equal(codexArgs[codexArgs.indexOf('--session-id') + 1], 'codex-thread-1');
  assert.equal(codexArgs[codexArgs.indexOf('--agent') + 1], 'codex');
  assert.equal(codexArgs[codexArgs.indexOf('--source') + 1], 'terminal');
  assert.equal(codexArgs[codexArgs.indexOf('--workspace') + 1], '/workspace/demo-app');
  assert.equal(codexArgs[codexArgs.indexOf('--task-summary') + 1], '检查回归测试');
  assert.match(codexArgs[2], /\*\*会话\*\*：`codex-thread-1`\n+\*\*任务概述\*\*：检查回归测试/);
  assert.match(codexArgs[2], /\*\*任务概述\*\*：检查回归测试/);
  assert.match(codexArgs[1], /会话 codex-th/);
  assert.match(codexArgs[2], /Codex 本轮结论/);

  const agyArgs = lines[1];
  assert.match(agyArgs[1], /Antigravity 完成（终端） · sample-studio/);
  assert.equal(agyArgs[agyArgs.indexOf('--agent') + 1], 'antigravity');
  assert.equal(agyArgs[agyArgs.indexOf('--session-id') + 1], 'agy-conv-1');
  assert.equal(agyArgs[agyArgs.indexOf('--workspace') + 1], '/workspace/sample-studio');
  assert.equal(agyArgs[agyArgs.indexOf('--task-summary') + 1], 'hi');
  assert.match(agyArgs[2], /\*\*会话\*\*：`agy-conv-1`\n+\*\*任务概述\*\*：hi/);
  assert.match(agyArgs[2], /\*\*任务概述\*\*：hi/);
  assert.match(agyArgs[1], /会话 agy-conv/);
  assert.match(agyArgs[2], /Antigravity 本轮结论/);
});

test('notify hooks: antigravity error payload reports failure and still allows stop', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, '..', 'scripts', 'feishu-agent-notify.py');
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const env = { ...process.env, FEISHU_HOOK_DRY_RUN: '1' };
    delete env.FEISHU_BRIDGE_TASK_ID;
    const child = execFile('python3', [script, '--agent', 'codex'], { env }, (error, stdout, stderr) =>
      resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(JSON.stringify({
      hook_event_name: 'Stop',
      cwd: '/workspace/demo',
      session_id: 's1',
      last_assistant_message: 'ok done',
    }));
  });
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout.trim());
  assert.equal(payload.agent, 'codex');
  assert.equal(payload.sessionId, 's1');
});

test('notify hooks: antigravity VS Code hub sessions use source=vscode and standalone CLI uses terminal', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, '..', 'scripts', 'feishu-agent-notify.py');
  const base = tempDir('fb-agy-origin-');
  const vsDir = path.join(base, '.gemini', 'antigravity', 'brain', 'conv-a');
  const cliDir = path.join(base, '.gemini', 'antigravity-cli', 'brain', 'conv-b');
  fs.mkdirSync(path.join(vsDir, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(cliDir, '.system_generated', 'logs'), { recursive: true });
  const vsTranscript = path.join(vsDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  const cliTranscript = path.join(cliDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  const line = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '好了' }) + '\n';
  fs.writeFileSync(vsTranscript, line);
  fs.writeFileSync(cliTranscript, line);

  const run = (transcriptPath: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const env = { ...process.env, FEISHU_HOOK_DRY_RUN: '1' };
      delete env.FEISHU_BRIDGE_TASK_ID;
      const child = execFile('python3', [script, '--agent', 'antigravity'], { env }, (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
      );
      child.stdin?.end(JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-x',
        cwd: '/workspace/sample-studio',
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        error: '',
      }));
    });
  const vs = await run(vsTranscript);
  assert.equal(vs.code, 0, vs.stderr);
  const vsPayload = JSON.parse(vs.stdout.trim());
  assert.equal(vsPayload.source, 'vscode');
  assert.equal(vsPayload.title, 'Antigravity 完成 · sample-studio · 会话 conv-x');
  assert.match(vsPayload.body, /\*\*来源\*\*：VS Code/);
  assert.match(vsPayload.body, /\*\*会话\*\*：`conv-x`\n+\*\*任务概述\*\*/);
  assert.equal(vsPayload.agent, 'antigravity');

  const cli = await run(cliTranscript);
  assert.equal(cli.code, 0, cli.stderr);
  const cliPayload = JSON.parse(cli.stdout.trim());
  assert.equal(cliPayload.source, 'terminal');
  assert.equal(cliPayload.title, 'Antigravity 完成（终端） · sample-studio · 会话 conv-x');
  assert.match(cliPayload.body, /终端 · Antigravity CLI/);
});

test('notify hooks: Codex VS Code transcript origin sends source=vscode and VS Code labels', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, '..', 'scripts', 'feishu-agent-notify.py');
  const legacyScript = path.join(here, '..', 'scripts', 'feishu-codex-notify.py');
  const base = tempDir('fb-codex-origin-');
  const writeTranscript = (dir: string, name: string, sessionId: string, originator: string, source: string) => {
    const day = path.join(dir, '.codex', 'sessions', '2026', '12', '26');
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, name);
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'session_meta',
        payload: { id: sessionId, session_id: sessionId, cwd: '/workspace/demo-app', originator, source },
      }) +
        '\n' +
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '检查 VS Code Codex 投递' }] },
        }) +
        '\n',
    );
    return file;
  };
  const runStop = (home: string, transcriptPath: string, sessionId: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const env = { ...process.env, HOME: home, FEISHU_HOOK_DRY_RUN: '1' };
      delete env.FEISHU_BRIDGE_TASK_ID;
      delete env.FEISHU_NOTIFY_DEDUP_FILE;
      const child = execFile('python3', [script, '--agent', 'codex'], { env }, (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
      );
      child.stdin?.end(
        JSON.stringify({
          hook_event_name: 'Stop',
          cwd: '/workspace/demo-app',
          session_id: sessionId,
          transcript_path: transcriptPath,
          last_assistant_message: '已处理',
        }),
      );
    });
  const vsHome = path.join(base, 'vs-home');
  const vsId = '01a2b4fc-188a-7cd0-9d21-9f5bb4c13184';
  const vsTranscript = writeTranscript(vsHome, `rollout-2026-12-26T16-52-29-${vsId}.jsonl`, vsId, 'codex_vscode', 'vscode');
  const vs = await runStop(vsHome, vsTranscript, vsId);
  assert.equal(vs.code, 0, vs.stderr);
  const vsPayload = JSON.parse(vs.stdout.trim());
  assert.equal(vsPayload.source, 'vscode');
  assert.equal(vsPayload.title, `Codex 完成 · demo-app · 会话 ${vsId.slice(0, 8)}`);
  assert.match(vsPayload.body, /\*\*来源\*\*：VS Code/);
  assert.doesNotMatch(vsPayload.title, /终端/);

  const cliHome = path.join(base, 'cli-home');
  const cliId = '01a2b587-497d-7671-8c68-1e3e83a481a3';
  const cliTranscript = writeTranscript(cliHome, `rollout-2026-12-26T19-24-32-${cliId}.jsonl`, cliId, 'codex-tui', 'cli');
  const cli = await runStop(cliHome, cliTranscript, cliId);
  assert.equal(cli.code, 0, cli.stderr);
  const cliPayload = JSON.parse(cli.stdout.trim());
  assert.equal(cliPayload.source, 'terminal');
  assert.equal(cliPayload.title, `Codex 完成（终端） · demo-app · 会话 ${cliId.slice(0, 8)}`);

  // Legacy `notify` program resolves the same VS Code origin from the thread transcript.
  const legacy = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const env = { ...process.env, HOME: vsHome, FEISHU_HOOK_DRY_RUN: '1' };
    delete env.FEISHU_BRIDGE_TASK_ID;
    delete env.FEISHU_NOTIFY_DEDUP_FILE;
    const child = execFile(
      'python3',
      [legacyScript, JSON.stringify({ type: 'agent-turn-complete', 'thread-id': vsId, cwd: '/workspace/demo-app', 'last-assistant-message': '已处理' })],
      { env },
      (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
  assert.equal(legacy.code, 0, legacy.stderr);
  const legacyPayload = JSON.parse(legacy.stdout.trim());
  assert.equal(legacyPayload.source, 'vscode');
  assert.equal(legacyPayload.title, `Codex 完成 · demo-app · 会话 ${vsId.slice(0, 8)}`);
});

test('notify hooks: legacy Codex notify and Stop hook dedup the same session/turn', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const stopScript = path.join(here, '..', 'scripts', 'feishu-agent-notify.py');
  const legacyScript = path.join(here, '..', 'scripts', 'feishu-codex-notify.py');
  const binDir = tempDir('fb-dedup-bin-');
  const calls = path.join(binDir, 'calls.jsonl');
  const fakeCli = path.join(binDir, 'feishu-bridge');
  fs.writeFileSync(
    fakeCli,
    `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FEISHU_NOTIFY_DEDUP_FILE: path.join(binDir, 'dedup.json'),
  };
  delete env.FEISHU_HOOK_DRY_RUN;
  delete env.FEISHU_BRIDGE_TASK_ID;
  const runScript = (script: string, args: string[] = []) =>
    new Promise<void>((resolve, reject) => {
      const child = execFile('python3', [script, ...args], { env }, (error) => (error ? reject(error) : resolve()));
      child.stdin?.end(JSON.stringify({
        type: 'agent-turn-complete',
        hook_event_name: 'Stop',
        'thread-id': 'thread-1',
        thread_id: 'thread-1',
        'turn-id': 'turn-1',
        turn_id: 'turn-1',
        cwd: '/workspace/demo-app',
        session_id: 'thread-1',
        'last-assistant-message': '同一轮回复',
        last_assistant_message: '同一轮回复',
      }));
    });
  await runScript(legacyScript);
  await runScript(stopScript, ['--agent', 'codex']);
  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'only one notification for the same Codex turn');
  assert.match(lines[0], /同一轮回复/);
});

test('notify hooks installer: wires Claude/Codex/Antigravity Stop hooks idempotently and preserves existing', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const installer = path.join(here, '..', 'scripts', 'install-notify-hooks.py');
  const home = tempDir('fb-install-hooks-');
  fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'feishu-stop-notify.py'), '#!/usr/bin/env python3\n');
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'feishu-ask-hook.py'), '#!/usr/bin/env python3\n');
  const claudeCfg = path.join(home, '.claude', 'settings.json');
  const codexCfg = path.join(home, '.codex', 'hooks.json');
  const agyCfg = path.join(home, '.gemini', 'config', 'hooks.json');
  fs.writeFileSync(claudeCfg, JSON.stringify({
    model: 'x',
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/brain quota-guard --agent claude' }] }],
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'orca-pretool' }] }],
    },
  }, null, 2));
  fs.writeFileSync(codexCfg, JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'orca-stop' }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'orca-prompt' }] }] },
  }, null, 2));
  fs.writeFileSync(agyCfg, JSON.stringify({
    'agent-brain-quota-guard': { Stop: [{ type: 'command', command: '/usr/local/bin/brain quota-guard --agent antigravity' }] },
    'other-hook': { Stop: [{ type: 'command', command: 'echo other' }] },
  }, null, 2));

  const first = execFileSync('python3', [installer, '--home', home], { encoding: 'utf8' });
  const res1 = JSON.parse(first.trim());
  assert.equal(res1.claude, 'installed');
  assert.equal(res1.claudeAskHook, 'installed');
  assert.equal(res1.codex, 'installed');
  assert.equal(res1.antigravity, 'installed');

  const dc = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
  const claudeCmds = dc.hooks.Stop.flatMap((e: any) => e.hooks.map((h: any) => h.command));
  assert.ok(claudeCmds.some((c: string) => c.includes('quota-guard --agent claude')));
  assert.ok(claudeCmds.some((c: string) => c.includes('feishu-stop-notify.py')));
  assert.equal(dc.model, 'x');
  const preToolEntries = dc.hooks.PreToolUse;
  assert.ok(preToolEntries.some((e: any) => e.matcher === '*' && e.hooks.some((h: any) => h.command === 'orca-pretool')));
  const askHookEntry = preToolEntries.find(
    (e: any) => e.matcher === 'AskUserQuestion' && e.hooks.some((h: any) => String(h.command).includes('feishu-ask-hook.py')),
  );
  assert.ok(askHookEntry, 'AskUserQuestion PreToolUse hook wired');

  const dx = JSON.parse(fs.readFileSync(codexCfg, 'utf8'));
  const codexCmds = dx.hooks.Stop.flatMap((e: any) => e.hooks.map((h: any) => h.command));
  assert.ok(codexCmds.includes('orca-stop'));
  assert.ok(codexCmds.some((c: string) => c.includes('feishu-agent-notify --agent codex')));
  assert.ok(JSON.stringify(dx.hooks.UserPromptSubmit).includes('orca-prompt'));

  const da = JSON.parse(fs.readFileSync(agyCfg, 'utf8'));
  assert.ok(da['agent-brain-quota-guard']);
  assert.ok(da['other-hook']);
  const agyCmds = da['feishu-bridge-notify'].Stop.map((h: any) => h.command);
  assert.ok(agyCmds.some((c: string) => c.includes('feishu-agent-notify --agent antigravity')));

  assert.equal(fs.readdirSync(path.join(home, '.codex')).filter((f) => f.includes('.bak-feishu-notify-')).length, 1);
  const second = execFileSync('python3', [installer, '--home', home], { encoding: 'utf8' });
  const res2 = JSON.parse(second.trim());
  assert.equal(res2.claude, 'present');
  assert.equal(res2.claudeAskHook, 'present');
  assert.equal(res2.codex, 'present');
  assert.equal(res2.antigravity, 'present');
  const dc2 = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
  assert.equal(dc2.hooks.Stop.flatMap((e: any) => e.hooks).filter((h: any) => String(h.command).includes('feishu-stop-notify')).length, 1);
  assert.equal(
    dc2.hooks.PreToolUse.flatMap((e: any) => e.hooks).filter((h: any) => String(h.command).includes('feishu-ask-hook')).length,
    1,
  );
});

// ---------------------------------------------------------------------------
// v0.22.0: full logs, duplicate suppression, diagnostics, redaction

test('util: chunkText keeps every character within UTF-8 byte budgets; redactSecrets masks keys', () => {
  const text = ['第一行中文内容', 'second line with ascii', 'x'.repeat(9000), '最后一行\n'].join('\n');
  for (const budget of [256, 1000, 4096]) {
    const chunks = chunkText(text, budget);
    assert.equal(chunks.join(''), text, 'chunks must reassemble the original text');
    for (const chunk of chunks) assert.ok(byteLength(chunk) <= budget, `chunk exceeds ${budget} bytes`);
  }
  assert.deepEqual(chunkText('', 100), []);
  assert.deepEqual(chunkText('short', 100), ['short']);

  const red = redactSecrets(
    'Bearer abcdefghijklmnopqrstuvwxyz0123456789\n' +
      'key sk-1234567890abcdefghijklmnop\n' +
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123456789\n' +
      'app_secret: 0123456789abcdef0123456789abcdef\n' +
      'normal text stays',
  );
  assert.ok(!red.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!red.includes('sk-1234567890abcdefghijklmnop'));
  assert.ok(!red.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!red.includes('0123456789abcdef0123456789abcdef'));
  assert.match(red, /normal text stays/);
});

test('bridge: repeated notify with the same turnKey patches the existing card instead of sending duplicates', async () => {
  const { bridge, mock, ws } = await startBridge();
  const base = {
    title: 'Antigravity 完成（终端） · demo',
    level: 'success' as const,
    workspace: ws,
    sessionId: 'conv-1',
    agent: 'antigravity',
    source: 'terminal',
    taskSummary: 'long task',
    turnKey: 'antigravity|conv-1|433:2026-12-25T13:22:36Z',
  };
  const first = await bridge.notify({ ...base, body: '第一段中间结果' });
  assert.equal(first.ok, true);
  assert.equal(first.updated, undefined);
  const sendsAfterFirst = mock.records.filter((r) => r.kind === 'send').length;
  assert.equal(sendsAfterFirst, 1);

  const second = await bridge.notify({ ...base, body: '最终结果（已更新）' });
  assert.equal(second.ok, true);
  assert.equal(second.updated, true);
  const sendsAfterSecond = mock.records.filter((r) => r.kind === 'send').length;
  assert.equal(sendsAfterSecond, 1, 'same turnKey must not create a second message');
  const patches = mock.records.filter((r) => r.kind === 'patch');
  assert.ok(patches.length >= 1);
  assert.equal(patches[patches.length - 1].messageId, first.messageId);
  assert.match(cardText(patches[patches.length - 1].card), /最终结果（已更新）/);

  const third = await bridge.notify({ ...base, turnKey: 'antigravity|conv-1|next-turn', body: '新的一轮' });
  assert.equal(third.ok, true);
  assert.equal(mock.records.filter((r) => r.kind === 'send').length, 2, 'a new turn sends a new card');
  await bridge.dispose();
});

test('bridge: /log and GET log return full logs (chunked cards or file attachment)', async () => {
  const { bridge, mock, ws } = await startBridge();
  const task = bridge.dispatchLocalTask('log full test', { workspace: ws, source: 'vscode' });
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 10000, 'task finished');
  const fresh = bridge.tasks.getTask(task.id)!;

  // 20KB log: delivered fully across cards, no truncation note.
  const smallLog = Array.from({ length: 400 }, (_, i) => `line-${i}-${'内容'.repeat(8)}`).join('\n');
  fs.writeFileSync(fresh.logFile, smallLog, 'utf8');
  assert.ok(byteLength(smallLog) > 8000 && byteLength(smallLog) <= 32000);
  let before = mock.records.length;
  await mock.injectMessage(incoming(`/log ${task.id}`));
  const logCards = mock.records
    .slice(before)
    .filter((r) => r.kind === 'reply' || r.kind === 'send')
    .map((r) => cardText(r.card));
  assert.ok(logCards.length >= 2, `expected chunked log cards, got ${logCards.length}`);
  assert.ok(logCards.some((t) => t.includes('第 1/')), 'first chunk labeled');
  const combined = logCards.join('\n');
  assert.match(combined, /line-0-/);
  assert.match(combined, /line-399-/);
  assert.ok(!combined.includes('已截断'));

  // 40KB log: full log uploaded as a file attachment, card shows a preview.
  const bigLog = `${'日志内容'.repeat(5000)}\nEND-MARKER-${'z'.repeat(2000)}`;
  fs.writeFileSync(fresh.logFile, bigLog, 'utf8');
  before = mock.records.length;
  await mock.injectMessage(incoming(`/log ${task.id}`));
  const fileRecords = mock.records.slice(before).filter((r) => r.kind === 'file');
  assert.equal(fileRecords.length, 1);
  assert.equal(fileRecords[0].fileName, `task-${task.id}.log`);
  assert.equal(fileRecords[0].fileSize, byteLength(bigLog));
  const preview = mock.records.slice(before).find((r) => r.kind === 'reply');
  assert.ok(preview);
  assert.match(cardText(preview!.card), /完整日志/);

  const apiLog = await bridge.handleApiRequest('GET', `/tasks/${task.id}/log`, undefined);
  assert.equal(apiLog.body, bigLog);
  await bridge.dispose();
});

test('bridge: /doctor reports diagnostics; API rejects non-loopback Host headers', async () => {
  const { bridge, mock, home } = await startBridge();
  await mock.injectMessage(incoming('/doctor'));
  const text = cardText(mock.lastRecord()!.card);
  assert.match(text, /飞书桥自检|版本/);
  assert.match(text, /工作区/);
  assert.match(text, /Agent CLI/);

  const runtime = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8')) as {
    port: number;
    token: string;
  };
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: runtime.port,
        path: '/status',
        method: 'GET',
        headers: { Host: 'evil.example', Authorization: `Bearer ${runtime.token}` },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  const doctor = await bridge.handleApiRequest('GET', '/doctor', undefined);
  assert.equal((doctor.body as any).ok, true);
  assert.match((doctor.body as any).text, /版本/);
  await bridge.dispose();
});

test('task manager: full long result is stored untruncated and getLog defaults to the full log', async () => {
  const dir = tempDir('fb-tm-long-');
  const script = path.join(dir, 'big-result.mjs');
  fs.writeFileSync(
    script,
    "const big = 'R'.repeat(25000);\nconsole.log(JSON.stringify({ type: 'result', result: big, is_error: false, session_id: 'sess-big' }));\n",
    'utf8',
  );
  const { manager, events } = createManager(dir, {
    agent: 'custom',
    customCommand: process.execPath,
    customArgs: [script, '{prompt}'],
  });
  const task = manager.enqueue({ prompt: 'big output', source: 'cli' });
  await waitFor(() => events.some((e) => e.kind === 'finished'), 8000, 'big task finished');
  const done = manager.getTask(task.id)!;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result?.length, 25000, 'result must not be truncated at 20000 chars');
  const hugeLog = 'L'.repeat(30000);
  fs.writeFileSync(done.logFile, hugeLog, 'utf8');
  assert.equal(manager.getLog(done).length, 30000);
  assert.ok(manager.getLog(done, 5000).length <= 5000);
  await manager.dispose();
});

test('notify hooks: Claude Stop hook keeps full reply, passes turn-key, and dedups identical repeats', async () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'feishu-stop-notify.py');
  const binDir = tempDir('fb-claude-hook-');
  const calls = path.join(binDir, 'calls.jsonl');
  const fakeCli = path.join(binDir, 'feishu-bridge');
  fs.writeFileSync(
    fakeCli,
    `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 },
  );
  const transcript = path.join(binDir, 'claude.jsonl');
  const longReply = `长回复开头-${'A'.repeat(3000)}-长回复结尾`;
  fs.writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', uuid: 'turn-uuid-1', message: { content: '完整任务' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: longReply }] } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FEISHU_NOTIFY_DEDUP_FILE: path.join(binDir, 'dedup.json'),
  };
  delete env.FEISHU_HOOK_DRY_RUN;
  delete env.FEISHU_BRIDGE_TASK_ID;
  const run = () =>
    new Promise<void>((resolve, reject) => {
      const child = execFile('python3', [script], { env }, (error) => (error ? reject(error) : resolve()));
      child.stdin?.end(
        JSON.stringify({
          session_id: 'claude-session-1',
          cwd: '/workspace/demo',
          transcript_path: transcript,
        }),
      );
    });
  await run();
  await run();
  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(lines.length, 1, 'identical Stop hook repeats are deduplicated');
  const args = lines[0];
  const body = args[2];
  assert.ok(byteLength(body) > 3000, 'long reply is not cut at 2600 chars');
  assert.match(body, /长回复结尾/);
  assert.equal(args[args.indexOf('--turn-key') + 1], 'claude|claude-session-1|turn-uuid-1');
});

test('notify hooks: Antigravity same turn sends updated content to the bridge with the same turn-key', async () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'feishu-agent-notify.py');
  const binDir = tempDir('fb-agy-hook-');
  const calls = path.join(binDir, 'calls.jsonl');
  const fakeCli = path.join(binDir, 'feishu-bridge');
  fs.writeFileSync(
    fakeCli,
    `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
    { mode: 0o755 },
  );
  const transcript = path.join(binDir, 'agy.jsonl');
  const writeTranscript = (reply: string) =>
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ step_index: 433, created_at: '2026-12-25T13:22:36Z', type: 'USER_INPUT', content: '<USER_REQUEST>优化方向</USER_REQUEST>' }),
        JSON.stringify({ step_index: 444, type: 'PLANNER_RESPONSE', status: 'DONE', content: reply }),
      ].join('\n') + '\n',
      'utf8',
    );
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FEISHU_NOTIFY_DEDUP_FILE: path.join(binDir, 'dedup.json'),
  };
  delete env.FEISHU_HOOK_DRY_RUN;
  delete env.FEISHU_BRIDGE_TASK_ID;
  const run = () =>
    new Promise<void>((resolve, reject) => {
      const child = execFile('python3', [script, '--agent', 'antigravity'], { env }, (error) =>
        error ? reject(error) : resolve(),
      );
      child.stdin?.end(
        JSON.stringify({
          hookEventName: 'Stop',
          conversationId: 'agy-conv-9',
          cwd: '/workspace/demo',
          transcriptPath: transcript,
          terminationReason: 'NO_TOOL_CALL',
          error: '',
        }),
      );
    });
  writeTranscript('中间进展');
  await run();
  writeTranscript('最终结果');
  await run();
  writeTranscript('最终结果');
  await run();
  const lines = fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(lines.length, 2, 'updated content for the same turn is forwarded once; identical repeat is deduped');
  const key1 = lines[0][lines[0].indexOf('--turn-key') + 1];
  const key2 = lines[1][lines[1].indexOf('--turn-key') + 1];
  assert.equal(key1, key2);
  assert.equal(key1, 'antigravity|agy-conv-9|433:2026-12-25T13:22:36Z');
  assert.match(lines[0][2], /中间进展/);
  assert.match(lines[1][2], /最终结果/);
});

// ---------------------------------------------------------------------------
// v0.26.0: interactive choice cards (ask / AskUserQuestion hook)

test('bridge: ask choice card sends buttons, resolves on click and handles timeout/cancel/target', async () => {
  const { bridge, mock, home, ws } = await startBridge();
  const runtime = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  const base = `http://127.0.0.1:${runtime.port}`;
  const headers = { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' };
  const postAsk = async (body: any, timeoutMs = 6000) => {
    const res = await fetch(`${base}/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, body: await res.json() };
  };
  const getAsk = async (id: string) =>
    (await fetch(`${base}/ask/${id}`, { headers: { Authorization: `Bearer ${runtime.token}` } })).json();

  const created = await postAsk({
    question: '选择部署方案？',
    detail: '方案 A 更快，方案 B 更稳',
    options: [{ label: '方案 A', description: '快速上线' }, '方案 B'],
    workspace: ws,
    sessionId: 'ask-session-1234',
    wait: false,
    timeoutSeconds: 60,
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.ask.status, 'pending');
  const askId = created.body.ask.id as string;
  assert.match(askId, /^ask_/);
  const cardRecord = mock.records.find((r) => r.kind === 'send' && r.messageId === created.body.ask.messageIds[0]);
  assert.ok(cardRecord, 'choice card sent');
  const card = cardRecord!.card as any;
  const cardBody = cardText(card);
  assert.match(cardBody, /需要你选择/);
  assert.match(cardBody, /\*\*会话\*\*：`ask-session-1234`\n+\*\*需要你选择\*\*/);
  assert.match(card.header.title.content, /会话 ask-sess/);
  assert.match(cardBody, /选择部署方案/);
  assert.match(cardBody, /快速上线/);
  const actions = card.elements.filter((el: any) => el.tag === 'action').flatMap((el: any) => el.actions);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[0].value, { act: 'ask', askId, optionId: 'opt_1', index: 0 });
  assert.deepEqual(actions[1].value, { act: 'ask', askId, optionId: 'opt_2', index: 1 });
  // Choice cards trigger a strong Feishu urgent reminder by default (phone → sms → app).
  await waitFor(
    () => mock.urgentCalls.some((c) => c.messageId === created.body.ask.messageIds[0] && c.ok),
    3000,
    'ask card urgent reminder',
  );
  const firstUrgent = mock.urgentCalls.find((c) => c.messageId === created.body.ask.messageIds[0])!;
  assert.equal(firstUrgent.kind, 'phone');
  assert.deepEqual(firstUrgent.userIds, ['ou_owner']);

  const unauth = await mock.injectAction({
    operatorOpenId: 'ou_stranger',
    value: { act: 'ask', askId, optionId: 'opt_2', index: 1 },
  });
  assert.equal(unauth.toast?.type, 'error');
  assert.equal((await getAsk(askId)).ask.status, 'pending');

  const clicked = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    messageId: created.body.ask.messageIds[0],
    value: { act: 'ask', askId, optionId: 'opt_2', index: 1 },
  });
  assert.equal(clicked.toast?.type, 'success');
  assert.match(String(clicked.toast?.content), /方案 B/);
  assert.match(cardText((clicked.card as any).data), /已选择/);
  assert.match(cardText((clicked.card as any).data), /\*\*会话\*\*：`ask-session-1234`\n+\*\*问题\*\*/);
  assert.match(cardText((clicked.card as any).data), /方案 B/);
  const afterClick = (await getAsk(askId)).ask;
  assert.equal(afterClick.status, 'answered');
  assert.equal(afterClick.selected.label, '方案 B');
  assert.equal(afterClick.selected.operatorOpenId, 'ou_owner');

  const again = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    value: { act: 'ask', askId, optionId: 'opt_1', index: 0 },
  });
  assert.equal(again.toast?.type, 'warning');
  assert.match(String(again.toast?.content), /已经选择过/);
  assert.match(cardText((again.card as any).data), /方案 B/);

  const waiting = postAsk(
    { question: '继续执行吗？', options: ['继续', '停止'], workspace: ws, timeoutSeconds: 30 },
    8000,
  );
  await waitFor(
    () => mock.records.some((r) => r.kind === 'send' && /继续执行吗/.test(cardText(r.card))),
    5000,
    'second ask card',
  );
  const secondCard = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && /继续执行吗/.test(cardText(r.card)))!;
  const secondAskId = (secondCard.card as any).elements.find((el: any) => el.tag === 'action').actions[0].value
    .askId;
  const clicked2 = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    messageId: secondCard.messageId,
    value: { act: 'ask', askId: secondAskId, optionId: 'opt_1', index: 0 },
  });
  assert.equal(clicked2.toast?.type, 'success');
  const answered = await waiting;
  assert.equal(answered.status, 200);
  assert.equal(answered.body.status, 'answered');
  assert.equal(answered.body.ask.selected.label, '继续');

  const beforePatches = mock.records.length;
  const timedOut = await postAsk(
    { question: '超时测试', options: ['A', 'B'], workspace: ws, timeoutSeconds: 1 },
    6000,
  );
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.body.status, 'timeout');
  assert.equal(timedOut.body.ask.status, 'expired');
  await waitFor(
    () => mock.records.slice(beforePatches).some((r) => r.kind === 'patch' && /选择已过期/.test(cardText(r.card))),
    5000,
    'expired card patch',
  );

  const targeted = await postAsk({
    question: '指定群选择',
    options: ['OK'],
    target: 'oc_custom_chat',
    wait: false,
    timeoutSeconds: 60,
  });
  assert.equal(targeted.status, 200);
  const targetSend = mock.records.find(
    (r) =>
      r.kind === 'send' &&
      r.target?.receiveId === 'oc_custom_chat' &&
      /指定群选择/.test(cardText(r.card)),
  );
  assert.ok(targetSend, 'explicit target used');
  const cancel = await fetch(`${base}/ask/${targeted.body.ask.id}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.token}` },
  }).then((r) => r.json());
  assert.equal(cancel.ok, true);
  assert.equal(cancel.ask.status, 'cancelled');
  await waitFor(
    () => mock.records.some((r) => r.kind === 'patch' && /选择已取消/.test(cardText(r.card))),
    5000,
    'cancelled card patch',
  );
  await bridge.dispose();
});

test('bridge: ask urgent reminder falls back through sms/app and to a direct chat card', async () => {
  const { bridge, mock, ws } = await startBridge();
  // Phone urgent fails → sms succeeds; no direct-chat copy needed.
  mock.urgentFailures.add('phone');
  const r1 = await bridge.ask({
    question: '强提醒测试1',
    options: ['A', 'B'],
    workspace: ws,
    target: 'oc_group_chat',
    wait: false,
    timeoutSeconds: 60,
  });
  const card1 = r1.ask.messageIds[0];
  await waitFor(
    () => mock.urgentCalls.some((c) => c.messageId === card1 && c.kind === 'sms' && c.ok),
    3000,
    'sms urgent fallback',
  );
  assert.deepEqual(
    mock.urgentCalls.filter((c) => c.messageId === card1).map((c) => c.kind),
    ['phone', 'sms'],
  );
  assert.ok(
    !mock.records.some((r) => r.kind === 'send' && r.target?.receiveIdType === 'open_id' && /强提醒测试1/.test(cardText(r.card))),
    'no direct copy when urgent succeeds on the group card',
  );

  // All urgent levels fail on the group card → send a direct chat copy and urgent it there.
  mock.urgentFailures.clear();
  mock.urgentFailCount = 3;
  const before = mock.records.length;
  const r2 = await bridge.ask({
    question: '强提醒测试2',
    options: ['A', 'B'],
    workspace: ws,
    target: 'oc_group_chat_2',
    wait: false,
    timeoutSeconds: 60,
  });
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some(
          (r) =>
            r.kind === 'send' &&
            r.target?.receiveIdType === 'open_id' &&
            r.target?.receiveId === 'ou_owner' &&
            /强提醒测试2/.test(cardText(r.card)),
        ),
    3000,
    'direct chat fallback card',
  );
  const direct = mock.records
    .slice(before)
    .find(
      (r) =>
        r.kind === 'send' &&
        r.target?.receiveIdType === 'open_id' &&
        /强提醒测试2/.test(cardText(r.card)),
    )!;
  await waitFor(
    () => mock.urgentCalls.some((c) => c.messageId === direct.messageId && c.kind === 'phone' && c.ok),
    3000,
    'direct chat urgent',
  );
  const groupCalls = mock.urgentCalls.filter((c) => c.messageId === r2.ask.messageIds[0]);
  assert.deepEqual(groupCalls.map((c) => c.kind), ['phone', 'sms', 'app']);
  assert.ok(groupCalls.every((c) => !c.ok));
  await bridge.dispose();
});

test('cli: feishu-bridge ask sends a choice card, blocks for the click and prints the selected option', async () => {
  const { bridge, mock, home, ws } = await startBridge();
  const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const env: Record<string, string | undefined> = { ...process.env, FEISHU_BRIDGE_HOME: home, ...extraEnv };
      for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) {
        if (!(key in extraEnv)) delete env[key];
      }
      execFile(
        process.execPath,
        [cliPath, ...args],
        { env: env as NodeJS.ProcessEnv },
        (error, stdout, stderr) => {
          resolve({ code: error ? Number((error as any).code) || 1 : 0, stdout, stderr });
        },
      );
    });
  const pending = runCli([
    'ask',
    '发布方式？',
    '--option',
    '直接发布|立即上线',
    '--option',
    '先灰度',
    '--workspace',
    ws,
  ]);
  await waitFor(
    () => mock.records.some((r) => r.kind === 'send' && /发布方式/.test(cardText(r.card))),
    8000,
    'cli ask card',
  );
  const send = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && /发布方式/.test(cardText(r.card)))!;
  const card = send.card as any;
  assert.match(cardText(card), /直接发布/);
  assert.match(cardText(card), /立即上线/);
  const action = card.elements.find((el: any) => el.tag === 'action').actions[0];
  await mock.injectAction({ operatorOpenId: 'ou_owner', messageId: send.messageId, value: action.value });
  const done = await pending;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /用户已在飞书选择：直接发布/);
  const status = await runCli(['ask-status', String(action.value.askId), '--json']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).ask.selected.label, '直接发布');

  // Without --session-id the CLI picks up the invoking agent's session id from the environment.
  const envAsk = await runCli(
    ['ask', '带环境会话的问题？', '--option', '好', '--option', '不', '--workspace', ws, '--no-wait'],
    { CLAUDE_CODE_SESSION_ID: 'cli-env-session-1' },
  );
  assert.equal(envAsk.code, 0, envAsk.stderr);
  await waitFor(
    () => mock.records.some((r) => r.kind === 'send' && /带环境会话的问题/.test(cardText(r.card))),
    8000,
    'cli env ask card',
  );
  const envCard = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && /带环境会话的问题/.test(cardText(r.card)))!;
  assert.match(
    cardText(envCard.card),
    /\*\*会话\*\*：`cli-env-session-1`\n+\*\*需要你选择\*\*：带环境会话的问题/,
  );

  // --timeout 0 means the card never expires and the card omits the deadline line.
  const noExpire = await runCli([
    'ask',
    '永不过期检查？',
    '--option',
    '好',
    '--option',
    '不',
    '--workspace',
    ws,
    '--timeout',
    '0',
    '--no-wait',
    '--json',
  ]);
  assert.equal(noExpire.code, 0, noExpire.stderr);
  const noExpireJson = JSON.parse(noExpire.stdout);
  assert.equal(noExpireJson.ask.expiresAt, 0);
  const noExpireCard = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && /永不过期检查/.test(cardText(r.card)))!;
  assert.doesNotMatch(cardText(noExpireCard.card), /截止/);

  const timedOut = await runCli([
    'ask',
    '没人选',
    '--option',
    'A',
    '--option',
    'B',
    '--workspace',
    ws,
    '--timeout',
    '1',
  ]);
  assert.equal(timedOut.code, 3);
  assert.match(timedOut.stderr, /等待飞书选择超时/);
  await bridge.dispose();
});

test('bridge: deferred ask is sent after the task result and answering resumes the session', async () => {
  const { bridge, mock, home, ws } = await startBridge({ notifyFinishMinSeconds: 0 });
  const task = bridge.tasks.enqueue({
    prompt: 'deferred result task',
    workspacePath: ws,
    agent: 'custom',
    source: 'feishu',
    chatId: 'oc_chat',
    scopeId: 'oc_chat',
  });
  const askRes = await bridge.ask({
    question: '是否提交当前改动？',
    options: ['提交并推送（git commit + git push）', '仅提交（git commit，不 push）', '暂不提交'],
    workspace: ws,
    taskId: task.id,
    agent: 'custom',
    deferUntilResult: true,
    timeoutSeconds: 1,
  });
  assert.equal(askRes.status, 'deferred');
  assert.equal(askRes.ask.deferred, true);
  assert.ok(
    !mock.records.some((r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card))),
    'deferred card must not be sent before the task result',
  );
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 8000, 'deferred task succeeded');
  await waitFor(
    () => mock.records.some((r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card))),
    5000,
    'deferred ask card sent after result',
  );
  const finished = bridge.tasks.getTask(task.id)!;
  const finalPatchIndex = mock.records.findIndex(
    (r) =>
      r.kind === 'patch' &&
      r.messageId === finished.cardMessageId &&
      /结果：deferred result task 完成/.test(cardText(r.card)),
  );
  const askSendIndex = mock.records.findIndex(
    (r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card)),
  );
  assert.ok(finalPatchIndex >= 0, 'final result card patch recorded');
  assert.ok(askSendIndex > finalPatchIndex, 'deferred ask card is sent after the final result patch');

  const askRecord = mock.records[askSendIndex];
  const actions = (askRecord.card as any).elements
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => e.actions);
  const commitAskId = String(actions[0].value.askId);
  // Commit confirmation cards never expire, even when a short timeout was passed.
  assert.doesNotMatch(cardText(askRecord.card), /截止/);
  const savedAsks = JSON.parse(fs.readFileSync(path.join(home, 'data', 'asks.json'), 'utf8'));
  assert.equal(savedAsks[commitAskId].expiresAt, 0);
  assert.equal(savedAsks[commitAskId].timeoutSeconds, 0);
  assert.equal(savedAsks[commitAskId].status, 'pending');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const stillPending = JSON.parse(fs.readFileSync(path.join(home, 'data', 'asks.json'), 'utf8'));
  assert.equal(stillPending[commitAskId].status, 'pending');
  const clicked = await mock.injectAction({
    operatorOpenId: 'ou_owner',
    messageId: askRecord.messageId,
    value: actions[0].value,
  });
  assert.equal(clicked.toast?.type, 'success');
  await waitFor(() => bridge.tasks.tasks.length === 2, 3000, 'follow-up task after selecting option');
  const followup = bridge.tasks.tasks[1];
  assert.match(followup.prompt, /用户已在飞书选择卡片中选择：「提交并推送（git commit \+ git push）」/);
  assert.match(followup.prompt, /是否提交当前改动/);
  assert.equal(followup.workspace, ws);
  assert.equal(followup.agent, 'custom');
  assert.equal(followup.chatId, 'oc_chat');
  assert.equal(followup.resumeSessionId, finished.sessionId);
  await waitFor(() => bridge.tasks.getTask(followup.id)?.status === 'succeeded', 8000, 'follow-up task done');
  await bridge.dispose();
});

test('cli: commit confirmation ask inside a task auto-defers until the result is sent', async () => {
  const { bridge, mock, home, ws } = await startBridge();
  const longTask = bridge.tasks.enqueue({
    prompt: 'LONG cli deferred',
    workspacePath: ws,
    agent: 'custom',
    source: 'feishu',
    chatId: 'oc_chat',
    scopeId: 'oc_chat',
  });
  await waitFor(() => bridge.tasks.getTask(longTask.id)?.status === 'running', 5000, 'long task running');
  const env: Record<string, string | undefined> = {
    ...process.env,
    FEISHU_BRIDGE_HOME: home,
    FEISHU_BRIDGE_TASK_ID: String(longTask.id),
  };
  for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) {
    delete env[key];
  }
  const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [
        cliPath,
        'ask',
        '是否提交当前改动？',
        '--option',
        '提交并推送（git commit + git push）',
        '--option',
        '仅提交（git commit，不 push）',
        '--option',
        '暂不提交',
        '--workspace',
        ws,
      ],
      { env: env as NodeJS.ProcessEnv, timeout: 5000 },
      (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code) || 1 : 0, stdout, stderr }),
    );
  });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /已登记选择卡片 ask_/);
  assert.match(res.stdout, /将在本条任务结果发送后推送/);
  assert.ok(
    !mock.records.some((r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card))),
    'auto-deferred commit card must not be sent before the result',
  );
  const deferredAsks = JSON.parse(fs.readFileSync(path.join(home, 'data', 'asks.json'), 'utf8'));
  const commitAsk = Object.values(deferredAsks).find((a: any) => /是否提交当前改动/.test(a.question)) as any;
  assert.equal(commitAsk.timeoutSeconds, 0);
  assert.equal(commitAsk.expiresAt, 0);
  bridge.stopTask(longTask.id);
  await waitFor(() => bridge.tasks.getTask(longTask.id)?.status === 'stopped', 5000, 'long task stopped');
  await bridge.dispose();
});

test('bridge: pending commit confirmation card survives a daemon reload and stays clickable', async () => {
  const { bridge, mock, home, ws, settings, workspaces } = await startBridge({ notifyFinishMinSeconds: 0 });
  const task = bridge.tasks.enqueue({
    prompt: 'reload commit card task',
    workspacePath: ws,
    agent: 'custom',
    source: 'feishu',
    chatId: 'oc_chat',
    scopeId: 'oc_chat',
  });
  await bridge.ask({
    question: '是否提交当前改动？',
    options: ['提交并推送（git commit + git push）', '暂不提交'],
    workspace: ws,
    taskId: task.id,
    agent: 'custom',
    deferUntilResult: true,
    timeoutSeconds: 1,
  });
  await waitFor(
    () => mock.records.some((r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card))),
    5000,
    'commit card sent after result',
  );
  const sent = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'send' && /是否提交当前改动/.test(cardText(r.card)))!;
  const action = (sent.card as any).elements
    .find((e: any) => e.tag === 'action')
    .actions[0];
  const askId = String(action.value.askId);
  await waitFor(() => bridge.tasks.getTask(task.id)?.status === 'succeeded', 8000, 'origin task succeeded');
  await bridge.dispose();

  // Simulate daemon hot-restart: load asks.json from disk in a fresh bridge instance.
  const bridge2 = new Bridge({
    homeDir: home,
    userHomeDir: home,
    getSettings: () => ({ ...settings, apiPort: settings.apiPort + 1 }),
    getWorkspaces: () => workspaces,
    log: () => undefined,
  });
  cleanups.push(() => bridge2.dispose());
  await bridge2.start();
  const mock2 = bridge2.transport as MockTransport;
  await waitFor(
    () =>
      mock2.records.some(
        (r) => r.kind === 'patch' && r.messageId === sent.messageId && !/截止/.test(cardText(r.card)),
      ),
    3000,
    'revived commit card patched without deadline',
  );
  const clicked = await mock2.injectAction({
    operatorOpenId: 'ou_owner',
    messageId: sent.messageId,
    value: action.value,
  });
  assert.equal(clicked.toast?.type, 'success');
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'data', 'asks.json'), 'utf8'));
  assert.equal(stored[askId].status, 'answered');
  assert.equal(stored[askId].selected.label, '提交并推送（git commit + git push）');
  await waitFor(() => bridge2.tasks.tasks.length >= 2, 5000, 'follow-up task after reload');
  await bridge2.dispose();
});

test('ask hook: AskUserQuestion routes options to feishu-bridge ask and returns the chosen option', () => {
  const script = path.join(here, '..', 'scripts', 'feishu-ask-hook.py');
  const binDir = tempDir('fb-ask-bin-');
  const cli = path.join(binDir, 'feishu-bridge');
  const calls = path.join(binDir, 'calls.jsonl');
  const mode = path.join(binDir, 'mode');
  fs.writeFileSync(
    cli,
    [
      '#!/bin/sh',
      'python3 - "$@" <<\'PY\'',
      'import json, os, sys',
      'open(os.environ["CALLS"], "a", encoding="utf-8").write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\\n")',
      'if open(os.environ["MODE"], encoding="utf-8").read().strip() == "fail":',
      '    sys.exit(1)',
      'print(json.dumps({"ok": True, "status": "answered", "ask": {"id": "ask_fake", "selected": {"label": "方案 B"}}}, ensure_ascii=False))',
      'PY',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.writeFileSync(mode, 'ok');
  const payload = {
    session_id: 'sess-hook',
    cwd: '/tmp/proj',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [
        {
          header: '部署方案',
          question: '如何上线？',
          multiSelect: false,
          options: [
            { label: '方案 A', description: '立即上线' },
            { label: '方案 B', description: '先灰度' },
          ],
        },
      ],
    },
  };
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    CALLS: calls,
    MODE: mode,
    CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
  };
  const out = execFileSync('python3', [script], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /方案 B/);
  assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /部署方案/);
  const callArgs = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[0]) as string[];
  assert.equal(callArgs[0], 'ask');
  assert.ok(callArgs.includes('方案 A|立即上线'));
  assert.ok(callArgs.includes('方案 B|先灰度'));
  const sourceIdx = callArgs.indexOf('--source');
  assert.equal(callArgs[sourceIdx + 1], 'vscode');

  const other = execFileSync('python3', [script], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
    env,
    encoding: 'utf8',
  });
  assert.equal(other.trim(), '');
  const multi = JSON.parse(JSON.stringify(payload));
  multi.tool_input.questions[0].multiSelect = true;
  const multiOut = execFileSync('python3', [script], { input: JSON.stringify(multi), env, encoding: 'utf8' });
  assert.equal(multiOut.trim(), '');

  fs.writeFileSync(mode, 'fail');
  const failOut = execFileSync('python3', [script], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  assert.equal(failOut.trim(), '');
});

// ---------------------------------------------------------------------------
// v0.23.0: standalone execution core (daemon / sidecar)

test('daemon: standalone core serves HTTP API, runs virtual-workspace tasks, notifies and updates settings', async () => {
  const home = tempDir('fb-daemon-home-');
  const ws = tempDir('fb-daemon-ws-');
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.writeFileSync(path.join(home, 'data', 'extra-workspaces.json'), JSON.stringify([{ name: 'demo', path: ws }]));
  const settings = makeSettings({
    apiPort: 21000 + Math.floor(Math.random() * 20000),
    transport: 'mock',
    allowedOpenIds: ['ou_owner'],
    customCommand: process.execPath,
    customArgs: [fakeAgent, '{prompt}'],
  });
  writeDaemonSettings(home, settings);
  const logs: string[] = [];
  const host = new DaemonHost({ homeDir: home, log: (line) => logs.push(line) });
  cleanups.push(() => host.dispose());
  await host.start();

  const runtime = readDaemonRuntime(home);
  assert.ok(runtime && runtime.daemon === true, 'daemon runtime advertised');
  assert.equal(runtime?.version, BRIDGE_VERSION);
  const client = new DaemonClient(home);
  await client.refreshNow();
  assert.equal(client.connState, 'mock');
  assert.equal(client.canNotify(), true);
  assert.ok(
    (client.status as any).workspaces.some((w: any) => path.resolve(w.path) === path.resolve(ws)),
    'daemon exposes extra virtual workspace',
  );

  const task = await client.dispatchLocalTask('daemon hello', { workspace: ws, source: 'vscode' });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await client.refreshNow();
    const cur = client.tasks.getTask(task.id);
    if (cur?.status === 'succeeded' || cur?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const done = client.tasks.getTask(task.id);
  assert.equal(done?.status, 'succeeded');
  assert.match(String(done?.result), /结果：daemon hello 完成/);
  const detail = await client.getTaskDetail(task.id);
  assert.ok(detail && /daemon hello/.test(detail.log), 'full log fetched over HTTP');

  const sent = await client.notify({
    title: '执行核心测试',
    body: 'hello from daemon',
    level: 'success',
    workspace: ws,
    taskSummary: 'daemon test',
  });
  assert.ok(String(sent.messageId).startsWith('mock-msg-'));
  const outbox = fs.readFileSync(path.join(home, 'data', 'mock-outbox.jsonl'), 'utf8');
  assert.match(outbox, /执行核心测试/);

  await client.updateSettings(makeSettings({ ...settings, maxConcurrentTasks: 2 }));
  assert.equal(host.settings.maxConcurrentTasks, 2);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'data', 'daemon-settings.json'), 'utf8'));
  assert.equal(saved.maxConcurrentTasks, 2);
  await host.dispose();
  assert.equal(readDaemonRuntime(home), null, 'runtime.json removed after shutdown');
});

test('daemon: routes tasks for a registered window workspace to that WindowAgent', async () => {
  const home = tempDir('fb-daemon-win-');
  const ws = tempDir('fb-daemon-winws-');
  fs.writeFileSync(path.join(ws, 'README.md'), '# win\n');
  const agent = new WindowAgent({
    homeDir: home,
    windowId: 'w-test-1',
    getWorkspaces: () => [{ name: 'winws', path: ws }],
    log: () => undefined,
    deliverClaudeChat: async () => ({ ok: true, mode: 'panel-input' }),
  });
  cleanups.push(() => agent.stop());
  await agent.start();
  const settings = makeSettings({
    apiPort: 21000 + Math.floor(Math.random() * 20000),
    transport: 'mock',
    allowedOpenIds: ['ou_owner'],
    customCommand: process.execPath,
    customArgs: [fakeAgent, '{prompt}'],
  });
  writeDaemonSettings(home, settings);
  const host = new DaemonHost({ homeDir: home, log: () => undefined });
  cleanups.push(() => host.dispose());
  await host.start();
  const client = new DaemonClient(home);
  await client.refreshNow();
  const listed = (client.status as any).workspaces.find((w: any) => path.resolve(w.path) === path.resolve(ws));
  assert.ok(listed, 'window workspace visible to daemon');
  assert.equal(listed.windowId, 'w-test-1');
  const task = await client.dispatchLocalTask('routed via window', { workspace: ws, source: 'vscode' });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await client.refreshNow();
    const cur = client.tasks.getTask(task.id);
    if (cur?.status === 'succeeded' || cur?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 120));
  }
  const done = client.tasks.getTask(task.id);
  assert.equal(done?.status, 'succeeded', `routed task status ${done?.status}: ${done?.error ?? ''}`);
  assert.match(String(done?.result), /结果：routed via window 完成/);
  await host.dispose();
});

test('daemon: dist/daemon.js starts standalone, writes daemon runtime, and exits cleanly on SIGTERM', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const daemonEntry = path.join(here, '..', 'dist', 'daemon.js');
  assert.ok(fs.existsSync(daemonEntry), 'dist/daemon.js missing — run npm run build first');
  const home = tempDir('fb-daemon-proc-');
  writeDaemonSettings(
    home,
    makeSettings({
      apiPort: 21000 + Math.floor(Math.random() * 20000),
      transport: 'mock',
      allowedOpenIds: ['ou_owner'],
    }),
  );
  const child = spawn(process.execPath, [daemonEntry, '--home', home], {
    stdio: 'ignore',
    env: { ...process.env, FEISHU_BRIDGE_HOME: home, FEISHU_BRIDGE_DAEMON_IDLE_MS: '0' },
  });
  cleanups.push(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  });
  const client = new DaemonClient(home);
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    const rt = readDaemonRuntime(home);
    if (rt && rt.daemon === true && rt.pid === child.pid) {
      try {
        await client.refreshNow();
        if (client.connState === 'mock') {
          ready = true;
          break;
        }
      } catch {
        /* still starting */
      }
    }
  }
  assert.equal(ready, true, 'daemon child did not become ready');
  assert.equal(readDaemonRuntime(home)?.version, BRIDGE_VERSION);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.equal(readDaemonRuntime(home), null, 'runtime.json removed after SIGTERM');
});

test('workspace isolation: terminal-cli group never collides with a real workspace sharing the same latest cwd path', async () => {
  const wsAlpha = tempDir('fb-key-alpha-');
  const { bridge, mock, workspaces } = await startBridge(
    { allowGroupChats: true },
    {
      extraWorkspaces: [
        { name: 'alpha', path: wsAlpha },
        { name: 'terminal-cli', path: wsAlpha, virtual: true },
      ],
    },
  );
  // Make sure the real workspace is discoverable by the task manager and the terminal-cli
  // virtual workspace deliberately shares its path (latest terminal cwd == alpha).
  assert.ok(workspaces.some((w) => w.name === 'terminal-cli' && w.path === wsAlpha));
  const groupA = { chatId: 'oc_group_alpha', chatType: 'group', mentionedBot: true };
  const groupT = { chatId: 'oc_group_term', chatType: 'group', mentionedBot: true };
  await mock.injectMessage(incoming('/notify on', groupA));
  await mock.injectMessage(incoming('/notify on', groupT));
  await waitFor(
    () => mock.records.filter((r) => cardText(r.card).includes('已开启本群通知')).length >= 2,
    3000,
    'notify on',
  );
  await mock.injectMessage(incoming('/ws alpha', groupA));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'groupA -> alpha');
  await mock.injectMessage(incoming('/ws terminal-cli', groupT));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('已切换工作区'), 3000, 'term -> terminal-cli');

  // Task sent in the terminal-cli group must resolve to the virtual terminal-cli workspace
  // (not the real alpha workspace that happens to share the current terminal cwd).
  const termMsg = incoming('terminal cli isolated task', groupT);
  await mock.injectMessage(termMsg);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'terminal cli isolated task' && t.status === 'succeeded'),
    10000,
    'terminal task done',
  );
  const termTask = bridge.tasks.tasks.find((t) => t.prompt === 'terminal cli isolated task')!;
  assert.equal(termTask.workspaceName, 'terminal-cli');
  assert.equal(termTask.workspaceKey, '@terminal-cli');
  assert.equal(termTask.workspace, wsAlpha);
  assert.equal(termTask.windowId, undefined);
  const termCards = mock.records.filter((r) => cardText(r.card).includes('terminal cli isolated task'));
  assert.ok(termCards.some((r) => r.kind === 'reply' && r.replyTo === termMsg.messageId), 'card replied in terminal-cli group');
  assert.ok(
    !termCards.some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_group_alpha'),
    'terminal-cli task card must not leak into the real alpha group',
  );

  // Task sent in the real alpha group must not mirror into the terminal-cli group even
  // though both workspaces currently resolve to the same path.
  const alphaMsg = incoming('alpha isolated task', groupA);
  await mock.injectMessage(alphaMsg);
  await waitFor(
    () => bridge.tasks.tasks.some((t) => t.prompt === 'alpha isolated task' && t.status === 'succeeded'),
    10000,
    'alpha task done',
  );
  const alphaTask = bridge.tasks.tasks.find((t) => t.prompt === 'alpha isolated task')!;
  assert.equal(alphaTask.workspaceName, 'alpha');
  assert.equal(alphaTask.workspaceKey, wsAlpha);
  const alphaCards = mock.records.filter((r) => cardText(r.card).includes('alpha isolated task'));
  assert.ok(alphaCards.some((r) => r.kind === 'reply' && r.replyTo === alphaMsg.messageId), 'card replied in alpha group');
  assert.ok(
    !alphaCards.some((r) => r.kind === 'send' && r.target?.receiveId === 'oc_group_term'),
    'real workspace task card must not leak into the terminal-cli group',
  );

  // A terminal-sourced completion notification still reaches both alpha and terminal-cli
  // groups when the terminal-cli cwd matches alpha (existing documented behavior).
  const base = mock.records.length;
  await bridge.notify({ title: 'terminal codex', body: 'done', workspace: wsAlpha, agent: 'codex', source: 'terminal' });
  const notified = mock.records
    .slice(base)
    .filter((r) => r.kind === 'send' && r.target?.receiveIdType === 'chat_id')
    .map((r) => r.target!.receiveId)
    .sort();
  assert.deepEqual(notified, ['oc_group_alpha', 'oc_group_term']);
  await bridge.dispose();
});

function localIso(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

test('session aliases: stale Claude/Codex sessions resolve through switch prompts and chained switches', () => {
  const home = tempDir('fb-alias-');
  const ws = tempDir('fb-alias-ws-');
  const switchedAt = Date.now() - 60_000;
  const oldId = '11111111-1111-4111-8111-111111111111';
  const midId = '22222222-2222-4222-8222-222222222222';
  const newId = '33333333-3333-4333-8333-333333333333';
  const projectDir = claudeProjectDir(ws, path.join(home, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  const claudeLine = (sessionId: string, text: string, ts: number) =>
    JSON.stringify({
      type: 'user',
      sessionId,
      cwd: ws,
      timestamp: new Date(ts).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
  fs.writeFileSync(path.join(projectDir, `${oldId}.jsonl`), claudeLine(oldId, 'old task', switchedAt - 600_000) + '\n');
  fs.writeFileSync(
    path.join(projectDir, `${midId}.jsonl`),
    claudeLine(
      midId,
      `你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换。旧会话完整记录：/tmp/${oldId}.jsonl`,
      switchedAt + 4000,
    ) + '\n',
  );
  fs.writeFileSync(
    path.join(projectDir, `${newId}.jsonl`),
    claudeLine(
      newId,
      `你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换。旧会话完整记录：/tmp/${midId}.jsonl`,
      switchedAt + 80_000,
    ) + '\n',
  );
  const stateDir = path.join(home, '.local', 'state', 'agent-brain');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'switch.json'),
    JSON.stringify({
      auto_switched: {
        [`claude|${ws}|${oldId}`]: {
          agent: 'claude',
          project: ws,
          session_id: oldId,
          at: localIso(switchedAt),
          launch: { mode: 'in-terminal', status: 'launched' },
        },
      },
    }),
  );
  const claudeAlias = resolveSessionAlias({ sessionId: oldId, workspace: ws, agent: 'claude', homeDir: home });
  assert.ok(claudeAlias);
  assert.equal(claudeAlias!.to, newId);
  assert.deepEqual(claudeAlias!.chain, [oldId, midId, newId]);
  assert.equal(claudeAlias!.detectedBy, 'switch-state+transcript');

  // Codex: same switch prompt link, read from ~/.codex/sessions YYYY/MM/DD/rollout-*.jsonl.
  const codexRoot = path.join(home, '.codex', 'sessions');
  const codexDay = path.join(codexRoot, '2026', '12', '26');
  fs.mkdirSync(codexDay, { recursive: true });
  const codexOld = '44444444-4444-4444-8444-444444444444';
  const codexNew = '55555555-5555-4555-8555-555555555555';
  const codexFile = path.join(codexDay, `rollout-2026-12-26T00-01-27-${codexNew}.jsonl`);
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({
        timestamp: new Date(switchedAt).toISOString(),
        type: 'session_meta',
        payload: { session_id: codexNew, cwd: ws, timestamp: new Date(switchedAt).toISOString() },
      }),
      JSON.stringify({
        timestamp: new Date(switchedAt + 5000).toISOString(),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `你是接手 codex 工作的 Codex 会话。上下文过长自动切换。旧会话完整记录：/tmp/${codexOld}.jsonl`,
            },
          ],
        },
      }),
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(stateDir, 'switch.json'),
    JSON.stringify({
      auto_switched: {
        [`codex|${ws}|${codexOld}`]: {
          agent: 'codex',
          project: ws,
          session_id: codexOld,
          at: localIso(switchedAt),
          launch: { mode: 'terminal', status: 'launched' },
        },
      },
    }),
  );
  const codexAlias = resolveSessionAlias({ sessionId: codexOld, workspace: ws, agent: 'codex', homeDir: home });
  assert.ok(codexAlias);
  assert.equal(codexAlias!.to, codexNew);
  assert.equal(resolveSessionAlias({ sessionId: codexNew, workspace: ws, agent: 'codex', homeDir: home }), undefined);
});

test('bridge: quoting an old completion card redirects to the new session after a context switch', async () => {
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, home, ws } = await startBridge(
    {},
    {
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'terminal-input' };
      },
    },
  );
  const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const newId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const sent = await bridge.notify({
    title: 'Claude Code 完成（终端） · demo',
    body: 'ok',
    workspace: ws,
    sessionId: oldId,
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  const projectDir = claudeProjectDir(ws, path.join(home, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, `${newId}.jsonl`),
    JSON.stringify({
      type: 'user',
      sessionId: newId,
      cwd: ws,
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换。旧会话完整记录：/tmp/${oldId}.jsonl`,
          },
        ],
      },
    }) + '\n',
  );
  const before = mock.records.length;
  await mock.injectMessage({ ...incoming('继续刚才的任务'), quotedMessageId: sent.messageId });
  await waitFor(() => calls.length === 1, 5000, 'redirected terminal delivery');
  assert.equal(calls[0].sessionId, newId, 'delivered to the successor session');
  assert.equal(calls[0].prompt, '继续刚才的任务');
  const newCard = await bridge.notify({
    title: 'Claude Code 完成（终端） · demo',
    body: 'new ok',
    workspace: ws,
    sessionId: newId,
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(newCard.messageId);
  await waitFor(
    () =>
      mock.records
        .slice(before)
        .some((r) => r.kind === 'reply' && cardText(r.card).includes('已投递到终端会话')),
    5000,
    'redirected delivery ack',
  );
  const ack = mock.records
    .slice(before)
    .filter((r) => r.kind === 'reply')
    .map((r) => cardText(r.card))
    .join('\n');
  assert.match(ack, /已自动投递到新会话/);
  assert.match(ack, new RegExp(oldId.slice(0, 8)));
  assert.match(ack, new RegExp(newId.slice(0, 8)));
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'data', 'quoted-contexts.json'), 'utf8')) as any;
  assert.equal(stored[sent.messageId].sessionId, newId);
  assert.equal(stored[sent.messageId].redirectedFrom, oldId);
  assert.equal(stored[newCard.messageId].sessionId, newId);
  assert.equal(stored[newCard.messageId].redirectedFrom, undefined, 'new-session card is not marked as redirected');
  assert.equal(bridge.tasks.tasks.length, 0, 'redirected delivery must not create a headless task');

  // Quoting the same (already redirected) card again uses the new session directly.
  await mock.injectMessage({ ...incoming('再补一句'), quotedMessageId: sent.messageId });
  await waitFor(() => calls.length === 2, 5000, 'second delivery to redirected session');
  assert.equal(calls[1].sessionId, newId);
  await bridge.dispose();
});


test('bridge: quoted session redirect works when bridge data home differs from real user home', async () => {
  const userHome = tempDir('fb-userhome-');
  const calls: QuotedDeliveryRequest[] = [];
  const { bridge, mock, ws } = await startBridge(
    {},
    {
      userHomeDir: userHome,
      deliverClaudeChat: async (request) => {
        calls.push(request);
        return { ok: true, mode: 'terminal-input' };
      },
    },
  );
  const oldId = '92f5fd04-4f53-4927-aacf-8b9852ad3e35';
  const newId = '695f09b4-3964-4c8c-b40b-8835898bc7ee';
  const projectDir = claudeProjectDir(ws, path.join(userHome, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, `${newId}.jsonl`),
    JSON.stringify({
      type: 'user',
      sessionId: newId,
      cwd: ws,
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换。旧会话完整记录：/tmp/${oldId}.jsonl`,
          },
        ],
      },
    }) + '\n',
  );
  const brainState = path.join(userHome, '.local', 'state', 'agent-brain');
  fs.mkdirSync(brainState, { recursive: true });
  fs.writeFileSync(
    path.join(brainState, 'switch.json'),
    JSON.stringify({
      auto_switched: {
        [`claude|${ws}|${oldId}`]: {
          agent: 'claude',
          project: ws,
          session_id: oldId,
          at: new Date().toISOString(),
        },
      },
    }),
  );
  const sent = await bridge.notify({
    title: 'Claude Code 完成 · demo',
    body: 'old result',
    workspace: ws,
    sessionId: oldId,
    agent: 'claude',
    source: 'terminal',
  });
  assert.ok(sent.messageId);
  await mock.injectMessage({ ...incoming('继续刚才的任务'), quotedMessageId: sent.messageId });
  await waitFor(() => calls.length === 1, 5000, 'redirected delivery using user home');
  assert.equal(calls[0].sessionId, newId);
  const stored = JSON.parse(fs.readFileSync(path.join(bridge.homeDir, 'data', 'quoted-contexts.json'), 'utf8')) as any;
  assert.equal(stored[sent.messageId].sessionId, newId);
  assert.equal(stored[sent.messageId].redirectedFrom, oldId);
  await bridge.dispose();
});

test('bridge: normal messages refresh stale workspace session mapping to the context-switch successor', async () => {
  const userHome = tempDir('fb-userhome-msg-');
  const binDir = tempDir('fb-bin-alias-');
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
  const oldId = '92f5fd04-4f53-4927-aacf-8b9852ad3e35';
  const newId = '695f09b4-3964-4c8c-b40b-8835898bc7ee';
  const { bridge, mock, ws } = await startBridge({ agent: 'claude' }, { userHomeDir: userHome });
  const projectDir = claudeProjectDir(ws, path.join(userHome, '.claude', 'projects'));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, `${newId}.jsonl`),
    JSON.stringify({
      type: 'user',
      sessionId: newId,
      cwd: ws,
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换。旧会话完整记录：/tmp/${oldId}.jsonl`,
          },
        ],
      },
    }) + '\n',
  );
  const brainState = path.join(userHome, '.local', 'state', 'agent-brain');
  fs.mkdirSync(brainState, { recursive: true });
  fs.writeFileSync(
    path.join(brainState, 'switch.json'),
    JSON.stringify({
      auto_switched: {
        [`claude|${ws}|${oldId}`]: {
          agent: 'claude',
          project: ws,
          session_id: oldId,
          at: new Date().toISOString(),
        },
      },
    }),
  );
  bridge.tasks.setSessionId('oc_chat', ws, 'claude', oldId);
  await mock.injectMessage(incoming('什么状态了'));
  await waitFor(() => bridge.tasks.tasks.length === 1, 5000, 'task enqueued');
  const task = bridge.tasks.tasks[0];
  assert.equal(task.resumedSessionId, newId);
  await waitFor(() => ['succeeded', 'failed'].includes(task.status), 10000, 'aliased task finished');
  assert.equal(bridge.tasks.getSessionId('oc_chat', ws, 'claude'), newId);
  await bridge.dispose();
});

test('quota: report formats remaining/reset times and /quota + panel button return the card', async () => {
  const now = new Date(2026, 11, 27, 12, 0, 0).getTime();
  const at = (hours: number) => Math.floor((now + hours * 3600_000) / 1000);
  const data = {
    schema: 2,
    fetched_at: Math.floor(now / 1000),
    codex: [
      {
        name: 'main',
        active: true,
        email: 'secret-user@example.com',
        plan: 'plus',
        error: null,
        five_hour: { remaining_percent: 98, resets_at: at(2.5) },
        weekly: { remaining_percent: 4, resets_at: at(72) },
        limit_reached: false,
      },
      {
        name: 'acc2',
        active: false,
        email: 'other@example.com',
        plan: 'plus',
        error: null,
        five_hour: { remaining_percent: 0, resets_at: at(1) },
        weekly: { remaining_percent: 69, resets_at: at(24 * 6 + 13) },
        limit_reached: true,
      },
    ],
    claude: {
      label: 'Claude',
      error: null,
      five_hour: { remaining_percent: 99, resets_at: at(3) },
      weekly: { remaining_percent: 29, resets_at: at(24 * 3 + 4) },
      monthly: { remaining_percent: 52, resets_at: at(24 * 21 + 13) },
    },
    antigravity: {
      label: 'Antigravity',
      error: null,
      groups: {
        gemini: {
          five_hour: { remaining_percent: 100, resets_at: at(5) },
          weekly: { remaining_percent: 70, resets_at: at(48) },
        },
        claude: { weekly: { remaining_percent: 29, resets_at: at(24 * 3 + 6) } },
      },
    },
    gemini: { error: '未登录（先运行 gemini 完成登录）' },
    qwen: { error: '未登录（Qwen Code 未登录）' },
    copilot: { note: '已安装（GitHub Copilot 未提供个人额度查询接口）' },
    cline: { plan: { name: 'Cline Pass (Monthly)', current_period_end: at(20) }, balance: 0 },
  };
  const report = buildQuotaReport(data, now);
  assert.match(report.text, /\*\*Codex\*\*/);
  assert.match(report.text, /- \*\*main\*\*（✅ 当前 · plus）/);
  assert.match(report.text, /5 小时：剩余 \*\*98%\*\* · 重置 今天 14:30（2 小时 30 分钟后）/);
  assert.match(report.text, /每周：剩余 \*\*4%\*\* · 重置 12-30 12:00（3 天后）/);
  assert.match(report.text, /\*\*Claude\*\*\n  - 🟢 5 小时：剩余 \*\*99%\*\*/);
  assert.match(report.text, /- \*\*Gemini\*\*/);
  assert.match(report.text, /\*\*Gemini\*\*：⚠️ 未登录/);
  assert.match(report.text, /\*\*Cline\*\*：余额 \*\*0\*\* · Cline Pass \(Monthly\)/);
  assert.equal(report.hasLow, true);
  assert.doesNotMatch(
    report.text,
    /secret-user@example\.com|other@example\.com/,
    'account emails are not shown in Feishu cards',
  );
  assert.equal(normalizeVoiceCommand('查看额度'), '/quota');
  assert.equal(normalizeVoiceCommand('quota'), '/quota');

  const { bridge, mock } = await startBridge({}, { quotaProvider: async () => ({ data, now }) });
  await mock.injectMessage(incoming('/quota'));
  await waitFor(
    () => mock.records.some((r) => r.kind === 'reply' && cardText(r.card).includes('Agent 剩余额度')),
    3000,
    'quota card reply',
  );
  const quotaRec = [...mock.records]
    .reverse()
    .find((r) => r.kind === 'reply' && cardText(r.card).includes('Agent 剩余额度'))!;
  const body = cardText(quotaRec.card);
  assert.match(body, /剩余 \*\*98%\*\*/);
  assert.match(body, /重置 今天 14:30/);
  assert.match(body, /Claude/);
  assert.match(body, /Codex/);
  assert.doesNotMatch(body, /secret-user@example\.com/);

  await mock.injectMessage(incoming('/额度'));
  await waitFor(
    () => mock.records.filter((r) => r.kind === 'reply' && cardText(r.card).includes('Agent 剩余额度')).length >= 2,
    3000,
    'Chinese quota alias',
  );

  await mock.injectMessage(incoming('/panel'));
  await waitFor(() => cardText(mock.lastRecord()!.card).includes('快捷切换'), 3000, 'panel card');
  const panel = mock.lastRecord()!.card as any;
  const quotaAction = panel.elements
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => e.actions)
    .find((a: any) => a.value?.act === 'quota');
  assert.ok(quotaAction, 'panel has quota button');
  const resp = await mock.injectAction({ operatorOpenId: 'ou_owner', chatId: 'oc_chat', value: quotaAction.value });
  assert.ok(resp.card?.data);
  assert.match(cardText(resp.card!.data), /Agent 剩余额度/);
  assert.match(cardText(resp.card!.data), /剩余 \*\*99%\*\*/);
  await bridge.dispose();
});
