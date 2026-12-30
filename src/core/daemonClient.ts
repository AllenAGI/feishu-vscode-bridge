import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  BridgeSettings,
  ConnectionState,
  IncomingMessage,
  NotifyInput,
  Task,
  WorkspaceInfo,
} from './types.ts';
import { pidAlive } from './registry.ts';

export interface DaemonRuntime {
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: number;
  home?: string;
  daemon?: boolean;
}

export function readDaemonRuntime(homeDir: string): DaemonRuntime | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(homeDir, 'runtime.json'), 'utf8')) as DaemonRuntime;
    if (!raw || typeof raw.port !== 'number' || typeof raw.token !== 'string' || typeof raw.pid !== 'number') return null;
    return raw;
  } catch {
    return null;
  }
}

export function isDaemonRuntime(runtime: DaemonRuntime | null): runtime is DaemonRuntime {
  return !!runtime && runtime.daemon === true && pidAlive(runtime.pid);
}

/** Spawn the standalone execution core detached from the extension host. */
export function spawnDaemonProcess(opts: { homeDir: string; scriptPath: string; env?: Record<string, string> }): ChildProcess {
  const child = spawn(process.execPath, [opts.scriptPath, '--home', opts.homeDir], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ...(opts.env ?? {}),
      FEISHU_BRIDGE_HOME: opts.homeDir,
      // When running on desktop Electron, process.execPath is Code.exe; run it as plain Node.
      ELECTRON_RUN_AS_NODE: '1',
    },
    windowsHide: true,
  });
  child.unref();
  return child;
}

type RefreshCallback = () => void;

/**
 * Extension-side client for the standalone daemon. Mirrors the subset of the
 * Bridge surface used by the VS Code UI/commands and keeps a cached view of
 * status + tasks updated by lightweight local polling.
 */
export class DaemonClient {
  readonly kind = 'daemon' as const;
  homeDir: string;
  connState: ConnectionState = 'connecting';
  connDetail = '';
  connError = '';
  transport: { kind: 'openapi' | 'mock' } | null = null;
  apiServer: { port: number } | null = null;
  daemonPid: number | undefined;
  version = '';
  status: Record<string, any> | null = null;
  tasks: {
    tasks: Task[];
    counts(): { running: number; queued: number; pending: number };
    getTask(id: number): Task | undefined;
    getLog(task: Task, maxChars?: number): string;
  };
  private polling: NodeJS.Timeout | undefined;
  private refreshing: Promise<void> | null = null;
  private refreshQueued = false;
  private onUpdate: RefreshCallback | undefined;

  constructor(homeDir: string) {
    this.homeDir = homeDir;
    this.tasks = {
      tasks: [],
      counts: () => {
        const fromStatus = this.status?.counts;
        if (fromStatus && typeof fromStatus === 'object') {
          return {
            running: Number(fromStatus.running) || 0,
            queued: Number(fromStatus.queued) || 0,
            pending: Number(fromStatus.pending) || 0,
          };
        }
        return {
          running: this.tasks.tasks.filter((t) => t.status === 'running').length,
          queued: this.tasks.tasks.filter((t) => t.status === 'queued').length,
          pending: 0,
        };
      },
      getTask: (id: number) => this.tasks.tasks.find((t) => t.id === id),
      // Logs are fetched asynchronously via getTaskDetail(); keep this for API parity.
      getLog: () => '',
    };
  }

  private async request<T = any>(
    method: string,
    pathname: string,
    body?: unknown,
    opts: { raw?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const runtime = readDaemonRuntime(this.homeDir);
    if (!runtime) throw new Error('执行核心未运行（找不到 runtime.json）');
    const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const text = await response.text();
    if (opts.raw) {
      if (!response.ok) throw new Error(parseErrorText(text) || `HTTP ${response.status}`);
      return text as unknown as T;
    }
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* non-json */
    }
    if (!response.ok) throw new Error((typeof data?.error === 'string' && data.error) || parseErrorText(text) || `HTTP ${response.status}`);
    return data as T;
  }

  async getStatus(): Promise<Record<string, any>> {
    const status = await this.request<Record<string, any>>('GET', '/status');
    this.applyStatus(status);
    return status;
  }

  private applyStatus(status: Record<string, any>): void {
    this.status = status;
    const connection = status?.connection ?? {};
    this.connState = (connection.state as ConnectionState) || 'error';
    this.connDetail = typeof connection.detail === 'string' ? connection.detail : '';
    this.connError = typeof connection.error === 'string' ? connection.error : '';
    this.transport = connection.transport && connection.transport !== 'none' ? { kind: connection.transport } : null;
    this.apiServer = typeof status?.apiPort === 'number' ? { port: status.apiPort } : null;
    this.daemonPid = typeof status?.pid === 'number' ? status.pid : undefined;
    this.version = typeof status?.version === 'string' ? status.version : '';
  }

  canNotify(): boolean {
    return !!this.status?.canNotify;
  }

  async refreshNow(): Promise<void> {
    if (this.refreshing) {
      this.refreshQueued = true;
      return this.refreshing;
    }
    const run = (async () => {
      try {
        const [status, tasksRes] = await Promise.all([
          this.request<Record<string, any>>('GET', '/status'),
          this.request<{ tasks?: any[] }>('GET', '/tasks'),
        ]);
        this.applyStatus(status);
        this.tasks.tasks = Array.isArray(tasksRes?.tasks) ? (tasksRes.tasks as Task[]) : [];
      } catch (error) {
        this.connState = 'error';
        this.connDetail = '';
        this.connError = `无法连接执行核心：${error instanceof Error ? error.message : String(error)}`;
      }
    })();
    this.refreshing = run;
    try {
      await run;
    } finally {
      this.refreshing = null;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refreshNow();
      }
      try {
        this.onUpdate?.();
      } catch {
        /* ignore */
      }
    }
  }

  startPolling(onUpdate: RefreshCallback, intervalMs = 1500): void {
    this.onUpdate = onUpdate;
    this.stopPolling();
    void this.refreshNow();
    this.polling = setInterval(() => void this.refreshNow(), intervalMs);
    this.polling.unref?.();
  }

  stopPolling(): void {
    if (this.polling) clearInterval(this.polling);
    this.polling = undefined;
  }

  async getTaskDetail(id: number): Promise<{ task: Task; log: string } | undefined> {
    let task: Task;
    try {
      const res = await this.request<{ task?: any }>('GET', `/tasks/${id}`);
      if (!res?.task) return undefined;
      task = res.task as Task;
    } catch {
      return undefined;
    }
    let log = '';
    try {
      log = await this.request<string>('GET', `/tasks/${id}/log`, undefined, { raw: true, timeoutMs: 30_000 });
    } catch {
      log = '';
    }
    return { task, log };
  }

  async stopTask(id: number): Promise<{ ok: boolean; message: string }> {
    const res = await this.request<{ ok?: boolean; message?: string }>('POST', `/tasks/${id}/stop`, {});
    void this.refreshNow();
    return { ok: !!res?.ok, message: String(res?.message ?? (res?.ok ? `正在停止任务 #${id}` : `停止任务 #${id} 失败`)) };
  }

  async retryTaskById(id: number): Promise<Task | undefined> {
    try {
      const res = await this.request<{ task?: Task }>('POST', `/tasks/${id}/retry`, {});
      void this.refreshNow();
      return res?.task as Task | undefined;
    } catch (error) {
      if (error instanceof Error && /找不到任务/.test(error.message)) return undefined;
      throw error;
    }
  }

  async dispatchLocalTask(
    prompt: string,
    opts: { workspace?: string; agent?: string; source?: 'vscode' | 'cli' } = {},
  ): Promise<Task> {
    const res = await this.request<{ task?: Task }>('POST', '/tasks', {
      prompt,
      workspace: opts.workspace,
      agent: opts.agent,
      source: opts.source ?? 'vscode',
    });
    if (!res?.task) throw new Error('执行核心未返回任务');
    void this.refreshNow();
    return res.task as Task;
  }

  async notify(input: NotifyInput): Promise<any> {
    return this.request(
      'POST',
      '/notify',
      {
        title: input.title,
        body: input.body,
        level: input.level,
        target: input.target,
        workspace: input.workspace,
        sessionId: input.sessionId,
        agent: input.agent,
        source: input.source,
        taskSummary: input.taskSummary,
        turnKey: input.turnKey,
      },
      { timeoutMs: 60_000 },
    );
  }

  async handleIncomingMessage(msg: IncomingMessage): Promise<void> {
    await this.request('POST', '/mock/incoming', {
      text: msg.text,
      chatId: msg.chatId,
      chatType: msg.chatType,
      senderOpenId: msg.senderOpenId,
      mentionedBot: msg.mentionedBot,
    });
  }

  async restartTransport(): Promise<void> {
    await this.request('POST', '/admin/restart-transport', {});
    await this.refreshNow();
  }

  async updateSettings(settings: BridgeSettings): Promise<void> {
    await this.request('POST', '/admin/settings', settings, { timeoutMs: 30_000 });
    await this.refreshNow();
  }

  async doctor(): Promise<{ ok: boolean; text: string; version?: string }> {
    return this.request('GET', '/doctor');
  }
}

function parseErrorText(text: string): string | null {
  try {
    const j = JSON.parse(text);
    return typeof j?.error === 'string' ? j.error : null;
  } catch {
    return text ? text.slice(0, 300) : null;
  }
}

export type { WorkspaceInfo };
