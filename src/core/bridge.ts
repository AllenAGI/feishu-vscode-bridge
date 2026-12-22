import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  adoptCard,
  helpCard,
  listCard,
  logCard,
  notifyCard,
  panelCard,
  statusCard,
  targetLabel,
  taskCard,
  textCard,
  unauthorizedCard,
} from './cards.ts';
import { OpenApiTransport } from './feishuTransport.ts';
import { startApiServer, type ApiServer } from './httpApi.ts';
import {
  findClaudeSession,
  findCodexSession,
  listClaudeSessions,
  listCodexSessions,
  sourceLabel,
  type LocalSessionInfo,
} from './localSessions.ts';
import { MockTransport } from './mockTransport.ts';
import { TaskManager } from './taskManager.ts';
import type {
  BridgeSettings,
  ConnectionState,
  IncomingMessage,
  NotifyInput,
  Task,
  Transport,
  WorkspaceInfo,
  CardAction,
  CardActionResponse,
} from './types.ts';
import { ensureDirSync, firstLine, formatClock, formatDuration, tail, timeAgo, truncate, writeFileAtomicSync } from './util.ts';
import { normalizeVoiceCommand, transcribeAudioBuffer } from './voice.ts';

export const BRIDGE_VERSION = '0.13.0';

const AGENT_CHOICES = ['claude', 'codex', 'custom'];

export interface BridgeOptions {
  homeDir: string;
  getSettings: () => BridgeSettings;
  getWorkspaces: () => WorkspaceInfo[];
  log: (line: string) => void;
  extraEnv?: () => Record<string, string>;
  onUpdate?: () => void;
  /** This window's id in the shared window registry (multi-window routing). */
  localWindowId?: string;
  /** Execute an agent in another VS Code window that owns the workspace. */
  execRemote?: (windowId: string, request: import('./remoteExec.ts').RemoteExecRequest) => import('./remoteExec.ts').RemoteExecHandle;
  /** Override local voice transcription (tests). */
  transcribeAudio?: (audio: Buffer) => Promise<string>;
}

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Bridge {
  homeDir: string;
  dataDir: string;
  tasks: TaskManager;
  transport: Transport | null = null;
  apiServer: ApiServer | null = null;
  apiToken = '';
  connState: ConnectionState = 'stopped';
  connDetail = '';
  connError = '';
  closing = false;
  private opts: BridgeOptions;
  private chatWorkspace = new Map<string, string>();
  private chatAgent = new Map<string, string>();
  private seenOrder: string[] = [];
  private seen = new Set<string>();
  private cardTimers = new Map<number, NodeJS.Timeout>();
  private cardLastUpdate = new Map<number, number>();
  private cardChains = new Map<number, Promise<void>>();
  private transportSignature = '';
  private apiPortRunning = 0;
  private apiPortRequested = 0;
  private runtimeFile: string;
  private notifyTargetsFile: string;
  private chatPrefsFile: string;
  private extraNotifyTargets: Array<{ receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }> = [];

  constructor(opts: BridgeOptions) {
    this.opts = opts;
    this.homeDir = opts.homeDir;
    this.dataDir = path.join(opts.homeDir, 'data');
    this.runtimeFile = path.join(opts.homeDir, 'runtime.json');
    this.notifyTargetsFile = path.join(this.dataDir, 'notify-targets.json');
    this.chatPrefsFile = path.join(this.dataDir, 'chat-prefs.json');
    ensureDirSync(this.dataDir);
    ensureDirSync(path.join(this.dataDir, 'logs'));
    this.loadExtraTargets();
    this.loadChatPrefs();
    this.tasks = new TaskManager({
      dataDir: this.dataDir,
      getSettings: opts.getSettings,
      getWorkspaces: opts.getWorkspaces,
      log: opts.log,
      extraEnv: opts.extraEnv,
      localWindowId: opts.localWindowId,
      execRemote: opts.execRemote,
    });
    this.tasks.on('task', (task: Task, kind: string) => {
      void this.onTaskEvent(task, kind);
    });
    this.tasks.on('changed', () => this.touch());
  }

  private log(line: string): void {
    this.opts.log(line);
  }

  private touch(): void {
    try {
      this.opts.onUpdate?.();
    } catch {
      /* ignore */
    }
  }

  /** Topic threads get their own workspace / agent / session scope inside the same chat. */
  private scopeOf(msg: { chatId: string; threadId?: string }): string {
    return msg.threadId ? `${msg.chatId}:${msg.threadId}` : msg.chatId;
  }

  private setState(state: ConnectionState, detail = '', error = ''): void {
    this.connState = state;
    this.connDetail = detail;
    this.connError = error;
    this.touch();
  }

  async start(): Promise<void> {
    ensureDirSync(this.homeDir);
    await this.startApi();
    await this.startTransport();
    this.tasks.resume();
    this.touch();
  }

  private async startApi(): Promise<void> {
    const settings = this.opts.getSettings();
    if (this.apiServer) {
      await this.stopApi();
    }
    this.apiToken = crypto.randomBytes(24).toString('hex');
    const basePort = Number(settings.apiPort) || 17766;
    this.apiPortRequested = basePort;
    try {
      let server: ApiServer | null = null;
      let lastError: unknown;
      // Multiple profiles (e.g. one per VS Code window) share the same default port, so
      // fall through to the next free port when the requested one is taken.
      for (let attempt = 0; attempt < 20 && !server; attempt += 1) {
        try {
          server = await startApiServer({
            port: basePort + attempt,
            token: this.apiToken,
            log: (line) => this.log(line),
            handle: (method, pathname, body) => this.handleApiRequest(method, pathname, body),
          });
        } catch (error) {
          lastError = error;
          if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') break;
        }
      }
      if (!server) throw lastError ?? new Error('没有可用端口');
      this.apiServer = server;
      this.apiPortRunning = server.port;
      const runtime = {
        port: server.port,
        token: this.apiToken,
        pid: process.pid,
        version: BRIDGE_VERSION,
        startedAt: Date.now(),
        home: this.homeDir,
      };
      writeFileAtomicSync(this.runtimeFile, JSON.stringify(runtime, null, 2));
      try {
        fs.chmodSync(this.runtimeFile, 0o600);
      } catch {
        /* ignore */
      }
      this.log(`本地 API 已启动：http://127.0.0.1:${server.port}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.apiServer = null;
      this.apiPortRunning = 0;
      this.log(`本地 API 启动失败（端口 ${basePort}）：${msg}`);
    }
  }

  private async stopApi(): Promise<void> {
    const server = this.apiServer;
    this.apiServer = null;
    this.apiPortRunning = 0;
    if (server) {
      try {
        await server.close();
      } catch {
        /* ignore */
      }
    }
    try {
      if (fs.existsSync(this.runtimeFile)) {
        const data = JSON.parse(fs.readFileSync(this.runtimeFile, 'utf8'));
        if (data?.pid === process.pid) fs.unlinkSync(this.runtimeFile);
      }
    } catch {
      /* ignore */
    }
  }

  private connectionSignature(settings: BridgeSettings): string {
    return [settings.transport, settings.domain, settings.appId, settings.appSecret].join('|');
  }

  private async startTransport(): Promise<void> {
    await this.stopTransport();
    const settings = this.opts.getSettings();
    this.transportSignature = this.connectionSignature(settings);
    if (settings.transport === 'mock') {
      const mock = new MockTransport({ dataDir: this.dataDir, log: (line) => this.log(line) });
      this.transport = mock;
      mock.onMessage((msg) => this.handleIncomingMessage(msg));
      mock.onCardAction((action) => this.handleCardAction(action));
      this.setState('mock', '本地模拟模式（不连飞书）');
      await mock.start();
      return;
    }
    if (!settings.appId || !settings.appSecret) {
      this.transport = null;
      this.setState('unconfigured', '未配置 App ID / App Secret');
      return;
    }
    const openapi = new OpenApiTransport({
      appId: settings.appId,
      appSecret: settings.appSecret,
      domain: settings.domain,
      log: (line) => this.log(line),
      onStateChange: (state, detail, error) => {
        if (this.transport !== openapi) return;
        this.setState(state, detail ?? '', error ?? '');
      },
    });
    this.transport = openapi;
    openapi.onMessage((msg) => this.handleIncomingMessage(msg));
    openapi.onCardAction((action) => this.handleCardAction(action));
    this.setState('connecting', '正在连接飞书…');
    try {
      await openapi.start();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.log(`飞书长连接启动失败：${msg}`);
      this.setState('error', '', msg);
    }
  }

  private async stopTransport(): Promise<void> {
    const old = this.transport;
    this.transport = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        /* ignore */
      }
    }
    if (old) this.setState('stopped');
  }

  /** Re-read settings after a configuration change. Restarts transport/API only when needed. */
  async applySettings(): Promise<void> {
    const settings = this.opts.getSettings();
    if (this.connectionSignature(settings) !== this.transportSignature) {
      this.log('检测到飞书连接配置变化，重启连接…');
      await this.startTransport();
    }
    if (settings.apiPort !== this.apiPortRequested) {
      this.log('检测到 API 端口变化，重启本地 API…');
      await this.startApi();
    } else if (!this.apiServer) {
      await this.startApi();
    }
    this.tasks.resume();
    this.touch();
  }

  async restartTransport(): Promise<void> {
    await this.startTransport();
    this.touch();
  }

  async dispose(): Promise<void> {
    this.closing = true;
    for (const timer of this.cardTimers.values()) clearTimeout(timer);
    this.cardTimers.clear();
    await this.stopTransport();
    await this.stopApi();
    await this.tasks.dispose();
  }

  // ---------------------------------------------------------------------------
  // Messaging helpers

  private isOnline(): boolean {
    return this.connState === 'connected' || this.connState === 'mock';
  }

  /** Whether a proactive Feishu notification can be delivered right now. */
  canNotify(): boolean {
    return !!this.transport && this.isOnline() && this.notificationTargets().length > 0;
  }

  stopTask(id: number): { ok: boolean; message: string } {
    const r = this.tasks.stop(id);
    if (r.ok) this.scheduleCardUpdate(id, true);
    return r;
  }

  retryTaskById(id: number): Task | undefined {
    const old = this.tasks.getTask(id);
    if (!old) return undefined;
    return this.retryTask(old);
  }

  private allowedIds(settings: BridgeSettings): string[] {
    return settings.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean);
  }

  private defaultTarget(): { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' } | null {
    const settings = this.opts.getSettings();
    if (settings.defaultReceiveId && settings.defaultReceiveId.trim()) {
      return { receiveId: settings.defaultReceiveId.trim(), receiveIdType: settings.defaultReceiveIdType || 'open_id' };
    }
    const first = this.allowedIds(settings)[0];
    if (first) return { receiveId: first, receiveIdType: 'open_id' };
    return null;
  }

  private loadExtraTargets(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.notifyTargetsFile, 'utf8')) as unknown;
      if (!Array.isArray(data)) return;
      const types = new Set(['open_id', 'chat_id', 'user_id', 'email']);
      this.extraNotifyTargets = data
        .filter(
          (t: any) =>
            t && typeof t.receiveId === 'string' && t.receiveId && types.has(String(t.receiveIdType)),
        )
        .map((t: any) => ({ receiveId: String(t.receiveId), receiveIdType: t.receiveIdType }));
    } catch {
      this.extraNotifyTargets = [];
    }
  }

  private saveExtraTargets(): void {
    try {
      writeFileAtomicSync(this.notifyTargetsFile, JSON.stringify(this.extraNotifyTargets, null, 2));
    } catch (error) {
      this.log(`保存通知目标失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Recipients for VS Code / CLI task progress cards and proactive notifications.
   * Once any group target is configured, the owner's private chat no longer gets
   * a duplicate copy. Group targets that selected a workspace via /ws only get
   * notifications for that workspace (unbound groups receive every workspace).
   */
  private notificationTargets(workspacePath?: string): Array<{
    receiveId: string;
    receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
  }> {
    const settings = this.opts.getSettings();
    const list: Array<{ receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }> = [];
    const seen = new Set<string>();
    const filterPath = workspacePath ? path.resolve(workspacePath) : undefined;
    const add = (target: { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' } | null) => {
      if (!target || !target.receiveId) return;
      const key = `${target.receiveIdType}:${target.receiveId}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push(target);
    };
    const addGroup = (target: { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }) => {
      if (filterPath && target.receiveIdType === 'chat_id') {
        const bound = this.boundWorkspaceForChat(target.receiveId);
        if (bound && path.resolve(bound) !== filterPath) return;
      }
      add(target);
    };
    const defaultT = this.defaultTarget();
    let hasConfiguredTarget = false;
    // An explicitly configured chat as default always receives notifications.
    if (defaultT && defaultT.receiveIdType !== 'open_id') {
      hasConfiguredTarget = true;
      add(defaultT);
    }
    for (const raw of settings.notifyChatIds ?? []) {
      const id = String(raw).trim();
      if (!id) continue;
      hasConfiguredTarget = true;
      const target = { receiveId: id, receiveIdType: id.startsWith('ou_') ? ('open_id' as const) : ('chat_id' as const) };
      if (target.receiveIdType === 'open_id') add(target);
      else addGroup(target);
    }
    for (const t of this.extraNotifyTargets) {
      hasConfiguredTarget = true;
      addGroup(t);
    }
    // Fall back to the private chat only when no group/explicit target is configured.
    if (!hasConfiguredTarget && defaultT) add(defaultT);
    return list;
  }

  private notReadyReason(): string {
    if (!this.transport) {
      return '尚未配置飞书应用：请运行命令「飞书桥: 配置飞书应用」，或在设置里填写 feishuBridge.appId 并通过配置命令保存 App Secret。';
    }
    if (this.connState === 'error') return `飞书连接异常：${this.connError || '未知错误'}`;
    if (this.connState === 'connecting') return '飞书长连接还在建立中，请稍候再试';
    if (this.connState === 'stopped') return '飞书连接已停止';
    if (this.connState === 'unconfigured') return '尚未配置飞书应用';
    return '飞书连接不可用';
  }

  async notify(input: NotifyInput): Promise<{
    ok: true;
    messageId?: string;
    messageIds?: string[];
    skipped?: boolean;
  }> {
    if (!this.transport || !this.isOnline()) {
      throw new ApiError(503, this.notReadyReason());
    }
    const configured = this.notificationTargets();
    const workspacePath = input.workspace ? this.resolveWorkspacePath(input.workspace) : undefined;
    const targets = input.target ? [input.target] : this.notificationTargets(workspacePath);
    if (!input.target && !configured.length) {
      throw new ApiError(400, '没有默认的飞书接收者：请配置 feishuBridge.defaultReceiveId 或 allowedOpenIds。');
    }
    if (!targets.length) {
      this.log(`通知没有匹配的工作区目标（${workspacePath ?? input.workspace ?? '未知'}），已跳过`);
      return { ok: true, skipped: true, messageIds: [] };
    }
    const card = notifyCard({ title: input.title, body: input.body, level: input.level });
    const messageIds: string[] = [];
    let lastError: unknown;
    for (const target of targets) {
      try {
        const id = await this.transport.sendCard(target, card);
        if (id) messageIds.push(id);
      } catch (error) {
        lastError = error;
        this.log(
          `发送通知到 ${target.receiveIdType}:${target.receiveId} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!messageIds.length) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '发送通知失败'));
    }
    return { ok: true, messageId: messageIds[0], messageIds };
  }

  private async reply(msg: IncomingMessage, card: object): Promise<void> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return;
    try {
      if (msg.messageId) {
        await transport.replyCard(msg.messageId, card, { replyInThread: Boolean(msg.threadId) });
        return;
      }
      if (msg.chatId) {
        await transport.sendCard({ receiveId: msg.chatId, receiveIdType: 'chat_id' }, card);
      }
    } catch (error) {
      this.log(`回复飞书消息失败：${error instanceof Error ? error.message : String(error)}`);
      try {
        if (msg.chatId) await transport.sendCard({ receiveId: msg.chatId, receiveIdType: 'chat_id' }, card);
      } catch (fallbackError) {
        this.log(`补发飞书消息也失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Task lifecycle → Feishu card updates

  private async onTaskEvent(task: Task, kind: string): Promise<void> {
    if (this.closing) return;
    try {
      if (kind === 'created') {
        await this.sendInitialCard(task);
      } else if (kind === 'started') {
        this.scheduleCardUpdate(task.id, true);
      } else if (kind === 'progress') {
        this.scheduleCardUpdate(task.id, false);
      } else if (kind === 'finished') {
        this.scheduleCardUpdate(task.id, true);
      }
    } catch (error) {
      this.log(`任务 #${task.id} 卡片更新出错：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private queuedAhead(taskId: number): number {
    let count = 0;
    for (const t of this.tasks.tasks) {
      if (t.status === 'queued' && t.id < taskId) count += 1;
    }
    return count;
  }

  private async sendInitialCard(task: Task): Promise<void> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return;
    const settings = this.opts.getSettings();
    const card = taskCard(task, { maxResultChars: settings.maxResultChars, queuedAhead: this.queuedAhead(task.id) });
    const messageIds: string[] = [];
    try {
      if (task.sourceMessageId) {
        const id = await transport.replyCard(task.sourceMessageId, card, {
          replyInThread: Boolean(task.threadId),
        });
        if (id) messageIds.push(id);
      } else if (task.chatId) {
        const id = await transport.sendCard({ receiveId: task.chatId, receiveIdType: 'chat_id' }, card);
        if (id) messageIds.push(id);
      } else {
        const targets = this.notificationTargets(task.workspace);
        if (!targets.length) {
          this.log(`任务 #${task.id} 没有可用的飞书接收者，跳过卡片通知`);
          return;
        }
        for (const target of targets) {
          try {
            const id = await transport.sendCard(target, card);
            if (id) messageIds.push(id);
          } catch (error) {
            this.log(
              `发送任务 #${task.id} 卡片到 ${target.receiveIdType}:${target.receiveId} 失败：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (!messageIds.length) return;
      }
    } catch (error) {
      this.log(`发送任务 #${task.id} 卡片失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (messageIds.length) {
      this.tasks.setCardMessages(task.id, messageIds);
      // Task might have already progressed while the first message was being sent.
      if (task.status !== 'queued') this.scheduleCardUpdate(task.id, true);
    }
  }

  private scheduleCardUpdate(taskId: number, immediate: boolean): void {
    const task = this.tasks.getTask(taskId);
    if (!task || (!task.cardMessageId && !task.cardMessageIds?.length)) return;
    const existing = this.cardTimers.get(taskId);
    if (existing) {
      if (!immediate) return;
      clearTimeout(existing);
      this.cardTimers.delete(taskId);
    }
    const settings = this.opts.getSettings();
    const interval = Math.max(1, Number(settings.progressIntervalSeconds) || 5) * 1000;
    const last = this.cardLastUpdate.get(taskId) ?? 0;
    const wait = immediate ? 0 : Math.max(0, interval - (Date.now() - last));
    if (wait === 0) {
      void this.flushCard(taskId);
      return;
    }
    const timer = setTimeout(() => {
      this.cardTimers.delete(taskId);
      void this.flushCard(taskId);
    }, wait);
    timer.unref?.();
    this.cardTimers.set(taskId, timer);
  }

  private flushCard(taskId: number): Promise<void> {
    const prev = this.cardChains.get(taskId) ?? Promise.resolve();
    const next = prev
      .then(() => this.doFlushCard(taskId))
      .catch(() => undefined)
      .finally(() => {
        if (this.cardChains.get(taskId) === next) this.cardChains.delete(taskId);
      });
    this.cardChains.set(taskId, next);
    return next;
  }

  private async doFlushCard(taskId: number): Promise<void> {
    const task = this.tasks.getTask(taskId);
    const transport = this.transport;
    if (!task || !transport || !this.isOnline()) return;
    const ids = task.cardMessageIds?.length
      ? [...task.cardMessageIds]
      : task.cardMessageId
        ? [task.cardMessageId]
        : [];
    if (!ids.length) return;
    const settings = this.opts.getSettings();
    const card = taskCard(task, { maxResultChars: settings.maxResultChars });
    const final = task.status === 'succeeded' || task.status === 'failed' || task.status === 'stopped';
    for (const messageId of ids) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await transport.patchCard(messageId, card);
          this.cardLastUpdate.set(taskId, Date.now());
          break;
        } catch (error) {
          if (attempt === 0 && final) {
            await new Promise((resolve) => setTimeout(resolve, 1200));
            continue;
          }
          this.log(
            `更新任务 #${taskId} 卡片 ${messageId} 失败：${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Feishu → VS Code

  private rememberMessage(id: string): void {
    this.seen.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > 800) {
      const old = this.seenOrder.shift();
      if (old) this.seen.delete(old);
    }
  }

  resolveChatWorkspace(chatId: string): WorkspaceInfo | undefined {
    const workspaces = this.opts.getWorkspaces();
    if (!workspaces.length) return undefined;
    const saved = this.chatWorkspace.get(chatId);
    if (saved) {
      const found = workspaces.find((w) => w.path === saved);
      if (found) return found;
      this.chatWorkspace.delete(chatId);
    }
    return workspaces[0];
  }

  currentAgent(chatId: string): string {
    return this.chatAgent.get(chatId) || this.opts.getSettings().agent || 'claude';
  }

  private loadChatPrefs(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.chatPrefsFile, 'utf8')) as Record<
        string,
        { workspacePath?: unknown; agent?: unknown }
      >;
      if (!data || typeof data !== 'object') return;
      for (const [scope, pref] of Object.entries(data)) {
        if (!scope || !pref || typeof pref !== 'object') continue;
        if (typeof pref.workspacePath === 'string' && pref.workspacePath) {
          this.chatWorkspace.set(scope, pref.workspacePath);
        }
        if (typeof pref.agent === 'string' && AGENT_CHOICES.includes(pref.agent)) {
          this.chatAgent.set(scope, pref.agent);
        }
      }
    } catch {
      /* no saved prefs yet */
    }
  }

  private saveChatPrefs(): void {
    try {
      const scopes = new Set([...this.chatWorkspace.keys(), ...this.chatAgent.keys()]);
      const out: Record<string, { workspacePath?: string; agent?: string }> = {};
      for (const scope of scopes) {
        const pref: { workspacePath?: string; agent?: string } = {};
        const workspacePath = this.chatWorkspace.get(scope);
        if (workspacePath) pref.workspacePath = workspacePath;
        const agent = this.chatAgent.get(scope);
        if (agent) pref.agent = agent;
        if (Object.keys(pref).length) out[scope] = pref;
      }
      writeFileAtomicSync(this.chatPrefsFile, JSON.stringify(out, null, 2));
    } catch (error) {
      this.log(`保存会话偏好失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private setChatWorkspace(scope: string, workspacePath: string): void {
    this.chatWorkspace.set(scope, workspacePath);
    this.saveChatPrefs();
  }

  private setChatAgent(scope: string, agent: string): void {
    this.chatAgent.set(scope, agent);
    this.saveChatPrefs();
  }

  /** Explicit workspace bound to a group chat (or a unique binding across its topic threads). */
  private boundWorkspaceForChat(chatId: string): string | undefined {
    const direct = this.chatWorkspace.get(chatId);
    if (direct) return direct;
    const prefix = `${chatId}:`;
    const scoped = [...this.chatWorkspace.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value);
    if (scoped.length && scoped.every((value) => value === scoped[0])) return scoped[0];
    return undefined;
  }

  private notifyScopeNote(chatId: string | undefined, workspacePath: string): string {
    if (!chatId) return '';
    if (!this.extraNotifyTargets.some((t) => t.receiveIdType === 'chat_id' && t.receiveId === chatId)) return '';
    const name = this.opts.getWorkspaces().find((w) => w.path === workspacePath)?.name ?? path.basename(workspacePath);
    return `\n本群已开启通知：之后只推送 **${name}** 工作区相关的消息。`;
  }

  /** Resolve a workspace name / path / file inside a workspace (e.g. CLI cwd) to a known workspace path. */
  private resolveWorkspacePath(input?: string): string | undefined {
    const raw = String(input ?? '').trim();
    if (!raw) return undefined;
    const workspaces = this.opts.getWorkspaces();
    const wantedPath = path.resolve(raw);
    const byPath = workspaces.find((w) => path.resolve(w.path) === wantedPath);
    if (byPath) return byPath.path;
    const wantedNorm = this.normalizeName(raw);
    const byName = workspaces.find(
      (w) => this.normalizeName(w.name) === wantedNorm || this.normalizeName(w.path) === wantedNorm,
    );
    if (byName) return byName.path;
    const inside = workspaces.find((w) => wantedPath.startsWith(path.resolve(w.path) + path.sep));
    return inside?.path;
  }

  private normalizeName(value: string): string {
    return value.toLowerCase().replace(/[\s_-]+/g, '');
  }

  /** Resolve `/ws` style input: index, exact name, path suffix, or a unique name/path match. */
  private findWorkspaceByInput(arg: string): WorkspaceInfo | undefined {
    const workspaces = this.opts.getWorkspaces();
    const trimmed = arg.trim();
    if (!trimmed) return undefined;
    const index = Number(trimmed);
    if (Number.isInteger(index) && index >= 1 && index <= workspaces.length) return workspaces[index - 1];
    const lower = trimmed.toLowerCase();
    const targetNorm = this.normalizeName(trimmed);
    if (!targetNorm) return undefined;
    const exact =
      workspaces.find((w) => w.name.toLowerCase() === lower) ??
      workspaces.find((w) => this.normalizeName(w.name) === targetNorm) ??
      workspaces.find((w) => w.path.toLowerCase().endsWith(lower));
    if (exact) return exact;
    const matches = workspaces.filter(
      (w) => this.normalizeName(w.name).includes(targetNorm) || this.normalizeName(w.path).includes(targetNorm),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private buildPanelCard(scope: string): object {
    const current = this.resolveChatWorkspace(scope);
    const agent = this.currentAgent(scope);
    const sessionId = current ? this.tasks.getSessionId(scope, current.path, agent) : undefined;
    return panelCard({
      workspaces: this.opts.getWorkspaces().map((w) => ({ name: w.name, path: w.path })),
      currentWorkspacePath: current?.path,
      agents: AGENT_CHOICES,
      currentAgent: agent,
      sessionId,
      scopeId: scope,
    });
  }

  /** Card listing recent local sessions for the current agent (used by /adopt and the panel). */
  private adoptListResponse(scope: string): { card?: object; toast?: { type: 'warning' | 'error'; content: string } } {
    const workspace = this.resolveChatWorkspace(scope);
    if (!workspace) return { toast: { type: 'warning', content: 'VS Code 当前没有打开任何项目文件夹' } };
    const agent = this.currentAgent(scope);
    if (agent !== 'claude' && agent !== 'codex') {
      return { toast: { type: 'warning', content: `当前 Agent 是 ${agent}；/adopt 支持 claude 和 codex 会话` } };
    }
    const current = this.tasks.getSessionId(scope, workspace.path, agent);
    const ownSessions = new Set(this.tasks.knownSessionIds());
    const exclude = [...(current ? [current] : []), ...ownSessions];
    const local =
      agent === 'codex'
        ? listCodexSessions(workspace.path, { limit: 6, exclude })
        : listClaudeSessions(workspace.path, { limit: 6, exclude });
    const cliLabel = agent === 'codex' ? 'Codex' : 'Claude';
    if (!local.length) {
      return {
        card: textCard(
          `📡 接入 ${cliLabel} 会话`,
          `工作区 **${workspace.name}** 下没有找到可接入的 ${cliLabel} 会话` +
            `${current ? `（当前已记住 \`${current.slice(0, 8)}…\`，没有其它会话）` : ''}。\n\n` +
            `在 VS Code / 终端里用 ${cliLabel} 聊过天后，会话记录会出现在这里。`,
          'grey',
        ),
      };
    }
    return {
      card: adoptCard({
        workspaceName: workspace.name,
        workspacePath: workspace.path,
        agent,
        scopeId: scope,
        sessions: local.map((s) => ({
          sessionId: s.sessionId,
          title: s.title,
          sourceLabel: sourceLabel(s.source),
          when: timeAgo(s.mtime),
        })),
      }),
    };
  }

  async handleIncomingMessage(msg: IncomingMessage): Promise<void> {
    if (this.closing) return;
    const messageId = msg.messageId || `local-${Date.now()}`;
    if (this.seen.has(messageId)) return;
    this.rememberMessage(messageId);
    const settings = this.opts.getSettings();
    const normalized: IncomingMessage = { ...msg, messageId };

    const authorized = this.allowedIds(settings).includes(normalized.senderOpenId);
    if (!authorized) {
      this.log(`拒绝未授权用户 ${normalized.senderOpenId || '(未知)'} 的消息（${normalized.chatType}）`);
      if (normalized.chatType === 'p2p' || normalized.mentionedBot) {
        await this.reply(normalized, unauthorizedCard(normalized.senderOpenId));
      }
      return;
    }
    if (normalized.chatType !== 'p2p') {
      if (!settings.allowGroupChats) return;
      if (settings.requireMentionInGroup !== false && !normalized.mentionedBot) return;
    }

    let text = String(normalized.text ?? '').trim();
    if (!text && normalized.audio?.fileKey) {
      if (this.opts.getSettings().transcribeVoice === false) {
        await this.reply(normalized, textCard('🎙️ 语音消息', '语音转写已关闭（`feishuBridge.transcribeVoice`），请发文字消息。', 'grey'));
        return;
      }
      try {
        const transport = this.transport;
        if (!transport?.downloadMessageAudio) throw new Error('当前传输不支持下载语音文件');
        const buffer = await transport.downloadMessageAudio(normalized.messageId, normalized.audio.fileKey);
        if (!buffer?.length) throw new Error('语音文件为空');
        const transcriber = this.opts.transcribeAudio ?? transcribeAudioBuffer;
        const transcript = (await transcriber(buffer)).trim();
        if (!transcript) {
          await this.reply(normalized, textCard('🎙️ 没听清', '语音转写结果为空，请再说一次或直接发文字。', 'orange'));
          return;
        }
        this.log(`语音消息转写：${truncate(transcript, 200)}`);
        text = transcript;
        const natural = normalizeVoiceCommand(text);
        const wsCmd = /^\/ws\s+(.+)$/i.exec(natural);
        const unresolvedWs = Boolean(wsCmd && !this.findWorkspaceByInput(wsCmd[1]));
        if (
          (!natural.startsWith('/') || unresolvedWs) &&
          text.length <= 28 &&
          /(切换|切到|切成|换到|换成|改用|面板|adopt|agent|工作区)/i.test(text)
        ) {
          // Likely a spoken switch command that ASR phrased differently: don't run it as a task.
          this.log(`语音指令未识别：${truncate(text, 100)}`);
          await this.reply(
            normalized,
            textCard(
              '🤔 没识别成切换指令',
              `听到的是：「${truncate(text, 120)}」\n已为你打开快捷切换面板，可直接点按钮；也可以说「切换到 codex」「接入会话」「新会话」等。`,
              'orange',
            ),
          );
          await this.reply(normalized, this.buildPanelCard(this.scopeOf(normalized)));
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`处理语音消息失败：${message}`);
        await this.reply(normalized, textCard('🎙️ 语音处理失败', truncate(message, 600), 'red'));
        return;
      }
    }
    if (!text) {
      await this.reply(normalized, textCard('🤖 Agent 飞书桥', '暂时只支持文本消息。发送 `/help` 查看用法。', 'grey'));
      return;
    }
    try {
      await this.handleText(normalized, text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`处理飞书消息出错：${message}`);
      await this.reply(normalized, textCard('❌ 处理失败', truncate(message, 1500), 'red'));
    }
  }

  private async handleText(msg: IncomingMessage, text: string): Promise<void> {
    if (text.startsWith('/')) {
      await this.handleCommand(msg, text);
      return;
    }
    const scope = this.scopeOf(msg);
    // Natural-language switches typed in chat ("切到 codex", "切换到 xxx 工作区").
    const natural = normalizeVoiceCommand(text);
    if (natural !== text && natural.startsWith('/')) {
      const wsMatch = /^\/ws\s+(.+)$/i.exec(natural);
      if (wsMatch) {
        const target = this.findWorkspaceByInput(wsMatch[1]);
        if (target) {
          this.setChatWorkspace(scope, target.path);
          await this.reply(
            msg,
            textCard(
              '✅ 已切换工作区',
              `当前会话的工作区已设为 **${target.name}**\n\`${target.path}\`${this.notifyScopeNote(msg.chatId, target.path)}\n\n发送 \`/panel\` 可打开快捷切换面板。`,
              'green',
            ),
          );
          return;
        }
        // Not an actual workspace: fall through and treat the original text as a task.
      } else {
        await this.handleCommand(msg, natural);
        return;
      }
    }
    // Bare names: send `codex` / `claude` / `custom` or a workspace name to switch.
    const lower = text.trim().toLowerCase();
    const agentAlias =
      lower === 'claude code' || lower === 'claude-code'
        ? 'claude'
        : lower === 'codex cli' || lower === 'codex-cli'
          ? 'codex'
          : lower;
    if (AGENT_CHOICES.includes(agentAlias)) {
      this.setChatAgent(scope, agentAlias);
      await this.reply(
        msg,
        textCard('✅ 已切换 Agent', `当前会话使用 \`${agentAlias}\`\n\n发送 \`/panel\` 可打开快捷切换面板。`, 'green'),
      );
      return;
    }
    if (!/\s/.test(text.trim()) && text.trim().length >= 3) {
      const wsTarget = this.findWorkspaceByInput(text.trim());
      if (wsTarget) {
        this.setChatWorkspace(scope, wsTarget.path);
        await this.reply(
          msg,
          textCard(
            '✅ 已切换工作区',
            `当前会话的工作区已设为 **${wsTarget.name}**\n\`${wsTarget.path}\`${this.notifyScopeNote(msg.chatId, wsTarget.path)}\n\n发送 \`/panel\` 可打开快捷切换面板。`,
            'green',
          ),
        );
        return;
      }
    }
    const workspace = this.resolveChatWorkspace(scope);
    if (!workspace) {
      await this.reply(
        msg,
        textCard(
          '⚠️ 没有打开的工作区',
          'VS Code 当前没有打开任何项目文件夹。请先在 VS Code 里打开一个文件夹，再发消息派发任务。',
          'orange',
        ),
      );
      return;
    }
    this.tasks.enqueue({
      prompt: text,
      workspacePath: workspace.path,
      agent: this.currentAgent(scope),
      source: 'feishu',
      chatId: msg.chatId,
      scopeId: scope,
      threadId: msg.threadId,
      sourceMessageId: msg.messageId,
      senderOpenId: msg.senderOpenId,
    });
  }

  private async handleCommand(msg: IncomingMessage, text: string): Promise<void> {
    const settings = this.opts.getSettings();
    const parts = text.split(/\s+/);
    const rawCmd = parts[0] ?? '';
    const cmd = rawCmd.toLowerCase().replace(/@.*$/, '');
    const arg = parts.slice(1).join(' ').trim();
    const scope = this.scopeOf(msg);

    const aliases: Record<string, string> = {
      '/帮助': '/help',
      '/状态': '/status',
      '/列表': '/list',
      '/日志': '/log',
      '/停止': '/stop',
      '/重试': '/retry',
      '/工作区': '/ws',
      '/代理': '/agent',
      '/新会话': '/new',
      '/重置': '/new',
      '/会话': '/session',
      '/接入': '/adopt',
      '/通知': '/notify',
      '/面板': '/panel',
      '/快捷': '/panel',
      '/切换': '/panel',
      '/menu': '/panel',
    };
    const normalizedCmd = aliases[cmd] ?? cmd;

    switch (normalizedCmd) {
      case '/help':
        await this.reply(msg, helpCard());
        return;
      case '/panel':
        await this.reply(msg, this.buildPanelCard(scope));
        return;
      case '/id':
        await this.reply(
          msg,
          textCard(
            '🪪 你的身份',
            `**open_id**：\`${msg.senderOpenId || '未知'}\`\n**chat_id**：\`${msg.chatId || '未知'}\`\n**chat_type**：${msg.chatType || '未知'}` +
              `${msg.threadId ? `\n**thread_id**：\`${msg.threadId}\`` : ''}`,
            'blue',
          ),
        );
        return;
      case '/status': {
        await this.reply(msg, statusCard(this.statusCardInfo(scope)));
        return;
      }
      case '/new': {
        const workspace = this.resolveChatWorkspace(scope);
        if (!workspace) {
          await this.reply(msg, textCard('📁 工作区', 'VS Code 当前没有打开任何项目文件夹。', 'orange'));
          return;
        }
        const removed = this.tasks.clearSessions(scope, workspace.path);
        await this.reply(
          msg,
          textCard(
            '🆕 已开启新会话',
            removed
              ? `已清除工作区 **${workspace.name}** 的会话记忆（${removed} 个 Agent），下个任务会从全新的对话开始。`
              : `工作区 **${workspace.name}** 本来就没有历史会话，下个任务会新建会话。`,
            'green',
          ),
        );
        return;
      }
      case '/session': {
        const workspace = this.resolveChatWorkspace(scope);
        if (!workspace) {
          await this.reply(msg, textCard('📁 工作区', 'VS Code 当前没有打开任何项目文件夹。', 'orange'));
          return;
        }
        const agent = this.currentAgent(scope);
        const sessionId = this.tasks.getSessionId(scope, workspace.path, agent);
        await this.reply(
          msg,
          textCard(
            '🧵 当前会话',
            `工作区：**${workspace.name}** · Agent：\`${agent}\`\n` +
              (sessionId
                ? `会话 ID：\`${sessionId}\`\n\n后续任务会继续这个会话的上下文；发送 \`/new\` 清除记忆、开启新会话。`
                : '还没有历史会话，下个任务会新建一个会话。'),
            'blue',
          ),
        );
        return;
      }
      case '/notify': {
        const sub = arg.toLowerCase();
        const target = { receiveId: msg.chatId, receiveIdType: 'chat_id' as const };
        const has = this.extraNotifyTargets.some(
          (t) => t.receiveIdType === target.receiveIdType && t.receiveId === target.receiveId,
        );
        if (!sub || sub === 'list' || sub === 'status') {
          const targets = this.notificationTargets();
          const lines = targets.length
            ? targets
                .map((t, i) => {
                  const bound = t.receiveIdType === 'chat_id' ? this.boundWorkspaceForChat(t.receiveId) : undefined;
                  const boundName = bound
                    ? (this.opts.getWorkspaces().find((w) => w.path === bound)?.name ?? path.basename(bound))
                    : '';
                  return (
                    `${i + 1}. ${targetLabel(t)}${boundName ? `（仅 ${boundName} 工作区）` : ''}` +
                    `${t.receiveIdType === 'chat_id' && t.receiveId === msg.chatId ? '（本群）' : ''}`
                  );
                })
                .join('\n')
            : '（未设置）';
          await this.reply(
            msg,
            textCard(
              '🔔 通知目标',
              `VS Code / 命令行发起的任务进度和提醒会推送到：\n${lines}\n\n本群：${has ? '已开启 ✅' : '未开启'}\n` +
                `${targets.some((t) => t.receiveIdType === 'chat_id') ? '私聊副本：已关闭（有群通知目标时不再单独私聊发你一份）' : '目前没有群目标，提醒会发到你的私聊'}\n\n` +
                '- `/notify on` 把当前群加入通知目标\n- `/notify off` 从通知目标移除当前群（所有群都移除后恢复私聊通知）',
              'blue',
            ),
          );
          return;
        }
        if (sub === 'on' || sub === 'here' || sub === 'add') {
          if (has) {
            await this.reply(msg, textCard('🔔 通知目标', '本群已经在通知目标里了。', 'grey'));
            return;
          }
          this.extraNotifyTargets.push(target);
          this.saveExtraTargets();
          await this.reply(
            msg,
            textCard(
              '✅ 已开启本群通知',
              (() => {
                const bound = this.boundWorkspaceForChat(msg.chatId);
                const boundName = bound
                  ? (this.opts.getWorkspaces().find((w) => w.path === bound)?.name ?? path.basename(bound))
                  : '';
                const scopeNote = boundName
                  ? `本群当前工作区是 **${boundName}**：只推送这个工作区的通知（\`/ws\` 切换工作区会同步改变通知范围）。`
                  : '本群还没绑定工作区：会收到所有工作区的通知；发送 \`/ws <工作区>\` 后只推送该工作区的通知。';
                return (
                  `VS Code / 命令行发起的任务进度和 \`feishu-bridge notify\` 提醒会推送到本群（\`${msg.chatId}\`），不会再单独私聊发你一份。\n\n` +
                  `${scopeNote}\n\n发送 \`/notify off\` 可关闭（所有群都关闭后恢复私聊通知）。`
                );
              })(),
              'green',
            ),
          );
          return;
        }
        if (sub === 'off' || sub === 'remove' || sub === 'stop') {
          const before = this.extraNotifyTargets.length;
          this.extraNotifyTargets = this.extraNotifyTargets.filter(
            (t) => !(t.receiveIdType === target.receiveIdType && t.receiveId === target.receiveId),
          );
          if (this.extraNotifyTargets.length !== before) this.saveExtraTargets();
          await this.reply(
            msg,
            textCard(
              '🔕 已关闭本群通知',
              before !== this.extraNotifyTargets.length
                ? `已把本群（\`${msg.chatId}\`）从通知目标移除。`
                : '本群本来就不在通知目标里。',
              'grey',
            ),
          );
          return;
        }
        await this.reply(
          msg,
          textCard('❌ 用法错误', '用法：\`/notify\` 查看，\`/notify on\` 开启本群通知，\`/notify off\` 关闭。', 'orange'),
        );
        return;
      }
      case '/adopt': {
        const workspace = this.resolveChatWorkspace(scope);
        if (!workspace) {
          await this.reply(msg, textCard('📁 工作区', 'VS Code 当前没有打开任何项目文件夹。', 'orange'));
          return;
        }
        const agent = this.currentAgent(scope);
        if (agent !== 'claude' && agent !== 'codex') {
          await this.reply(
            msg,
            textCard(
              '📡 接入会话',
              `当前 Agent 是 \`${agent}\`；\`/adopt\` 支持 \`claude\` 和 \`codex\` 会话。\n请先发送 \`/agent claude\` 或 \`/agent codex\` 再试。`,
              'orange',
            ),
          );
          return;
        }
        const cliLabel = agent === 'codex' ? 'Codex' : 'Claude';
        const current = this.tasks.getSessionId(scope, workspace.path, agent);
        const ownSessions = new Set(this.tasks.knownSessionIds());
        const exclude = [...(current ? [current] : []), ...ownSessions];
        const local =
          agent === 'codex'
            ? listCodexSessions(workspace.path, { limit: 6, exclude })
            : listClaudeSessions(workspace.path, { limit: 6, exclude });
        const adoptConfirm = (target: LocalSessionInfo): object =>
          textCard(
            `📡 已接入 ${cliLabel} 会话`,
            `已接入 **${truncate(target.title, 90)}**（${sourceLabel(target.source)} · ${timeAgo(target.mtime)}）\n\n` +
              `会话 ID：\`${target.sessionId}\`\n工作区：**${workspace.name}**\n\n` +
              '现在直接发消息就会接着这段对话；发送 `/new` 可断开并新开会话。',
            'green',
          );
        if (arg) {
          let target: LocalSessionInfo | undefined;
          const idx = Number(arg.replace(/^#/, ''));
          if (Number.isInteger(idx) && idx >= 1 && idx <= local.length) target = local[idx - 1];
          else
            target =
              agent === 'codex'
                ? findCodexSession(workspace.path, arg)
                : findClaudeSession(workspace.path, arg);
          if (!target) {
            await this.reply(
              msg,
              textCard(
                `❌ 找不到 ${cliLabel} 会话`,
                `没有匹配「${arg}」的会话。发送 \`/adopt\` 查看最近可接入的会话。`,
                'orange',
              ),
            );
            return;
          }
          this.tasks.setSessionId(scope, workspace.path, agent, target.sessionId);
          await this.reply(msg, adoptConfirm(target));
          return;
        }
        if (!local.length) {
          await this.reply(
            msg,
            textCard(
              `📡 接入 ${cliLabel} 会话`,
              `工作区 **${workspace.name}** 下没有找到可接入的 ${cliLabel} 会话` +
                `${current ? `（当前已记住 \`${current.slice(0, 8)}…\`，没有其它会话）` : ''}。\n\n` +
                `在 VS Code / 终端里用 ${cliLabel} 聊过天后，会话记录会出现在这里。`,
              'grey',
            ),
          );
          return;
        }
        await this.reply(
          msg,
          adoptCard({
            workspaceName: workspace.name,
            workspacePath: workspace.path,
            agent,
            scopeId: scope,
            sessions: local.map((s) => ({
              sessionId: s.sessionId,
              title: s.title,
              sourceLabel: sourceLabel(s.source),
              when: timeAgo(s.mtime),
            })),
          }),
        );
        return;
      }
      case '/ws': {
        const workspaces = this.opts.getWorkspaces();
        if (!workspaces.length) {
          await this.reply(msg, textCard('📁 工作区', 'VS Code 当前没有打开任何项目文件夹。', 'orange'));
          return;
        }
        if (!arg) {
          await this.reply(msg, this.buildPanelCard(scope));
          return;
        }
        const target = this.findWorkspaceByInput(arg);
        if (!target) {
          await this.reply(msg, textCard('❌ 找不到工作区', `没有匹配「${arg}」的工作区，发送 \`/ws\` 打开快捷切换面板。`, 'orange'));
          return;
        }
        this.setChatWorkspace(scope, target.path);
        await this.reply(
          msg,
          textCard(
            '✅ 已切换工作区',
            `当前会话的工作区已设为 **${target.name}**\n\`${target.path}\`${this.notifyScopeNote(msg.chatId, target.path)}`,
            'green',
          ),
        );
        return;
      }
      case '/agent': {
        if (!arg) {
          await this.reply(msg, this.buildPanelCard(scope));
          return;
        }
        const agent = arg.toLowerCase();
        if (!AGENT_CHOICES.includes(agent)) {
          await this.reply(msg, textCard('❌ 不支持的 Agent', '可选：`claude`、`codex`、`custom`', 'orange'));
          return;
        }
        this.setChatAgent(scope, agent);
        await this.reply(msg, textCard('✅ 已切换 Agent', `当前会话使用 \`${agent}\``, 'green'));
        return;
      }
      case '/list': {
        await this.reply(msg, listCard(this.tasks.listTasks(10)));
        return;
      }
      case '/log': {
        let task: Task | undefined;
        if (arg) {
          const id = Number(arg.replace(/^#/, ''));
          task = Number.isInteger(id) ? this.tasks.getTask(id) : undefined;
          if (!task) {
            await this.reply(msg, textCard('❌ 找不到任务', `没有编号为 \`${arg}\` 的任务。`, 'orange'));
            return;
          }
        } else {
          task = this.tasks.latestTask();
          if (!task) {
            await this.reply(msg, textCard('📜 任务日志', '还没有任务。', 'grey'));
            return;
          }
        }
        await this.reply(msg, logCard(task, this.tasks.getLog(task, 3500)));
        return;
      }
      case '/stop': {
        if (arg) {
          const id = Number(arg.replace(/^#/, ''));
          if (!Number.isInteger(id)) {
            await this.reply(msg, textCard('❌ 用法错误', '用法：`/stop 任务号`', 'orange'));
            return;
          }
          const r = this.stopTask(id);
          if (!r.ok) {
            await this.reply(msg, textCard('⚠️ 无法停止', r.message, 'orange'));
          } else {
            await this.reply(msg, textCard('⏹ 停止任务', r.message, 'grey'));
          }
        } else {
          const summary = this.tasks.stopAll();
          await this.reply(msg, textCard('⏹ 停止全部任务', summary, 'grey'));
        }
        return;
      }
      case '/retry': {
        if (!arg) {
          await this.reply(msg, textCard('❌ 用法错误', '用法：`/retry 任务号`', 'orange'));
          return;
        }
        const id = Number(arg.replace(/^#/, ''));
        const old = Number.isInteger(id) ? this.tasks.getTask(id) : undefined;
        if (!old) {
          await this.reply(msg, textCard('❌ 找不到任务', `没有编号为 \`${arg}\` 的任务。`, 'orange'));
          return;
        }
        this.tasks.enqueue({
          prompt: old.prompt,
          workspacePath: old.workspace,
          agent: old.agent,
          source: 'feishu',
          chatId: msg.chatId,
          scopeId: scope,
          threadId: msg.threadId,
          sourceMessageId: msg.messageId,
          senderOpenId: msg.senderOpenId,
        });
        return;
      }
      default:
        await this.reply(
          msg,
          textCard('❓ 未知命令', `没有命令 \`${rawCmd}\`。\n发送 \`/help\` 查看可用命令。`, 'grey'),
        );
    }
  }

  async handleCardAction(action: CardAction): Promise<CardActionResponse> {
    const settings = this.opts.getSettings();
    if (!this.allowedIds(settings).includes(action.operatorOpenId)) {
      this.log(`拒绝未授权用户的卡片操作：${action.operatorOpenId}`);
      return { toast: { type: 'error', content: '未授权：你的 open_id 不在 allowedOpenIds 中' } };
    }
    const value = (action.value ?? {}) as Record<string, unknown>;
    const act = String(value.act ?? '');
    if (act === 'panel') {
      const kind = String(value.kind ?? '');
      const scope = String(value.scopeId ?? action.chatId ?? '').trim();
      if (!scope) return { toast: { type: 'error', content: '缺少会话上下文，请重新发送 /panel' } };
      if (kind === 'agent') {
        const agent = String(value.value ?? '').toLowerCase();
        if (!AGENT_CHOICES.includes(agent)) {
          return { toast: { type: 'error', content: '不支持的 Agent' } };
        }
        this.setChatAgent(scope, agent);
        return {
          toast: { type: 'success', content: `已切换 Agent：${agent}` },
          card: { type: 'raw', data: this.buildPanelCard(scope) },
        };
      }
      if (kind === 'workspace') {
        const targetPath = String(value.value ?? '');
        const target = this.opts.getWorkspaces().find((w) => w.path === targetPath);
        if (!target) return { toast: { type: 'error', content: '该工作区当前没有在 VS Code 中打开' } };
        this.setChatWorkspace(scope, target.path);
        return {
          toast: {
            type: 'success',
            content: `已切换工作区：${target.name}${
              this.extraNotifyTargets.some((t) => t.receiveIdType === 'chat_id' && t.receiveId === action.chatId)
                ? '（本群通知同步只收该工作区）'
                : ''
            }`,
          },
          card: { type: 'raw', data: this.buildPanelCard(scope) },
        };
      }
      if (kind === 'newSession') {
        const workspace = this.resolveChatWorkspace(scope);
        if (!workspace) return { toast: { type: 'warning', content: 'VS Code 当前没有打开任何项目文件夹' } };
        const removed = this.tasks.clearSessions(scope, workspace.path);
        return {
          toast: {
            type: 'success',
            content: removed ? `已清除 ${workspace.name} 的会话记忆` : `${workspace.name} 没有历史会话`,
          },
          card: { type: 'raw', data: this.buildPanelCard(scope) },
        };
      }
      if (kind === 'adoptList') {
        const result = this.adoptListResponse(scope);
        if (result.toast) return { toast: { type: 'warning', content: result.toast.content } };
        return {
          toast: { type: 'info', content: '选择要接入的会话' },
          card: { type: 'raw', data: result.card ?? textCard('📡 接入会话', '没有可接入的会话', 'grey') },
        };
      }
      return { toast: { type: 'error', content: '未知的面板操作' } };
    }
    if (act === 'adopt') {
      const sessionId = String(value.sessionId ?? '').trim();
      const workspace = String(value.workspace ?? '').trim();
      const agent = String(value.agent ?? 'claude').trim() || 'claude';
      const scopeId = String(value.scopeId ?? action.chatId ?? '').trim();
      if (!sessionId || !workspace) {
        return { toast: { type: 'error', content: '无效的会话信息' } };
      }
      if (!scopeId) {
        return { toast: { type: 'error', content: '缺少会话上下文，请直接在聊天里发 /adopt <序号>' } };
      }
      if (!this.opts.getWorkspaces().some((w) => w.path === workspace)) {
        return { toast: { type: 'error', content: '该工作区当前没有在 VS Code 中打开' } };
      }
      const found =
        agent === 'codex' ? findCodexSession(workspace, sessionId) : findClaudeSession(workspace, sessionId);
      if (!found) {
        return { toast: { type: 'error', content: `找不到这个 ${agent === 'codex' ? 'Codex' : 'Claude'} 会话` } };
      }
      this.tasks.setSessionId(scopeId, workspace, agent, found.sessionId);
      const cliLabel = agent === 'codex' ? 'Codex' : 'Claude';
      return {
        toast: { type: 'success', content: `已接入会话：${truncate(found.title, 30)}` },
        card: {
          type: 'raw',
          data: textCard(
            `📡 已接入 ${cliLabel} 会话`,
            `已接入 **${truncate(found.title, 90)}**（${sourceLabel(found.source)} · ${timeAgo(found.mtime)}）\n\n` +
              `会话 ID：\`${found.sessionId}\`\n工作区：**${workspace}**\n\n现在直接发消息就会接着这段对话；发送 \`/new\` 可断开并新开会话。`,
            'green',
          ),
        },
      };
    }
    const taskId = Number(value.taskId);
    if (!Number.isInteger(taskId)) {
      return { toast: { type: 'error', content: '无效的任务编号' } };
    }
    const task = this.tasks.getTask(taskId);
    if (!task) {
      return { toast: { type: 'error', content: `找不到任务 #${taskId}` } };
    }
    const maxResultChars = settings.maxResultChars;
    switch (act) {
      case 'stop': {
        const r = this.stopTask(taskId);
        const fresh = this.tasks.getTask(taskId) ?? task;
        return {
          toast: { type: r.ok ? 'success' : 'warning', content: r.message },
          card: { type: 'raw', data: taskCard(fresh, { maxResultChars }) },
        };
      }
      case 'retry': {
        try {
          const newTask = this.retryTask(task, action.operatorOpenId, action.messageId);
          return { toast: { type: 'success', content: `已重新提交为任务 #${newTask.id}` } };
        } catch (error) {
          return { toast: { type: 'error', content: `重试失败：${error instanceof Error ? error.message : String(error)}` } };
        }
      }
      case 'log': {
        const fresh = this.tasks.getTask(taskId) ?? task;
        return { card: { type: 'raw', data: logCard(fresh, this.tasks.getLog(fresh, 3500)) } };
      }
      case 'status': {
        const fresh = this.tasks.getTask(taskId) ?? task;
        return { card: { type: 'raw', data: taskCard(fresh, { maxResultChars }) } };
      }
      default:
        return { toast: { type: 'warning', content: `未知操作：${act || '(空)'}` } };
    }
  }

  retryTask(old: Task, operatorOpenId?: string, sourceMessageId?: string): Task {
    if (!old.workspace) throw new Error('原任务没有工作区信息');
    return this.tasks.enqueue({
      prompt: old.prompt,
      workspacePath: old.workspace,
      agent: old.agent,
      source: old.source,
      chatId: old.chatId,
      scopeId: old.scopeId,
      threadId: old.threadId,
      sourceMessageId,
      senderOpenId: operatorOpenId ?? old.senderOpenId,
    });
  }

  // ---------------------------------------------------------------------------
  // Local API / CLI

  dispatchLocalTask(prompt: string, opts: { workspace?: string; agent?: string; source?: 'vscode' | 'cli' } = {}): Task {
    return this.tasks.enqueue({
      prompt,
      workspacePath: opts.workspace,
      agent: opts.agent,
      source: opts.source ?? 'vscode',
    });
  }

  summarizeTask(task: Task): Record<string, unknown> {
    return {
      id: task.id,
      status: task.status,
      prompt: truncate(task.prompt, 500),
      workspace: task.workspace,
      workspaceName: task.workspaceName,
      agent: task.agent,
      source: task.source,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      durationMs: task.startedAt ? (task.endedAt ?? Date.now()) - task.startedAt : undefined,
      exitCode: task.exitCode,
      progress: task.progress,
      result: task.result !== undefined ? truncate(task.result, 4000) : undefined,
      error: task.error,
      chatId: task.chatId,
    };
  }

  statusCardInfo(scopeKey?: string): Parameters<typeof statusCard>[0] {
    const settings = this.opts.getSettings();
    const counts = this.tasks.counts();
    const workspace = scopeKey ? this.resolveChatWorkspace(scopeKey) : this.opts.getWorkspaces()[0];
    return {
      transportKind: this.transport?.kind ?? 'none',
      state: this.connState,
      stateDetail: this.connError || this.connDetail,
      workspaces: this.opts.getWorkspaces(),
      currentWorkspace: workspace?.path,
      agent: scopeKey ? this.currentAgent(scopeKey) : settings.agent,
      running: counts.running,
      queued: counts.queued,
      recentTasks: this.tasks.listTasks(5),
      apiPort: this.apiServer?.port,
    };
  }

  getStatus(): Record<string, unknown> {
    const settings = this.opts.getSettings();
    const counts = this.tasks.counts();
    const workspaces = this.opts.getWorkspaces();
    return {
      ok: true,
      version: BRIDGE_VERSION,
      pid: process.pid,
      home: this.homeDir,
      connection: {
        transport: this.transport?.kind ?? 'none',
        state: this.connState,
        detail: this.connDetail || undefined,
        error: this.connError || undefined,
      },
      agent: settings.agent,
      allowedOpenIds: this.allowedIds(settings),
      workspaces,
      defaultWorkspace: workspaces[0]?.path ?? null,
      counts,
      apiPort: this.apiServer?.port ?? null,
      tasks: this.tasks.listTasks(10).map((t) => this.summarizeTask(t)),
    };
  }

  async handleApiRequest(method: string, pathname: string, body: any): Promise<{ status?: number; body?: unknown; contentType?: string }> {
    const settings = this.opts.getSettings();
    if (method === 'GET' && pathname === '/status') {
      return { body: this.getStatus() };
    }
    if (method === 'POST' && pathname === '/notify') {
      const title = String(body?.title ?? '').trim();
      const text = typeof body?.body === 'string' ? body.body : '';
      if (!title && !text) throw new ApiError(400, '需要 title 或 body');
      const level = ['info', 'success', 'error', 'warning'].includes(body?.level) ? body.level : 'info';
      const workspace = typeof body?.workspace === 'string' ? body.workspace : undefined;
      const result = await this.notify({ title: title || '来自 VS Code 的通知', body: text, level, workspace });
      return { body: result };
    }
    if (pathname === '/tasks') {
      if (method === 'GET') {
        return { body: { ok: true, tasks: this.tasks.listTasks(50).map((t) => this.summarizeTask(t)) } };
      }
      if (method === 'POST') {
        const prompt = String(body?.prompt ?? '').trim();
        if (!prompt) throw new ApiError(400, 'prompt 不能为空');
        const workspace = typeof body?.workspace === 'string' && body.workspace ? body.workspace : undefined;
        const agent = typeof body?.agent === 'string' && body.agent ? body.agent : undefined;
        const source = body?.source === 'cli' ? 'cli' : 'vscode';
        const task = this.dispatchLocalTask(prompt, { workspace, agent, source });
        return { body: { ok: true, task: this.summarizeTask(task) } };
      }
    }
    const taskMatch = /^\/tasks\/(\d+)(?:\/(log|stop|retry))?$/.exec(pathname);
    if (taskMatch) {
      const id = Number(taskMatch[1]);
      const sub = taskMatch[2] ?? '';
      const task = this.tasks.getTask(id);
      if (!task) throw new ApiError(404, `找不到任务 #${id}`);
      if (!sub && method === 'GET') {
        return { body: { ok: true, task: { ...this.summarizeTask(task), logFile: task.logFile, result: task.result, prompt: task.prompt } } };
      }
      if (sub === 'log' && method === 'GET') {
        return { body: this.tasks.getLog(task, 20000), contentType: 'text/plain; charset=utf-8' };
      }
      if (sub === 'stop' && method === 'POST') {
        const r = this.stopTask(id);
        return { body: { ok: r.ok, message: r.message, task: this.summarizeTask(this.tasks.getTask(id) ?? task) } };
      }
      if (sub === 'retry' && method === 'POST') {
        const newTask = this.retryTask(task);
        return { body: { ok: true, task: this.summarizeTask(newTask) } };
      }
    }
    if (method === 'POST' && pathname === '/mock/incoming') {
      if (this.transport?.kind !== 'mock') throw new ApiError(400, '仅 mock 模式支持该接口');
      const text = String(body?.text ?? '').trim();
      if (!text) throw new ApiError(400, 'text 不能为空');
      const senderOpenId = String(body?.senderOpenId ?? body?.openId ?? this.allowedIds(settings)[0] ?? 'ou_mock_user');
      const chatId = String(body?.chatId ?? 'mock-chat');
      await this.handleIncomingMessage({
        messageId: `mock-in-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        chatId,
        chatType: String(body?.chatType ?? 'p2p'),
        senderOpenId,
        text,
        mentionedBot: body?.mentionedBot !== false,
      });
      return { body: { ok: true } };
    }
    if (method === 'POST' && pathname === '/mock/action') {
      if (this.transport?.kind !== 'mock') throw new ApiError(400, '仅 mock 模式支持该接口');
      const operatorOpenId = String(body?.operatorOpenId ?? this.allowedIds(settings)[0] ?? 'ou_mock_user');
      const value = body?.value && typeof body.value === 'object' ? body.value : { act: body?.act, taskId: body?.taskId };
      const response = await this.handleCardAction({ operatorOpenId, value });
      return { body: { ok: true, response } };
    }
    if (method === 'GET' && pathname === '/mock/outbox') {
      if (this.transport?.kind !== 'mock') throw new ApiError(400, '仅 mock 模式支持该接口');
      const mock = this.transport as MockTransport;
      return { body: { ok: true, records: mock.records.slice(-50) } };
    }
    throw new ApiError(404, `未知接口：${method} ${pathname}`);
  }
}

export { firstLine, formatClock, formatDuration, tail };
