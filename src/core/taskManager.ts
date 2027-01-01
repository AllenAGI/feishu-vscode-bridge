import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { parseAgentLine } from './agentParsers.ts';
import { findClaudeTranscript } from './localSessions.ts';
import type { RemoteExecHandle, RemoteExecRequest } from './remoteExec.ts';
import type { BridgeSettings, Task, TaskInput, TaskStatus, WorkspaceInfo } from './types.ts';
import { ensureDirSync, tail, truncate, writeFileAtomicSync } from './util.ts';
import { workspaceBindingKey } from './workspaces.ts';

interface RunningEntry {
  child?: ChildProcess;
  killFn?: () => void;
  killForceFn?: () => void;
  timeoutTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  stdoutTail: string;
  stderrTail: string;
  finalText?: string;
  errorText?: string;
  resultIsError?: boolean;
  spawnError?: string;
  sessionId?: string;
  /** Claude Code stopped the old turn to auto-switch into a new session inside the same wrapper. */
  hookStopped?: boolean;
  /** Plain-text output from the relaunched session (e.g. `claude <prompt>` without stream-json). */
  continuationText?: string;
  /** The old session hit the context limit and the UserPromptSubmit hook blocked this prompt. */
  contextOverflow?: { tokens?: number; oldSessionId?: string };
  /** How many fresh-session auto-retries this task already attempted after context overflow. */
  contextRetryCount?: number;
  /** This attempt IS the fresh continuation session after a context overflow. */
  contextSwitched?: { tokens?: number; fromSessionId?: string };
  finished: boolean;
}

export interface TaskManagerOptions {
  dataDir: string;
  getSettings: () => BridgeSettings;
  getWorkspaces: () => WorkspaceInfo[];
  log: (line: string) => void;
  extraEnv?: () => Record<string, string>;
  /** This window's id in the shared WindowAgent registry. */
  localWindowId?: string;
  /** Runs an agent process in another VS Code window (multi-window routing). */
  execRemote?: (windowId: string, request: RemoteExecRequest) => RemoteExecHandle;
}

const MAX_STORED_TASKS = 300;
const MAX_CONTEXT_OVERFLOW_RETRIES = 2;

/** Kill the child and its whole process tree (POSIX process group / Windows taskkill /T). */
function killProcessTree(child: ChildProcess, pid: number | undefined, force: boolean): void {
  if (process.platform === 'win32') {
    if (pid) {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', ...(force ? ['/F'] : [])], {
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
        return;
      } catch {
        /* fall through to child.kill */
      }
    }
    try {
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      /* ignore */
    }
    return;
  }
  if (pid) {
    try {
      process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
      return;
    } catch {
      /* fall through */
    }
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    /* ignore */
  }
}

export class TaskManager extends EventEmitter {
  dataDir: string;
  logsDir: string;
  storeFile: string;
  sessionsFile: string;
  tasks: Task[] = [];
  sessions = new Map<string, { sessionId: string; updatedAt: number; lastTaskId?: number }>();
  nextId = 1;
  running = new Map<number, RunningEntry>();
  disposed = false;
  private opts: TaskManagerOptions;
  private lastProgressSave = 0;
  private sideChildren = new Set<ChildProcess>();

  constructor(opts: TaskManagerOptions) {
    super();
    this.opts = opts;
    this.dataDir = opts.dataDir;
    this.logsDir = path.join(opts.dataDir, 'logs');
    this.storeFile = path.join(opts.dataDir, 'tasks.json');
    this.sessionsFile = path.join(opts.dataDir, 'sessions.json');
    ensureDirSync(this.logsDir);
    this.loadSessions();
    this.load();
  }

  private log(line: string): void {
    this.opts.log(line);
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.storeFile, 'utf8');
      const data = JSON.parse(raw) as { nextId?: number; tasks?: Task[] };
      if (Array.isArray(data.tasks)) {
        this.tasks = data.tasks.filter((t) => t && typeof t.id === 'number');
      }
      this.nextId = Math.max(
        Number(data.nextId) || 1,
        ...this.tasks.map((t) => t.id + 1),
        1,
      );
    } catch {
      this.tasks = [];
      this.nextId = 1;
    }
    let changed = false;
    for (const task of this.tasks) {
      if (task.status === 'running') {
        task.status = 'failed';
        task.interrupted = true;
        task.endedAt = Date.now();
        task.error = 'VS Code 重启或关闭，任务中断';
        if (!task.logFile) task.logFile = path.join(this.logsDir, `task-${task.id}.log`);
        changed = true;
      }
    }
    // Backfill session ids for tasks created before session tracking existed (from their logs).
    for (const task of this.tasks) {
      if (task.sessionId || !task.logFile) continue;
      try {
        const fd = fs.openSync(task.logFile, 'r');
        const buf = Buffer.alloc(64 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const head = buf.toString('utf8', 0, n);
        const match =
          /"session_id"\s*:\s*"([A-Za-z0-9_-]{8,})"/.exec(head) ??
          /"thread_id"\s*:\s*"([A-Za-z0-9_-]{8,})"/.exec(head);
        if (match) {
          task.sessionId = match[1];
          changed = true;
        }
      } catch {
        /* ignore */
      }
    }
    if (changed) this.saveNow();
  }

  private loadSessions(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8')) as Record<
        string,
        { sessionId?: string; updatedAt?: number; lastTaskId?: number }
      >;
      this.sessions.clear();
      for (const [key, value] of Object.entries(raw ?? {})) {
        if (value && typeof value.sessionId === 'string' && value.sessionId) {
          this.sessions.set(key, {
            sessionId: value.sessionId,
            updatedAt: Number(value.updatedAt) || 0,
            lastTaskId: typeof value.lastTaskId === 'number' ? value.lastTaskId : undefined,
          });
        }
      }
    } catch {
      this.sessions.clear();
    }
  }

  private saveSessions(): void {
    try {
      writeFileAtomicSync(this.sessionsFile, JSON.stringify(Object.fromEntries(this.sessions), null, 2));
    } catch (error) {
      this.log(`保存会话历史失败：${String(error)}`);
    }
  }

  /** Stored agent session for a Feishu chat/thread scope + workspace + agent, if any. */
  getSessionId(scopeId: string, workspace: string, agent: string): string | undefined {
    return this.sessions.get(`${scopeId}|${workspace}|${agent}`)?.sessionId;
  }

  /** Forget the remembered sessions for all agents in this chat + workspace. Returns how many were removed. */
  clearSessions(scopeId: string, workspace: string): number {
    const prefix = `${scopeId}|${workspace}|`;
    let removed = 0;
    for (const key of [...this.sessions.keys()]) {
      if (key.startsWith(prefix)) {
        this.sessions.delete(key);
        removed += 1;
      }
    }
    if (removed) this.saveSessions();
    return removed;
  }

  /** Start queued tasks left over from a previous session. Call after listeners are attached. */
  resume(): void {
    if (this.disposed) return;
    this.pump();
  }

  private saveNow(): void {
    try {
      // Prune the oldest finished tasks if the store grows too large.
      if (this.tasks.length > MAX_STORED_TASKS) {
        const excess = this.tasks.length - MAX_STORED_TASKS;
        const removable = this.tasks
          .filter((t) => t.status !== 'running' && t.status !== 'queued')
          .sort((a, b) => a.id - b.id)
          .slice(0, excess);
        const drop = new Set(removable.map((t) => t.id));
        this.tasks = this.tasks.filter((t) => !drop.has(t.id));
        for (const t of removable) {
          try {
            if (t.logFile) fs.unlinkSync(t.logFile);
          } catch {
            /* ignore */
          }
        }
      }
      writeFileAtomicSync(this.storeFile, JSON.stringify({ nextId: this.nextId, tasks: this.tasks }, null, 2));
    } catch (error) {
      this.log(`保存任务状态失败：${String(error)}`);
    }
  }

  private emitTask(task: Task, kind: 'created' | 'started' | 'progress' | 'finished' | 'updated' | 'card'): void {
    try {
      this.emit('task', task, kind);
    } catch (error) {
      this.log(`任务事件处理出错：${String(error)}`);
    }
    try {
      this.emit('changed', task, kind);
    } catch {
      /* ignore */
    }
  }

  private resolveWorkspace(workspacePath?: string, workspaceKey?: string): WorkspaceInfo {
    const workspaces = this.opts.getWorkspaces();
    if (!workspaces.length) {
      throw new Error('VS Code 当前没有打开任何项目文件夹，请先在 VS Code 里打开工作区。');
    }
    const wantedKey = String(workspaceKey ?? '').trim();
    if (wantedKey) {
      const byKey = workspaces.find((w) => workspaceBindingKey(w) === wantedKey);
      if (byKey) return byKey;
      // Extra virtual workspaces use their path as key; a path key may also refer to a
      // real workspace whose exact path matches (never let it silently become terminal-cli).
      if (path.isAbsolute(wantedKey)) {
        const exact = workspaces.find((w) => path.resolve(w.path) === path.resolve(wantedKey));
        if (exact) return exact;
      }
    }
    if (!workspacePath) return workspaces[0];
    const exact = workspaces.find((w) => w.path === workspacePath);
    if (exact) return exact;
    const lower = workspacePath.toLowerCase();
    const byName = workspaces.find((w) => w.name.toLowerCase() === lower);
    if (byName) return byName;
    const byPath = workspaces.find((w) => w.path.toLowerCase().endsWith(workspacePath));
    if (byPath) return byPath;
    // Terminal sessions may run in a directory that isn't currently open in VS Code;
    // allow continuing them as a local task when it's an existing directory.
    try {
      const absolute = path.resolve(workspacePath);
      if (fs.statSync(absolute).isDirectory()) {
        return { name: path.basename(absolute) || absolute, path: absolute };
      }
    } catch {
      /* not an existing path */
    }
    throw new Error(`找不到工作区「${workspacePath}」。可用工作区：${workspaces.map((w) => w.name).join('、')}`);
  }

  /** Resolve the command and argv for an agent name. */
  private resolveAgent(
    agent: string,
    prompt: string,
    workspace: string,
    taskId: number,
    resumeSessionId?: string,
    sessionSource?: string,
  ): { command: string; args: string[] } {
    const settings = this.opts.getSettings();
    let command: string;
    let template: string[];
    if (agent === 'claude') {
      command = 'claude';
      template = resumeSessionId
        ? [
            '-p',
            '--resume',
            resumeSessionId,
            '--output-format',
            'stream-json',
            '--verbose',
            '--permission-mode',
            'bypassPermissions',
            '--',
            '{prompt}',
          ]
        : [
            '-p',
            '--output-format',
            'stream-json',
            '--verbose',
            '--permission-mode',
            'bypassPermissions',
            '--',
            '{prompt}',
          ];
    } else if (agent === 'codex') {
      command = 'codex';
      template = resumeSessionId
        ? [
            'exec',
            'resume',
            '--json',
            '--skip-git-repo-check',
            '-c',
            'approval_policy=never',
            '-c',
            'sandbox_mode=workspace-write',
            '--',
            resumeSessionId,
            '{prompt}',
          ]
        : [
            'exec',
            '--json',
            '--skip-git-repo-check',
            '-s',
            'workspace-write',
            '-c',
            'approval_policy=never',
            '--',
            '{prompt}',
          ];
    } else if (agent === 'antigravity') {
      command = 'agy';
      // VS Code sessions live in ~/.gemini/antigravity (hub profile); terminal
      // CLI sessions use the default ~/.gemini/antigravity-cli profile.
      const profile = sessionSource === 'vscode' ? ['--app_data_dir=antigravity'] : [];
      template = resumeSessionId
        ? [
            ...profile,
            '--output-format',
            'stream-json',
            '--dangerously-skip-permissions',
            '--conversation',
            resumeSessionId,
            '-p={prompt}',
          ]
        : [...profile, '--output-format', 'stream-json', '--dangerously-skip-permissions', '-p={prompt}'];
    } else {
      command = settings.customCommand || 'claude';
      template = Array.isArray(settings.customArgs) && settings.customArgs.length ? settings.customArgs : ['-p', '{prompt}'];
    }
    const hadPrompt = template.some((a) => a.includes('{prompt}'));
    const args = template.map((a) =>
      a
        .replaceAll('{prompt}', prompt)
        .replaceAll('{workspace}', workspace)
        .replaceAll('{taskId}', String(taskId))
        .replaceAll('{sessionId}', resumeSessionId ?? ''),
    );
    if (!hadPrompt) args.push(prompt);
    return { command, args };
  }

  enqueue(input: TaskInput): Task {
    if (this.disposed) throw new Error('任务管理器已关闭');
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) throw new Error('任务内容不能为空');
    const settings = this.opts.getSettings();
    const ws = this.resolveWorkspace(input.workspacePath, input.workspaceKey);
    const agent = input.agent || settings.agent || 'claude';
    const id = this.nextId;
    this.nextId += 1;
    const scope = input.scopeId || input.chatId;
    const sessionKey = scope ? `${scope}|${ws.path}|${agent}` : undefined;
    const resumedSessionId =
      input.resumeSessionId ??
      (sessionKey && settings.keepSessionHistory !== false ? this.sessions.get(sessionKey)?.sessionId : undefined);
    const task: Task = {
      id,
      prompt,
      workspace: ws.path,
      workspaceName: ws.name,
      workspaceKey: workspaceBindingKey(ws),
      windowId: ws.windowId,
      agent,
      status: 'queued',
      createdAt: Date.now(),
      logFile: path.join(this.logsDir, `task-${id}.log`),
      source: input.source,
      chatId: input.chatId,
      scopeId: scope,
      threadId: input.threadId,
      sourceMessageId: input.sourceMessageId,
      replyChatId: input.replyChatId,
      senderOpenId: input.senderOpenId,
      resumeSessionId: input.resumeSessionId,
      sessionMode: resumedSessionId ? 'resume' : 'new',
      resumedSessionId,
      sessionSource: input.sessionSource,
    };
    try {
      fs.writeFileSync(
        task.logFile,
        `[${new Date(task.createdAt).toISOString()}] #${task.id} 已创建 · 工作区 ${task.workspaceName} (${task.workspace}) · agent ${task.agent}\n任务：${task.prompt}\n`,
        'utf8',
      );
    } catch (error) {
      this.log(`创建任务日志失败：${String(error)}`);
    }
    this.tasks.push(task);
    this.saveNow();
    this.emitTask(task, 'created');
    this.pump();
    return task;
  }

  /**
   * Tasks that share a chat/session scope (or resume the same stored session) must run
   * one at a time, and two tasks must never write the same workspace concurrently.
   * Different sessions/workspaces can run in parallel up to maxConcurrentTasks.
   */
  private taskLaneKey(task: Task): string {
    const scope = task.scopeId || task.chatId || 'local';
    return `${scope}|${task.workspace}|${task.agent}`;
  }

  private pump(): void {
    if (this.disposed) return;
    const settings = this.opts.getSettings();
    const max = Math.max(1, Math.min(8, Number(settings.maxConcurrentTasks) || 1));
    while (this.running.size < max) {
      const busyLanes = new Set<string>();
      const busyWorkspaces = new Set<string>();
      for (const t of this.tasks) {
        if (t.status !== 'running') continue;
        busyLanes.add(this.taskLaneKey(t));
        busyWorkspaces.add(t.workspace);
      }
      const next = this.tasks.find(
        (t) =>
          t.status === 'queued' && !busyLanes.has(this.taskLaneKey(t)) && !busyWorkspaces.has(t.workspace),
      );
      if (!next) break;
      this.startTask(next);
    }
  }

  private startTask(task: Task): void {
    const settings = this.opts.getSettings();
    task.status = 'running';
    task.startedAt = Date.now();
    task.endedAt = undefined;
    task.exitCode = undefined;
    task.result = undefined;
    task.error = undefined;
    task.stopRequested = false;
    task.interrupted = false;
    task.timedOut = false;
    task.steps = [];
    task.progress = '正在启动 Agent…';
    const scope = task.scopeId || task.chatId;
    const sessionKey = scope ? `${scope}|${task.workspace}|${task.agent}` : undefined;
    const resumeSessionId =
      task.resumeSessionId ??
      (sessionKey && settings.keepSessionHistory !== false ? this.sessions.get(sessionKey)?.sessionId : undefined);
    task.sessionMode = resumeSessionId ? 'resume' : 'new';
    task.resumedSessionId = resumeSessionId;
    this.saveNow();
    this.emitTask(task, 'started');

    let resolved: { command: string; args: string[] };
    try {
      resolved = this.resolveAgent(task.agent, task.prompt, task.workspace, task.id, resumeSessionId, task.sessionSource);
    } catch (error) {
      task.status = 'failed';
      task.error = `无法准备 Agent 命令：${String(error)}`;
      task.endedAt = Date.now();
      this.saveNow();
      this.emitTask(task, 'finished');
      this.pump();
      return;
    }

    this.appendLog(task, `\n===== ${new Date().toISOString()} 启动：${resolved.command} ${resolved.args.map((a) => (a === task.prompt ? '<prompt>' : a)).join(' ')} =====`);
    this.appendLog(
      task,
      resumeSessionId ? `会话：续接已有会话 ${resumeSessionId}（未新建会话）` : '会话：新建会话（没有可续接的历史会话）',
    );

    const extraEnv = this.buildTaskEnv(task);
    this.spawnAttempt(task, resolved, extraEnv, settings, {});
  }

  private buildTaskEnv(task: Task): Record<string, string> {
    return {
      ...(this.opts.extraEnv ? this.opts.extraEnv() : {}),
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      FEISHU_BRIDGE_TASK_ID: String(task.id),
      FEISHU_BRIDGE_WORKSPACE: task.workspace,
      // The bridge handles context-overflow switches itself (fresh headless session
      // with a continuation prompt) instead of brain launching an interactive window.
      ...(task.agent === 'claude' ? { AGENT_BRAIN_DEFER_SWITCH: '1' } : {}),
    };
  }

  private spawnAttempt(
    task: Task,
    resolved: { command: string; args: string[] },
    extraEnv: Record<string, string>,
    settings: BridgeSettings,
    opts: { retryCount?: number; switched?: { tokens?: number; fromSessionId?: string } },
  ): void {
    // Route to another VS Code window when the chosen workspace belongs to it.
    // Embedded mode: run local when the task has no owning window or belongs to this window.
    // Daemon mode (localWindowId undefined): daemon has no VS Code window, so any task
    // carrying an owning windowId must be routed to that window's WindowAgent.
    const remoteWindowId =
      task.windowId && task.windowId !== this.opts.localWindowId ? task.windowId : undefined;
    if (remoteWindowId) {
      if (!this.opts.execRemote) {
        task.status = 'failed';
        task.error = '多窗口路由未启用，无法在其他 VS Code 窗口执行任务';
        task.endedAt = Date.now();
        this.saveNow();
        this.emitTask(task, 'finished');
        this.pump();
        return;
      }
      const entry: RunningEntry = {
        stdoutTail: '',
        stderrTail: '',
        finished: false,
        contextRetryCount: opts.retryCount,
        contextSwitched: opts.switched,
      };
      this.running.set(task.id, entry);
      this.startTimeout(task, entry, settings);
      let handle: RemoteExecHandle | undefined;
      try {
        handle = this.opts.execRemote(remoteWindowId, {
          taskId: task.id,
          command: resolved.command,
          args: resolved.args,
          cwd: task.workspace,
          env: extraEnv,
          onStdout: (line) => {
            if (!entry.finished) this.onStdoutLine(task, entry, line);
          },
          onStderr: (line) => {
            if (!entry.finished) this.onStderrLine(task, entry, line);
          },
          onExit: (code, signal) => this.finishTask(task, entry, code, signal as NodeJS.Signals | null),
          onError: (message) => {
            if (entry.finished) return;
            entry.errorText = message;
            this.appendLog(task, `执行窗口出错：${message}`);
            this.finishTask(task, entry, null, null);
          },
        });
      } catch (error) {
        entry.spawnError = error instanceof Error ? error.message : String(error);
        this.appendLog(task, `启动失败：${entry.spawnError}`);
        this.finishTask(task, entry, null, null);
        return;
      }
      entry.killFn = () => handle?.kill();
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(resolved.command, resolved.args, {
        cwd: task.workspace,
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      task.status = 'failed';
      task.error = `无法启动 ${resolved.command}：${String(error)}`;
      task.endedAt = Date.now();
      this.saveNow();
      this.emitTask(task, 'finished');
      this.pump();
      return;
    }

    const entry: RunningEntry = {
      child,
      stdoutTail: '',
      stderrTail: '',
      finished: false,
      contextRetryCount: opts.retryCount,
      contextSwitched: opts.switched,
    };
    this.running.set(task.id, entry);

    const pid = child.pid;
    entry.killFn = () => killProcessTree(child, pid, false);
    entry.killForceFn = () => killProcessTree(child, pid, true);

    this.startTimeout(task, entry, settings);

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => this.onStdoutLine(task, entry, line));
    }
    if (child.stderr) {
      const rl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      rl.on('line', (line) => this.onStderrLine(task, entry, line));
    }

    child.on('error', (error) => {
      entry.spawnError = error.message;
      this.appendLog(task, `启动失败：${error.message}`);
      this.finishTask(task, entry, null, null);
    });

    child.on('close', (code, signal) => {
      this.finishTask(task, entry, code, signal);
    });
  }

  private startTimeout(task: Task, entry: RunningEntry, settings: BridgeSettings): void {
    const timeoutMinutes = Math.max(0, Number(settings.taskTimeoutMinutes) || 0);
    if (timeoutMinutes <= 0) return;
    entry.timeoutTimer = setTimeout(() => {
      if (entry.finished) return;
      task.timedOut = true;
      this.log(`任务 #${task.id} 超时（${timeoutMinutes} 分钟），终止进程`);
      this.killChild(entry);
    }, timeoutMinutes * 60_000);
    entry.timeoutTimer.unref?.();
  }

  private killChild(entry: RunningEntry): void {
    try {
      entry.killFn?.();
    } catch {
      /* ignore */
    }
    if (!entry.killTimer && entry.killForceFn) {
      entry.killTimer = setTimeout(() => {
        try {
          entry.killForceFn?.();
        } catch {
          /* ignore */
        }
      }, 5000);
      entry.killTimer.unref?.();
    }
  }

  private appendLog(task: Task, line: string): void {
    try {
      fs.appendFileSync(task.logFile, `${line}\n`, 'utf8');
    } catch {
      /* ignore log write errors */
    }
  }

  private onStdoutLine(task: Task, entry: RunningEntry, line: string): void {
    this.appendLog(task, line);
    entry.stdoutTail = tail(`${entry.stdoutTail}\n${line}`, 8000);
    // After an in-wrapper context switch (`brain agent-run` relaunches Claude in the same
    // process), the replacement session may print plain text instead of stream-json.
    let isJsonLine = false;
    if (line.trim().startsWith('{')) {
      try {
        JSON.parse(line);
        isJsonLine = true;
      } catch {
        /* plain text that happens to start with '{' */
      }
    }
    if (entry.hookStopped && !isJsonLine) {
      const chunk = entry.continuationText ?? '';
      if (chunk.length < 200000) entry.continuationText = `${chunk}${line}\n`;
      const trimmed = line.trim();
      if (trimmed) {
        const text = truncate(trimmed.replace(/\s+/g, ' '), 800);
        if (text && task.progress !== text) {
          task.progress = text;
          this.recordStep(task, text);
          this.touchProgress(task);
        }
      }
      return;
    }
    const parsed = parseAgentLine(task.agent, line);
    if (parsed.sessionId && parsed.sessionId !== task.sessionId) {
      task.sessionId = parsed.sessionId;
      entry.sessionId = parsed.sessionId;
    }
    if (parsed.kind === 'context_overflow') {
      entry.contextOverflow = {
        tokens: parsed.contextTokens,
        oldSessionId: parsed.sessionId || entry.sessionId || task.sessionId,
      };
      entry.resultIsError = false;
      entry.errorText = undefined;
      task.result = undefined;
      task.error = undefined;
      const tokens = parsed.contextTokens ? `（约 ${parsed.contextTokens} tokens）` : '';
      const text = `♻️ 上下文超限${tokens}，已自动切换到新会话继续任务…`;
      if (task.progress !== text) {
        task.progress = text;
        this.recordStep(task, text);
        this.touchProgress(task);
      }
      return;
    }
    if (parsed.kind === 'hook_stop') {
      entry.hookStopped = true;
      entry.resultIsError = false;
      // The hook-stop result must not become the final task result; the replacement
      // session keeps running in the same wrapper and will output the real answer.
      task.result = undefined;
      const detail = String(parsed.text ?? '')
        .replace(/^Operation stopped by hook[:：]\s*/i, '')
        .trim();
      const text = truncate(`🔄 上下文切换：${detail || '已切换到新会话继续任务…'}`, 500);
      if (task.progress !== text) {
        task.progress = text;
        this.recordStep(task, text);
        this.touchProgress(task);
      }
    } else if (parsed.kind === 'progress' && parsed.text) {
      const text = truncate(parsed.text.replace(/\s+/g, ' ').trim(), 800);
      if (parsed.finalText) entry.finalText = parsed.finalText;
      if (text && task.progress !== text) {
        task.progress = text;
        this.recordStep(task, text);
        this.touchProgress(task);
      }
    } else if (parsed.kind === 'result') {
      if (typeof parsed.text === 'string') {
        if (parsed.isError) {
          entry.resultIsError = true;
          task.error = truncate(parsed.text.replace(/\s+/g, ' ').trim(), 2000);
          entry.errorText = task.error;
          task.progress = truncate(task.error, 500);
        } else {
          entry.resultIsError = false;
          task.result = parsed.text;
        }
      }
      this.touchProgress(task);
    } else if (parsed.kind === 'error' && parsed.text) {
      entry.errorText = truncate(parsed.text.replace(/\s+/g, ' ').trim(), 2000);
      task.progress = truncate(entry.errorText, 500);
      this.touchProgress(task);
    } else if (parsed.kind === 'text' && parsed.text) {
      const text = truncate(parsed.text.trim(), 800);
      if (text && task.progress !== text) {
        task.progress = text;
        this.touchProgress(task);
      }
    }
  }

  private onStderrLine(task: Task, entry: RunningEntry, line: string): void {
    this.appendLog(task, `[stderr] ${line}`);
    entry.stderrTail = tail(`${entry.stderrTail}\n${line}`, 8000);
  }

  private recordStep(task: Task, text: string): void {
    const step = truncate(text.replace(/\s+/g, ' ').trim(), 220);
    if (!step) return;
    if (!Array.isArray(task.steps)) task.steps = [];
    if (task.steps[task.steps.length - 1] === step) return;
    task.steps.push(step);
    if (task.steps.length > 10) task.steps = task.steps.slice(-10);
  }

  /** Session ids produced by bridge-run tasks (used to hide our own sessions from /adopt). */
  knownSessionIds(): string[] {
    return this.tasks.map((t) => t.sessionId).filter((x): x is string => typeof x === 'string' && !!x);
  }

  /** Bind this chat + workspace + agent to an existing agent session (e.g. /adopt a VS Code Claude session). */
  setSessionId(scopeId: string, workspace: string, agent: string, sessionId: string, taskId?: number): void {
    this.sessions.set(`${scopeId}|${workspace}|${agent}`, { sessionId, updatedAt: Date.now(), lastTaskId: taskId });
    this.saveSessions();
  }

  private touchProgress(task: Task): void {
    const now = Date.now();
    if (now - this.lastProgressSave > 2000) {
      this.lastProgressSave = now;
      this.saveNow();
    }
    this.emitTask(task, 'progress');
  }

  private buildContextContinuationPrompt(task: Task, oldSessionId?: string, tokens?: number): string {
    let transcriptPath: string | undefined;
    if (oldSessionId && task.agent === 'claude') {
      try {
        const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
        transcriptPath = findClaudeTranscript(oldSessionId, task.workspace, projectsRoot);
      } catch {
        transcriptPath = undefined;
      }
    }
    const lines = [
      '你是接手 claude 工作的 Claude Code 会话。上下文过长自动切换：旧会话已达到上下文阈值，已自动启动本新会话继续处理用户刚才的请求。',
      tokens ? `旧会话上下文约 ${tokens} tokens。` : '',
      oldSessionId ? `旧会话 ID：${oldSessionId}` : '',
      transcriptPath
        ? `旧会话完整记录（需要核对细节时按需查看/只看末尾，不要整份读入）：${transcriptPath}`
        : '',
      '',
      '用户原始请求：',
      task.prompt,
      '',
      '请先读取项目交接（.context/PROJECT_STATE.md 与最近交接），必要时查看旧会话记录，从中断处继续完成用户请求，不要重复已完成的工作；完成后正常汇报结果。',
    ];
    return lines.filter((line) => line !== '').join('\n');
  }

  private startContextOverflowRetry(task: Task, oldEntry: RunningEntry, settings: BridgeSettings): void {
    const oldSessionId = oldEntry.contextOverflow?.oldSessionId || oldEntry.sessionId || task.sessionId;
    const tokens = oldEntry.contextOverflow?.tokens;
    const retryCount = (oldEntry.contextRetryCount ?? 0) + 1;
    const prompt = this.buildContextContinuationPrompt(task, oldSessionId, tokens);
    const tokensLabel = tokens ? `（约 ${tokens} tokens）` : '';
    task.endedAt = undefined;
    task.exitCode = undefined;
    task.result = undefined;
    task.error = undefined;
    task.sessionMode = 'new';
    task.resumedSessionId = undefined;
    task.sessionId = undefined;
    task.progress = `♻️ 上下文超限${tokensLabel}，已切换到新会话继续任务…`;
    this.recordStep(task, `♻️ 上下文超限：自动切换到新会话继续任务（第 ${retryCount} 次）`);
    this.appendLog(
      task,
      `\n===== ${new Date().toISOString()} 上下文超限${tokensLabel}，切换到新会话继续任务（旧会话 ${oldSessionId || '未知'}） =====`,
    );
    let resolved: { command: string; args: string[] };
    try {
      resolved = this.resolveAgent(task.agent, prompt, task.workspace, task.id, undefined, task.sessionSource);
    } catch (error) {
      task.status = 'failed';
      task.error = `无法准备新会话命令：${String(error)}`;
      task.endedAt = Date.now();
      this.saveNow();
      this.emitTask(task, 'finished');
      this.pump();
      return;
    }
    const displayArgs = resolved.args.map((a) => (a === prompt ? '<prompt>' : a));
    this.appendLog(
      task,
      `===== ${new Date().toISOString()} 启动（上下文超限后新会话）：${resolved.command} ${displayArgs.join(' ')} =====`,
    );
    this.appendLog(task, '会话：上下文超限，自动切换到新会话（未续接旧会话）');
    this.saveNow();
    this.emitTask(task, 'updated');
    this.spawnAttempt(task, resolved, this.buildTaskEnv(task), settings, {
      retryCount,
      switched: { tokens, fromSessionId: oldSessionId },
    });
  }

  private finishTask(task: Task, entry: RunningEntry, code: number | null, signal: NodeJS.Signals | null): void {
    if (entry.finished) return;
    entry.finished = true;
    if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    if (entry.killTimer) clearTimeout(entry.killTimer);
    this.running.delete(task.id);

    if (
      entry.contextOverflow &&
      !task.stopRequested &&
      !task.interrupted &&
      !task.timedOut &&
      !entry.spawnError &&
      (entry.contextRetryCount ?? 0) < MAX_CONTEXT_OVERFLOW_RETRIES
    ) {
      this.startContextOverflowRetry(task, entry, this.opts.getSettings());
      return;
    }

    task.endedAt = Date.now();
    task.exitCode = code;
    const stdoutTail = entry.stdoutTail.trim();
    const stderrTail = entry.stderrTail.trim();
    const resultIsError = !!entry.resultIsError;

    let status: TaskStatus;
    if (task.interrupted) {
      status = 'failed';
      task.error = task.error || 'VS Code 已关闭或重启，任务中断';
    } else if (task.stopRequested) {
      status = 'stopped';
      task.error = '已手动停止';
      if (task.result) task.result = undefined;
    } else if (task.timedOut) {
      status = 'failed';
      task.error = `任务超时（超过 ${this.opts.getSettings().taskTimeoutMinutes} 分钟），已终止`;
    } else if (entry.spawnError) {
      status = 'failed';
      task.error = `无法启动 Agent：${entry.spawnError}`;
    } else if (entry.contextOverflow) {
      status = 'failed';
      task.error = `旧会话上下文超限，自动切换到新会话后仍被上下文钩子拦截（已尝试 ${entry.contextRetryCount ?? 0} 次）`;
      task.result = undefined;
    } else if (code === 0 && !resultIsError) {
      status = 'succeeded';
      const continuation = (entry.continuationText ?? '').trim();
      const finalResult = (
        task.result ||
        continuation ||
        entry.finalText ||
        (task.agent === 'custom' ? stdoutTail : '')
      ).trim();
      let resultText =
        finalResult ||
        (entry.hookStopped
          ? '（已切换新会话继续任务，但新会话没有返回文本输出；发送 /log 查看完整日志）'
          : '(任务完成，无输出)');
      if (entry.contextSwitched) {
        const tokens = entry.contextSwitched.tokens;
        const newId = task.sessionId ? `（新会话 \`${task.sessionId.slice(0, 8)}…\`）` : '';
        resultText =
          `♻️ 旧会话上下文超限${tokens ? `（约 ${tokens} tokens）` : ''}，已自动切换到新会话${newId}继续处理。\n\n` +
          resultText;
      }
      task.result = resultText;
      task.error = undefined;
    } else {
      status = 'failed';
      const rawError =
        entry.errorText ||
        task.error ||
        stderrTail ||
        stdoutTail ||
        `进程退出码 ${code}${signal ? `，信号 ${signal}` : ''}`;
      task.error = truncate(rawError.trim(), 20000);
      if (resultIsError) task.result = undefined;
    }
    task.status = status;
    task.progress = undefined;
    const scope = task.scopeId || task.chatId;
    if (status === 'succeeded' && scope && task.sessionId && this.opts.getSettings().keepSessionHistory !== false) {
      const sessionKey = `${scope}|${task.workspace}|${task.agent}`;
      this.sessions.set(sessionKey, { sessionId: task.sessionId, updatedAt: Date.now(), lastTaskId: task.id });
      this.saveSessions();
    }
    this.appendLog(task, `===== ${new Date().toISOString()} 结束：${status}${code !== null ? ` · 退出码 ${code}` : ''} =====`);
    this.saveNow();
    this.emitTask(task, 'finished');
    this.pump();
  }

  stop(id: number): { ok: boolean; message: string } {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return { ok: false, message: `找不到任务 #${id}` };
    if (task.status === 'queued') {
      task.status = 'stopped';
      task.endedAt = Date.now();
      task.error = '已手动取消';
      this.saveNow();
      this.emitTask(task, 'finished');
      return { ok: true, message: `任务 #${id} 已取消` };
    }
    if (task.status === 'running') {
      task.stopRequested = true;
      const entry = this.running.get(id);
      if (entry) this.killChild(entry);
      this.emitTask(task, 'updated');
      return { ok: true, message: `正在停止任务 #${id}` };
    }
    return { ok: false, message: `任务 #${id} 已经结束（${task.status}）` };
  }

  stopAll(): string {
    const active = this.tasks.filter((t) => t.status === 'running' || t.status === 'queued');
    if (!active.length) return '当前没有运行中或排队中的任务';
    const messages: string[] = [];
    for (const t of active) messages.push(this.stop(t.id).message);
    return messages.join('\n');
  }

  retry(id: number): Task | undefined {
    const old = this.tasks.find((t) => t.id === id);
    if (!old) return undefined;
    return this.enqueue({
      prompt: old.prompt,
      workspacePath: old.workspace,
      workspaceKey: old.workspaceKey,
      agent: old.agent,
      source: old.source,
      chatId: old.chatId,
      senderOpenId: old.senderOpenId,
    });
  }

  getTask(id: number): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  latestTask(): Task | undefined {
    let latest: Task | undefined;
    for (const t of this.tasks) if (!latest || t.id > latest.id) latest = t;
    return latest;
  }

  listTasks(limit = 20): Task[] {
    return [...this.tasks].sort((a, b) => b.id - a.id).slice(0, Math.max(1, limit));
  }

  setCardMessage(id: number, messageId: string): void {
    this.setCardMessages(id, [messageId]);
  }

  setCardMessages(id: number, messageIds: string[], cardChatIds?: string[]): void {
    const task = this.getTask(id);
    const ids = messageIds.filter((x): x is string => typeof x === 'string' && !!x);
    if (!task || !ids.length) return;
    task.cardMessageIds = [...new Set(ids)];
    task.cardMessageId = task.cardMessageIds[0];
    if (Array.isArray(cardChatIds)) {
      task.cardChatIds = [...new Set(cardChatIds.filter((x): x is string => typeof x === 'string' && !!x))];
    }
    this.saveNow();
  }

  /** Read a task log. Without maxChars the full log is returned untruncated. */
  getLog(task: Task, maxChars?: number): string {
    try {
      if (!fs.existsSync(task.logFile)) return '（暂无日志）';
      const text = fs.readFileSync(task.logFile, 'utf8');
      return typeof maxChars === 'number' && maxChars > 0 ? tail(text, maxChars) : text;
    } catch (error) {
      return `读取日志失败：${String(error)}`;
    }
  }

  /**
   * Answer a side question without touching the running task or the queue.
   * Spawns a separate read-only agent process in the main task's workspace and
   * feeds it the task's prompt / recent progress for context.
   */
  runSideQuestion(
    parent: Task,
    question: string,
    opts: { onProgress?: (text: string) => void } = {},
  ): Promise<{ ok: boolean; text: string; error?: string }> {
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve({ ok: false, text: '', error: '任务管理器已关闭' });
        return;
      }
      const settings = this.opts.getSettings();
      const promptLines = [
        '【Side question：主任务仍在后台运行】',
        '用户在主任务运行期间问了一个附带问题。请只回答这个问题，不要修改任何文件，也不要尝试停止、重启或改变主任务。',
        '',
        `主任务：#${parent.id} · 工作区 ${parent.workspaceName} (${parent.workspace}) · Agent ${parent.agent}`,
        `原始请求：${truncate(parent.prompt.replace(/\s+/g, ' ').trim(), 1200)}`,
        `当前进度：${parent.progress || '（暂无）'}`,
      ];
      if (parent.steps?.length) {
        promptLines.push('最近步骤：');
        for (const step of parent.steps.slice(-6)) promptLines.push(`- ${truncate(step, 220)}`);
      }
      if (parent.logFile) promptLines.push(`任务日志：${parent.logFile}`);
      promptLines.push(
        '',
        '用户的 Side question：',
        question.trim(),
        '',
        '请直接、简洁地回答用户的 Side question；必要时可以只读查看工作区文件和任务日志。',
      );
      const prompt = promptLines.join('\n');
      const buildCommand = (useResume: boolean): { command: string; args: string[] } => {
        if (parent.agent === 'claude') {
          const forkArgs = useResume && parent.sessionId ? ['--resume', parent.sessionId, '--fork-session'] : [];
          return {
            command: 'claude',
            args: ['-p', ...forkArgs, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--', prompt],
          };
        }
        if (parent.agent === 'codex') {
          return {
            command: 'codex',
            args: ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-c', 'approval_policy=never', '--', prompt],
          };
        }
        if (parent.agent === 'antigravity') {
          return { command: 'agy', args: ['--output-format', 'stream-json', '--mode', 'plan', `-p=${prompt}`] };
        }
        const template =
          Array.isArray(settings.customArgs) && settings.customArgs.length ? settings.customArgs : ['-p', '{prompt}'];
        const hadPrompt = template.some((a) => a.includes('{prompt}'));
        const args = template.map((a) =>
          a
            .replaceAll('{prompt}', prompt)
            .replaceAll('{workspace}', parent.workspace)
            .replaceAll('{taskId}', String(parent.id))
            .replaceAll('{sessionId}', ''),
        );
        if (!hadPrompt) args.push(prompt);
        return { command: settings.customCommand || 'claude', args };
      };
      const extraEnv: Record<string, string> = {
        ...(this.opts.extraEnv ? this.opts.extraEnv() : {}),
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        FEISHU_BRIDGE_TASK_ID: String(parent.id),
        FEISHU_BRIDGE_WORKSPACE: parent.workspace,
        FEISHU_BRIDGE_SIDE_QUESTION: '1',
        AGENT_BRAIN_DEFER_SWITCH: '1',
      };
      type AttemptResult = { ok: boolean; text: string; error?: string; contextBlocked?: boolean };
      const runAttempt = (useResume: boolean): Promise<AttemptResult> =>
        new Promise((attemptResolve) => {
          const { command, args } = buildCommand(useResume);
          let child: ChildProcess;
          try {
            child = spawn(command, args, {
              cwd: parent.workspace,
              env: { ...process.env, ...extraEnv },
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: process.platform !== 'win32',
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            attemptResolve({ ok: false, text: '', error: `无法启动 Side question：${message}` });
            return;
          }
          this.sideChildren.add(child);
          let stdoutTail = '';
          let stderrTail = '';
          let finalText = '';
          let finalIsError = false;
          let errorText = '';
          let contextBlockedText = '';
          let lastText = '';
          let finished = false;
          let timer: NodeJS.Timeout | undefined;
          const finish = (code: number | null, signal?: NodeJS.Signals | null, spawnError?: string) => {
            if (finished) return;
            finished = true;
            if (timer) clearTimeout(timer);
            this.sideChildren.delete(child);
            const tailOut = stdoutTail.trim();
            const tailErr = stderrTail.trim();
            if (spawnError) {
              attemptResolve({ ok: false, text: '', error: `无法启动 Side question：${spawnError}` });
              return;
            }
            if (contextBlockedText) {
              attemptResolve({ ok: false, text: '', error: contextBlockedText, contextBlocked: true });
              return;
            }
            if (finalIsError || errorText) {
              const error = truncate(
                (errorText || finalText || tailErr || tailOut || `Side question 执行失败（退出码 ${code}）`).trim(),
                4000,
              );
              attemptResolve({ ok: false, text: finalText, error });
              return;
            }
            if (code === 0) {
              const text =
                (finalText || (parent.agent === 'custom' ? tailOut || lastText : lastText)).trim() ||
                '(Side question 没有输出)';
              attemptResolve({ ok: true, text });
              return;
            }
            const error = truncate(
              (tailErr || tailOut || `Side question 进程退出码 ${code}${signal ? `，信号 ${signal}` : ''}`).trim(),
              4000,
            );
            attemptResolve({ ok: false, text: finalText, error });
          };
          if (child.stdout) {
            const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
            rl.on('line', (line) => {
              stdoutTail = tail(`${stdoutTail}\n${line}`, 8000);
              const parsed = parseAgentLine(parent.agent, line);
              if (parsed.kind === 'context_overflow') {
                contextBlockedText = parsed.text || '主任务会话上下文已超过阈值，被 Hook 拦截';
              } else if (parsed.kind === 'result') {
                if (typeof parsed.text === 'string') {
                  finalText = parsed.text;
                  if (parsed.isError) {
                    finalIsError = true;
                    errorText = parsed.text;
                  }
                }
              } else if (parsed.kind === 'error' && parsed.text) {
                errorText = parsed.text;
              } else if ((parsed.kind === 'progress' || parsed.kind === 'text') && parsed.text) {
                if (parsed.init) {
                  // init banner is not an answer; keep waiting for real assistant text/result
                } else if (parsed.finalText) {
                  lastText = parsed.finalText;
                } else if (parsed.kind === 'text' || !lastText) {
                  lastText = parsed.text;
                }
                opts.onProgress?.(parsed.text);
              }
            });
          }
          if (child.stderr) {
            const rl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
            rl.on('line', (line) => {
              stderrTail = tail(`${stderrTail}\n${line}`, 8000);
            });
          }
          child.on('error', (error) => finish(null, null, error.message));
          child.on('close', (code, signal) => finish(code, signal));
          const timeoutMs = Math.max(60_000, Math.min(300_000, (Number(settings.taskTimeoutMinutes) || 1) * 60_000));
          timer = setTimeout(() => {
            if (finished) return;
            errorText = `Side question 超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`;
            killProcessTree(child, child.pid, false);
            finish(null, null);
          }, timeoutMs);
          timer.unref?.();
        });
      void (async () => {
        this.appendLog(parent, '\n----- Side question（主任务继续运行）-----');
        this.appendLog(parent, `问题：${truncate(question.trim(), 1000)}`);
        const canResume = parent.agent === 'claude' && Boolean(parent.sessionId);
        let result = await runAttempt(canResume);
        if (!result.ok && result.contextBlocked && canResume) {
          this.appendLog(parent, 'Side question 旧会话上下文已超过阈值被 Hook 拦截，改用只读新会话重试…');
          result = await runAttempt(false);
        }
        if (result.ok) {
          this.appendLog(parent, `Side question 回答：\n${result.text}`);
          resolve({ ok: true, text: result.text });
          return;
        }
        const error = truncate(result.error || result.text || 'Side question 执行失败', 4000);
        this.appendLog(parent, `Side question 失败：${error}`);
        resolve({ ok: false, text: result.text, error });
      })();
    });
  }

  counts(): { running: number; queued: number } {
    let running = 0;
    let queued = 0;
    for (const t of this.tasks) {
      if (t.status === 'running') running += 1;
      else if (t.status === 'queued') queued += 1;
    }
    return { running, queued };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const child of [...this.sideChildren]) {
      killProcessTree(child, child.pid, false);
    }
    this.sideChildren.clear();
    const active = [...this.running.entries()];
    for (const [id, entry] of active) {
      const task = this.getTask(id);
      if (task) {
        task.interrupted = true;
        task.status = 'failed';
        task.endedAt = Date.now();
        task.error = 'VS Code 已关闭或重启，任务中断';
        this.appendLog(task, `===== ${new Date().toISOString()} 中断：VS Code 关闭 =====`);
      }
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      entry.finished = true;
      this.killChild(entry);
    }
    this.running.clear();
    this.saveNow();
  }
}
