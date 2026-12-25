import { spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as readline from 'node:readline';
import { removeRegistration, writeRegistration, type WindowRegistration } from './registry.ts';
import type { QuotedDeliveryRequest, QuotedDeliveryResult, WorkspaceInfo } from './types.ts';

export interface WindowAgentOptions {
  homeDir: string;
  windowId: string;
  getWorkspaces: () => WorkspaceInfo[];
  log: (line: string) => void;
  /** Deliver a quoted prompt into this window's Claude Code chat / terminal session. */
  deliverClaudeChat?: (request: QuotedDeliveryRequest) => Promise<QuotedDeliveryResult>;
}

interface RunningChild {
  child: ChildProcess;
  taskId: number;
  killTimer?: NodeJS.Timeout;
}

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}

/**
 * Runs in every VS Code window that shares a bridge home. It registers the
 * window's workspace folders and exposes a local HTTP endpoint that executes
 * agent processes on behalf of the primary window's Bridge.
 */
export class WindowAgent {
  readonly homeDir: string;
  readonly windowId: string;
  readonly token: string;
  port = 0;
  private opts: WindowAgentOptions;
  private server: http.Server | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private children = new Map<number, RunningChild>();
  private startedAt = Date.now();
  private started = false;
  private stopped = false;

  constructor(opts: WindowAgentOptions) {
    this.opts = opts;
    this.homeDir = opts.homeDir;
    this.windowId = opts.windowId;
    this.token = crypto.randomBytes(24).toString('hex');
  }

  registration(): WindowRegistration {
    return {
      windowId: this.windowId,
      pid: process.pid,
      port: this.port,
      token: this.token,
      workspaces: this.opts.getWorkspaces(),
      startedAt: this.startedAt,
      heartbeatAt: Date.now(),
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        try {
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
        } catch {
          /* ignore */
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo | null;
    this.port = addr && typeof addr === 'object' ? addr.port : 0;
    this.server = server;
    this.started = true;
    this.writeRegistration();
    this.heartbeat = setInterval(() => this.writeRegistration(), 3000);
    this.heartbeat.unref?.();
    this.opts.log(`窗口执行服务已启动：${this.windowId} · 127.0.0.1:${this.port}`);
  }

  updateWorkspaces(): void {
    if (this.started && !this.stopped && this.port) this.writeRegistration();
  }

  private writeRegistration(): void {
    if (this.stopped || !this.port) return;
    try {
      writeRegistration(this.homeDir, this.registration());
    } catch (error) {
      this.opts.log(`写入窗口注册信息失败：${String(error)}`);
    }
  }

  private authorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/ping') {
      sendJson(res, 200, { ok: true, windowId: this.windowId, workspaces: this.opts.getWorkspaces() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/exec') {
      await this.handleExec(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/kill') {
      await this.handleKill(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/claude-chat') {
      await this.handleClaudeChat(req, res);
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  private async handleClaudeChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: any;
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const workspace = typeof body?.workspace === 'string' ? body.workspace.trim() : '';
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    const agent = typeof body?.agent === 'string' && body.agent.trim() ? body.agent.trim() : 'claude';
    const source = typeof body?.source === 'string' && body.source.trim() ? body.source.trim() : undefined;
    if (!workspace || !sessionId || !prompt) {
      sendJson(res, 400, { ok: false, error: '参数不完整：需要 workspace、sessionId、prompt' });
      return;
    }
    if (!this.opts.deliverClaudeChat) {
      sendJson(res, 200, { ok: false, error: '本窗口未启用 Claude Code 聊天投递' });
      return;
    }
    try {
      const result = await this.opts.deliverClaudeChat({ workspace, sessionId, prompt, agent, source });
      sendJson(res, 200, { ok: !!result?.ok, error: result?.error, mode: result?.mode });
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleExec(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: any;
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const taskId = Number(body?.taskId);
    const command = typeof body?.command === 'string' ? body.command : '';
    const args = Array.isArray(body?.args) ? body.args.map(String) : [];
    const cwd = typeof body?.cwd === 'string' ? body.cwd : '';
    const extraEnv: Record<string, string> =
      body?.env && typeof body.env === 'object' ? (body.env as Record<string, string>) : {};
    if (!Number.isInteger(taskId) || !command || !cwd) {
      sendJson(res, 400, { ok: false, error: '参数不完整' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.flushHeaders?.();
    const send = (evt: object): void => {
      try {
        if (!res.writableEnded) res.write(`${JSON.stringify(evt)}\n`);
      } catch {
        /* client gone */
      }
    };

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      send({ type: 'error', error: error instanceof Error ? error.message : String(error) });
      res.end();
      return;
    }

    // If the same task id is somehow re-run here, stop the previous process first.
    const previous = this.children.get(taskId);
    if (previous) this.killChild(previous);

    const running: RunningChild = { child, taskId };
    this.children.set(taskId, running);
    let finished = false;
    const finalize = (evt: object): void => {
      if (finished) return;
      finished = true;
      if (running.killTimer) clearTimeout(running.killTimer);
      if (this.children.get(taskId) === running) this.children.delete(taskId);
      send(evt);
      try {
        res.end();
      } catch {
        /* ignore */
      }
    };

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => send({ type: 'line', stream: 'stdout', text: line }));
    }
    if (child.stderr) {
      const rl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      rl.on('line', (line) => send({ type: 'line', stream: 'stderr', text: line }));
    }
    child.on('error', (error) => finalize({ type: 'error', error: error.message }));
    child.on('close', (code, signal) => finalize({ type: 'exit', code: code ?? null, signal: signal ?? null }));

    // The primary window went away mid-task: don't leave an orphan agent running.
    res.on('close', () => {
      if (!finished) this.killChild(running);
    });
  }

  private killChild(running: RunningChild, force = false): void {
    const pid = running.child.pid;
    try {
      if (process.platform !== 'win32' && pid) process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
      else running.child.kill(force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      try {
        running.child.kill(force ? 'SIGKILL' : 'SIGTERM');
      } catch {
        /* ignore */
      }
    }
    if (!force && !running.killTimer) {
      running.killTimer = setTimeout(() => this.killChild(running, true), 5000);
      running.killTimer.unref?.();
    }
  }

  private async handleKill(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: any = {};
    try {
      body = await readBody(req);
    } catch {
      /* ignore */
    }
    const taskId = Number(body?.taskId);
    const running = Number.isInteger(taskId) ? this.children.get(taskId) : undefined;
    if (!running) {
      sendJson(res, 200, { ok: true, message: '任务不在本窗口运行' });
      return;
    }
    this.killChild(running);
    sendJson(res, 200, { ok: true, message: '已请求终止' });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    removeRegistration(this.homeDir, this.windowId);
    for (const running of [...this.children.values()]) this.killChild(running);
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 1500);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
