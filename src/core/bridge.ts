import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isCommitConfirmationAsk } from './askPolicy.ts';
import {
  adoptCard,
  askCard,
  helpCard,
  listCard,
  logCard,
  notifyCard,
  panelCard,
  sessionModeLabel,
  statusCard,
  statusMeta,
  targetLabel,
  taskCard,
  textCard,
  unauthorizedCard,
} from './cards.ts';
import { OpenApiTransport } from './feishuTransport.ts';
import { startApiServer, type ApiServer } from './httpApi.ts';
import {
  codexSessionOrigin,
  findClaudeSession,
  findCodexSession,
  listClaudeSessions,
  listCodexSessions,
  resolveSessionTitle,
  sourceLabel,
  type LocalSessionInfo,
  type SessionTitleOptions,
} from './localSessions.ts';
import { MockTransport } from './mockTransport.ts';
import { buildQuotaReport, fetchCapacity, type CapacityResult } from './quota.ts';
import { resolveSessionAlias, type SessionAlias } from './sessionAliases.ts';
import { TaskManager } from './taskManager.ts';
import { rewriteLoopbackUrls, type MobileLanConfig } from './mobileLinks.ts';
import { extractAssistantTexts, findReplyTranscriptPath, readNewTranscriptItems } from './replyWatcher.ts';
import { TERMINAL_WORKSPACE_KEY, TERMINAL_WORKSPACE_NAME } from './types.ts';
import type {
  AskInput,
  AskOption,
  AskRecord,
  AskSummary,
  AskUrgentKind,
  AskUrgentMode,
  BridgeSettings,
  ConnectionState,
  IncomingMessage,
  NotifyInput,
  SendTarget,
  Task,
  Transport,
  WorkspaceInfo,
  CardAction,
  CardActionResponse,
} from './types.ts';
import { byteLength, chunkText, ensureDirSync, firstLine, formatClock, formatDuration, redactSecrets, tail, taskOverview, timeAgo, truncate, writeFileAtomicSync } from './util.ts';
import { normalizeVoiceCommand, transcribeAudioBuffer } from './voice.ts';
import type { QuotedDeliveryRequest, QuotedDeliveryResult } from './types.ts';

export const BRIDGE_VERSION = '0.26.25';

const AGENT_CHOICES = ['claude', 'codex', 'antigravity', 'custom'];

/** 0 = never expire; otherwise 1..1800 seconds (falls back to `fallback` when unset/invalid). */
function normalizeAskTimeout(value: unknown, fallback = 540): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.min(1800, Math.max(1, Math.round(n)));
}

function askExpiryLabel(expiresAt: number): string {
  return expiresAt > 0 ? `截止 ${formatClock(expiresAt)}` : '不过期';
}

export interface BridgeOptions {
  homeDir: string;
  /** Real OS user home (~/.claude, ~/.codex, ~/.local/state/agent-brain); defaults to os.homedir(). */
  userHomeDir?: string;
  getSettings: () => BridgeSettings;
  getWorkspaces: () => WorkspaceInfo[];
  log: (line: string) => void;
  extraEnv?: () => Record<string, string>;
  onUpdate?: () => void;
  /** This window's id in the shared window registry (multi-window routing). */
  localWindowId?: string;
  /** Execute an agent in another VS Code window that owns the workspace. */
  execRemote?: (windowId: string, request: import('./remoteExec.ts').RemoteExecRequest) => import('./remoteExec.ts').RemoteExecHandle;
  /** Deliver a quoted follow-up into a VS Code chat / terminal session. */
  deliverClaudeChat?: (request: QuotedDeliveryRequest) => Promise<QuotedDeliveryResult>;
  /** Override local voice transcription (tests). */
  transcribeAudio?: (audio: Buffer) => Promise<string>;
  /** Override quota/capacity data source (tests). */
  quotaProvider?: () => Promise<CapacityResult>;
  /** Override session main-title lookup (tests). */
  sessionTitleProvider?: (input: SessionTitleOptions) => string | undefined;
  /** True when hosted by the standalone daemon/sidecar process. */
  daemon?: boolean;
  /** Daemon mode: update the host's settings (POST /admin/settings). */
  onSettingsUpdate?: (settings: unknown) => Promise<void> | void;
  /** Poll interval for VS Code chat intermediate-reply transcript watching (tests). */
  replyWatchPollMs?: number;
}

interface QuotedContext {
  workspace: string;
  agent: string;
  sessionId?: string;
  /** Original session id when this card was redirected after a context switch. */
  redirectedFrom?: string;
  source?: string;
  title?: string;
  /** Task overview extracted by the notifier (user request of the quoted turn). */
  taskSummary?: string;
  createdAt: number;
}

interface ReplyWatchTarget {
  chatId: string;
  messageId?: string;
  threadId?: string;
}

interface ReplyWatchMessage {
  receiveId: string;
  receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
  messageId: string;
}

interface ReplyWatchPushed {
  text: string;
  normalized: string;
  at: number;
  messages: ReplyWatchMessage[];
}

interface ReplyWatch {
  key: string;
  workspace: string;
  agent: string;
  sessionId: string;
  source: string;
  transcriptPath?: string;
  /** Byte offset already consumed; undefined until the transcript file first appears. */
  offset?: number;
  target: ReplyWatchTarget;
  taskSummary: string;
  prompt: string;
  sessionTitle?: string;
  startedAt: number;
  lastActivityAt: number;
  seenKeys: Set<string>;
  pending: Array<{ key: string; text: string }>;
  pushed: ReplyWatchPushed[];
}

const REPLY_WATCH_IDLE_MS = 2 * 3600 * 1000;

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Bridge {
  homeDir: string;
  userHomeDir: string;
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
  private cardFlushing = new Set<number>();
  private cardDirty = new Set<number>();
  private cardFlushRuns = new Map<number, Promise<void>>();
  private cardInitRuns = new Map<number, Promise<void>>();
  private transportSignature = '';
  private apiPortRunning = 0;
  private apiPortRequested = 0;
  private runtimeFile: string;
  private notifyTargetsFile: string;
  private chatPrefsFile: string;
  private notifyDisabledFile: string;
  private notifyDisabled = new Set<string>();
  private quotedContextsFile: string;
  private terminalWorkspaceFile: string;
  private quotedContexts = new Map<string, QuotedContext>();
  private extraNotifyTargets: Array<{ receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }> = [];
  private notifyTurnsFile: string;
  private notifyTurns = new Map<
    string,
    {
      updatedAt: number;
      messages: Array<{ receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email'; messageId: string }>;
    }
  >();
  private completionAlertSent = new Set<number>();
  private asksFile: string;
  private asks = new Map<string, AskRecord>();
  private askWaiters = new Map<string, (status: 'answered' | 'timeout' | 'cancelled') => void>();
  private askTimers = new Map<string, NodeJS.Timeout>();
  /** Revived sent-deferred asks whose Feishu cards need a refresh (e.g. drop legacy deadline text). */
  private pendingAskCardRefresh = new Set<string>();
  private sessionTitleCache = new Map<string, { value?: string; at: number }>();
  private replyWatches = new Map<string, ReplyWatch>();
  private replyWatchTimer: NodeJS.Timeout | undefined;
  private replyWatchPolling = false;
  /** In-flight task-event deliveries (card patch/result/alert/deferred ask); hot restart must wait for these. */
  private pendingDeliveries = 0;

  constructor(opts: BridgeOptions) {
    this.opts = opts;
    this.homeDir = opts.homeDir;
    this.userHomeDir = opts.userHomeDir || os.homedir();
    this.dataDir = path.join(opts.homeDir, 'data');
    this.runtimeFile = path.join(opts.homeDir, 'runtime.json');
    this.notifyTargetsFile = path.join(this.dataDir, 'notify-targets.json');
    this.chatPrefsFile = path.join(this.dataDir, 'chat-prefs.json');
    this.notifyDisabledFile = path.join(this.dataDir, 'notify-disabled.json');
    this.quotedContextsFile = path.join(this.dataDir, 'quoted-contexts.json');
    this.terminalWorkspaceFile = path.join(this.dataDir, 'terminal-workspace.json');
    this.notifyTurnsFile = path.join(this.dataDir, 'notify-turns.json');
    this.asksFile = path.join(this.dataDir, 'asks.json');
    ensureDirSync(this.dataDir);
    ensureDirSync(path.join(this.dataDir, 'logs'));
    this.loadExtraTargets();
    this.loadNotifyDisabled();
    this.loadChatPrefs();
    this.loadQuotedContexts();
    this.loadNotifyTurns();
    this.loadAsks();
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

  /** LAN URL rewriting config produced after exposing local ports for mobile access. */
  private mobileLanConfig(): MobileLanConfig | null {
    try {
      const file = path.join(this.dataDir, 'mobile-lan.json');
      if (!fs.existsSync(file)) return null;
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as MobileLanConfig;
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  private rewriteMobile(text: string): string {
    if (!text) return text;
    return rewriteLoopbackUrls(text, this.mobileLanConfig());
  }

  private taskForCard(task: Task): Task {
    if (!this.mobileLanConfig()) return task;
    return {
      ...task,
      result: task.result !== undefined ? this.rewriteMobile(task.result) : undefined,
      error: task.error !== undefined ? this.rewriteMobile(task.error) : undefined,
      progress: task.progress !== undefined ? this.rewriteMobile(task.progress) : undefined,
      steps: task.steps ? task.steps.map((step) => this.rewriteMobile(step)) : undefined,
    };
  }

  /** Resolve (and briefly cache) the agent's own recognisable session title for card headers. */
  private sessionTitleFor(sessionId?: string, workspace?: string, agent?: string): string | undefined {
    const id = String(sessionId ?? '').trim();
    if (!id) return undefined;
    const key = `${agent ?? ''}|${workspace ?? ''}|${id}`;
    const now = Date.now();
    const cached = this.sessionTitleCache.get(key);
    if (cached && now - cached.at < 5000) return cached.value;
    let value: string | undefined;
    try {
      const input: SessionTitleOptions = { sessionId: id, workspace, agent, homeDir: this.userHomeDir };
      value = this.opts.sessionTitleProvider
        ? this.opts.sessionTitleProvider(input)
        : resolveSessionTitle(input);
    } catch {
      value = undefined;
    }
    const cleaned = value ? String(value).replace(/\s+/g, ' ').trim() || undefined : undefined;
    this.sessionTitleCache.set(key, { value: cleaned, at: now });
    if (this.sessionTitleCache.size > 300) {
      const oldest = [...this.sessionTitleCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.sessionTitleCache.delete(oldest[0]);
    }
    return cleaned;
  }

  private sessionTitleForTask(task: Task): string | undefined {
    const id = task.sessionId || task.resumeSessionId || task.resumedSessionId;
    return this.sessionTitleFor(id, task.workspace, task.agent);
  }

  private renderTaskCard(task: Task, opts?: Parameters<typeof taskCard>[1]): object {
    const sessionTitle = opts?.sessionTitle ?? this.sessionTitleForTask(task);
    return taskCard(this.taskForCard(task), { ...opts, sessionTitle });
  }

  private renderAskCard(record: AskRecord): object {
    return askCard({
      ...record,
      sessionTitle: this.sessionTitleFor(record.sessionId, record.workspace, record.agent),
    });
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
    if (state === 'connected' || state === 'mock') this.flushPendingAskCardRefresh();
  }

  private flushPendingAskCardRefresh(): void {
    if (!this.transport || !this.isOnline() || !this.pendingAskCardRefresh.size) return;
    for (const id of [...this.pendingAskCardRefresh]) {
      const ask = this.asks.get(id);
      if (!ask || ask.status !== 'pending' || !ask.messages.length) {
        this.pendingAskCardRefresh.delete(id);
        continue;
      }
      this.patchAskMirrors(ask);
      this.pendingAskCardRefresh.delete(id);
    }
  }

  async start(): Promise<void> {
    ensureDirSync(this.homeDir);
    await this.startApi();
    await this.startTransport();
    this.tasks.resume();
    this.touch();
    this.flushPendingAskCardRefresh();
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
        ...(this.opts.daemon ? { daemon: true } : {}),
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
      catchUpFile: path.join(this.dataDir, 'last-seen.json'),
      getCatchUpChatIds: () => this.knownChatIds(),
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

  /** Chat ids known locally (groups + p2p), used to catch up messages missed while offline. */
  private knownChatIds(): string[] {
    const ids = new Set<string>();
    const add = (raw: string | undefined) => {
      const value = String(raw ?? '').trim();
      if (!value) return;
      const chatId = value.includes(':') ? value.split(':')[0] : value;
      if (chatId) ids.add(chatId);
    };
    for (const target of this.notificationTargets()) {
      if (target.receiveIdType === 'chat_id') add(target.receiveId);
    }
    for (const target of this.extraNotifyTargets) {
      if (target.receiveIdType === 'chat_id') add(target.receiveId);
    }
    for (const key of this.chatWorkspace.keys()) add(key);
    for (const key of this.chatAgent.keys()) add(key);
    for (const task of this.tasks.tasks) {
      add(task.chatId);
      add(task.replyChatId);
    }
    return [...ids];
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
    this.cardFlushing.clear();
    this.cardDirty.clear();
    for (const timer of this.askTimers.values()) clearTimeout(timer);
    this.askTimers.clear();
    if (this.replyWatchTimer) {
      clearInterval(this.replyWatchTimer);
      this.replyWatchTimer = undefined;
    }
    this.replyWatches.clear();
    for (const [id, waiter] of [...this.askWaiters.entries()]) {
      this.askWaiters.delete(id);
      try {
        waiter('cancelled');
      } catch {
        /* ignore */
      }
    }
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

  private loadNotifyDisabled(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.notifyDisabledFile, 'utf8')) as unknown;
      if (Array.isArray(data)) {
        this.notifyDisabled = new Set(data.map((x) => String(x).trim()).filter(Boolean));
      }
    } catch {
      this.notifyDisabled = new Set();
    }
  }

  private saveNotifyDisabled(): void {
    try {
      writeFileAtomicSync(this.notifyDisabledFile, JSON.stringify([...this.notifyDisabled], null, 2));
    } catch (error) {
      this.log(`保存通知关闭列表失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Recipients for task progress cards and proactive notifications.
   * Once any group target is configured, the owner's private chat no longer gets
   * a duplicate copy. A group target only receives tasks / notifications from
   * the workspace it currently selected via /ws (all agents within that workspace).
   */
  private notificationTargets(workspacePath?: string, source?: string, workspaceKey?: string): Array<{
    receiveId: string;
    receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
  }> {
    const settings = this.opts.getSettings();
    const list: Array<{ receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }> = [];
    const seen = new Set<string>();
    const filterKey = String(workspaceKey ?? '').trim() || (workspacePath ? this.workspaceKeyForInput(workspacePath) : undefined);
    const filterPath = workspacePath ? path.resolve(workspacePath) : undefined;
    const add = (target: { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' } | null) => {
      if (!target || !target.receiveId) return;
      const key = `${target.receiveIdType}:${target.receiveId}`;
      if (seen.has(key)) return;
      seen.add(key);
      list.push(target);
    };
    const addGroup = (target: { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }) => {
      if (target.receiveIdType !== 'chat_id' || (!filterKey && !filterPath)) {
        add(target);
        return;
      }
      const boundKey = this.workspaceKeyForChatBinding(target.receiveId);
      if (filterKey) {
        if (boundKey === TERMINAL_WORKSPACE_KEY) {
          // terminal-cli group follows the latest terminal cwd. It receives:
          //  - tasks/notifications whose workspace key is exactly @terminal-cli
          //  - terminal-sourced notifications for the workspace matching its current cwd
          if (filterKey === TERMINAL_WORKSPACE_KEY) {
            add(target);
            return;
          }
          if (source === 'terminal') {
            const terminal = this.opts.getWorkspaces().find((w) => this.isTerminalWorkspace(w));
            if (terminal && filterPath && path.resolve(terminal.path) === filterPath) add(target);
          }
          return;
        }
        // A workspace bound to a real/fixed workspace key never receives terminal-cli tasks
        // and only receives events whose stable workspace key matches exactly.
        if (boundKey === filterKey) add(target);
        return;
      }
      // Legacy fallback when no workspace key can be resolved: compare resolved paths,
      // still preventing non-terminal events from leaking into a terminal-cli-bound group.
      if (!boundKey || boundKey === TERMINAL_WORKSPACE_KEY) {
        if (source && source !== 'terminal') return;
        const boundPath = this.workspacePathForChatBinding(target.receiveId);
        if (!boundPath || !filterPath || path.resolve(boundPath) !== filterPath) return;
      } else {
        const boundPath = this.workspacePathForChatBinding(target.receiveId);
        if (!boundPath || !filterPath || path.resolve(boundPath) !== filterPath) return;
      }
      add(target);
    };
    const defaultT = this.defaultTarget();
    let hasConfiguredTarget = false;
    // An explicitly configured chat as default follows its workspace binding like any group.
    if (defaultT && defaultT.receiveIdType !== 'open_id') {
      hasConfiguredTarget = true;
      addGroup(defaultT);
    }
    for (const raw of settings.notifyChatIds ?? []) {
      const id = String(raw).trim();
      if (!id) continue;
      hasConfiguredTarget = true;
      if (this.notifyDisabled.has(id)) continue;
      const target = { receiveId: id, receiveIdType: id.startsWith('ou_') ? ('open_id' as const) : ('chat_id' as const) };
      if (target.receiveIdType === 'open_id') add(target);
      else addGroup(target);
    }
    for (const t of this.extraNotifyTargets) {
      hasConfiguredTarget = true;
      if (t.receiveIdType === 'chat_id' && this.notifyDisabled.has(t.receiveId)) continue;
      if (t.receiveIdType === 'open_id') add(t);
      else addGroup(t);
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

  private loadNotifyTurns(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.notifyTurnsFile, 'utf8')) as Record<string, any>;
      if (!raw || typeof raw !== 'object') return;
      for (const [key, value] of Object.entries(raw)) {
        if (!key || !value || typeof value !== 'object' || !Array.isArray(value.messages)) continue;
        const messages = value.messages
          .filter(
            (m: any) =>
              m &&
              typeof m.messageId === 'string' &&
              m.messageId &&
              typeof m.receiveId === 'string' &&
              m.receiveId &&
              ['open_id', 'chat_id', 'user_id', 'email'].includes(String(m.receiveIdType)),
          )
          .map((m: any) => ({
            receiveId: String(m.receiveId),
            receiveIdType: m.receiveIdType as 'open_id' | 'chat_id' | 'user_id' | 'email',
            messageId: String(m.messageId),
          }));
        if (messages.length) {
          this.notifyTurns.set(key, { updatedAt: Number(value.updatedAt) || 0, messages });
        }
      }
    } catch {
      /* no saved turn state yet */
    }
  }

  private saveNotifyTurns(): void {
    try {
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const [key, value] of [...this.notifyTurns]) {
        if (value.updatedAt < cutoff) this.notifyTurns.delete(key);
      }
      const entries = [...this.notifyTurns.entries()]
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, 500);
      this.notifyTurns = new Map(entries);
      writeFileAtomicSync(this.notifyTurnsFile, JSON.stringify(Object.fromEntries(entries), null, 2));
    } catch (error) {
      this.log(`保存通知轮次状态失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Keep the tail of text within a UTF-8 byte budget. */
  private tailByBytes(text: string, maxBytes: number): string {
    const str = String(text ?? '');
    if (byteLength(str) <= maxBytes) return str;
    let lo = 1;
    let hi = str.length;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (byteLength(str.slice(str.length - mid)) <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const start = str.length - best;
    if (start > 0 && /[\uDC00-\uDFFF]/.test(str[start])) return str.slice(start + 1);
    return str.slice(start);
  }

  /** Cut text on a UTF-8 byte budget without splitting a surrogate pair. */
  private cutByBytes(text: string, maxBytes: number): string {
    const str = String(text ?? '');
    if (byteLength(str) <= maxBytes) return str;
    let lo = 1;
    let hi = str.length;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (byteLength(str.slice(0, mid)) <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best > 1 && /[\uD800-\uDBFF]/.test(str[best - 1])) best -= 1;
    return str.slice(0, best);
  }

  /**
   * Turn a notification into card(s). Normal content is split across a few cards so
   * nothing is truncated; very long content (multi-megabyte logs) is sent as a file
   * attachment plus a preview card (Feishu caps a card message at ~30 KB).
   */
  private buildNotifyPayload(
    input: {
      title?: string;
      body?: string;
      level?: 'info' | 'success' | 'error' | 'warning';
      taskSummary?: string;
      sessionId?: string;
      sessionTitle?: string;
    },
    fileBaseName = 'notify',
  ): { cards: object[]; file?: { fileName: string; text: string } } {
    const title = input.title || '来自 VS Code 的通知';
    const level = input.level ?? 'info';
    const rawBody = input.body ? redactSecrets(input.body).trim() : '';
    const summary = input.taskSummary ? redactSecrets(input.taskSummary).trim() : undefined;
    const sessionId = input.sessionId ? redactSecrets(input.sessionId).trim() : undefined;
    const sessionTitle = input.sessionTitle ? redactSecrets(input.sessionTitle).trim() : undefined;
    if (!rawBody) return { cards: [notifyCard({ title, body: rawBody, level, taskSummary: summary, sessionId, sessionTitle })] };
    const MAX_CHUNK_BYTES = 9000;
    const MAX_PARTS = 4;
    if (byteLength(rawBody) > MAX_CHUNK_BYTES * MAX_PARTS) {
      const fileName = `feishu-${fileBaseName}-${Date.now()}.md`;
      const preview = this.cutByBytes(rawBody, 3200);
      const note = `\n\n> 内容较长（${byteLength(rawBody)} 字节 / ${rawBody.length} 字符），完整内容见下方文件 \`${fileName}\`。`;
      return {
        cards: [notifyCard({ title, body: `${preview}${note}`, level, taskSummary: summary, sessionId, sessionTitle })],
        file: { fileName, text: rawBody },
      };
    }
    const queue = chunkText(rawBody, MAX_CHUNK_BYTES);
    const chunks: string[] = [];
    let guard = 0;
    while (queue.length && guard < 200) {
      guard += 1;
      const chunk = queue.shift() as string;
      const card = notifyCard({ title, body: chunk, level, taskSummary: summary, sessionId, sessionTitle });
      if (byteLength(JSON.stringify(card)) > 28500 && chunk.length > 1) {
        const half = chunkText(chunk, Math.max(512, Math.floor(byteLength(chunk) / 2)));
        queue.unshift(...half);
        continue;
      }
      chunks.push(chunk);
    }
    const n = chunks.length;
    return {
      cards: chunks.map((chunk, i) =>
        notifyCard({
          title: n > 1 ? `${title}（${i + 1}/${n}）` : title,
          body: chunk,
          level,
          taskSummary: summary,
          sessionId,
          sessionTitle,
        }),
      ),
    };
  }

  /** Send a built payload (chunked cards + optional file attachment) to one target. */
  private async sendPayloadToTarget(
    target: SendTarget,
    payload: { cards: object[]; file?: { fileName: string; text: string } },
  ): Promise<Array<{ messageId: string; target: SendTarget }>> {
    const transport = this.transport;
    if (!transport) throw new Error('飞书连接不可用');
    const sent: Array<{ messageId: string; target: SendTarget }> = [];
    for (const card of payload.cards) {
      const id = await transport.sendCard(target, card);
      if (id) sent.push({ messageId: id, target: { receiveId: target.receiveId, receiveIdType: target.receiveIdType } });
    }
    if (payload.file) {
      const buffer = Buffer.from(payload.file.text, 'utf8');
      let fileId: string | undefined;
      try {
        fileId = transport.sendFile ? await transport.sendFile(target, { buffer, fileName: payload.file.fileName }) : undefined;
      } catch (error) {
        this.log(`发送完整内容文件失败（${payload.file.fileName}）：${error instanceof Error ? error.message : String(error)}`);
      }
      if (fileId) {
        sent.push({ messageId: fileId, target: { receiveId: target.receiveId, receiveIdType: target.receiveIdType } });
      } else {
        // File upload unsupported/failed: fall back to sending the full text as chunks.
        const chunks = chunkText(payload.file.text, 9000).slice(0, 20);
        for (let i = 0; i < chunks.length; i += 1) {
          const card = notifyCard({
            title: `${payload.file.fileName}${chunks.length > 1 ? `（${i + 1}/${chunks.length}）` : ''}`,
            body: chunks[i],
            level: 'info',
          });
          const cid = await transport.sendCard(target, card);
          if (cid) sent.push({ messageId: cid, target: { receiveId: target.receiveId, receiveIdType: target.receiveIdType } });
        }
        if (chunks.length >= 20) {
          this.log(`文件发送失败，完整内容超过 ${chunks.length} 段上限，仅发送前 ${chunks.length} 段`);
        }
      }
    }
    return sent;
  }

  async notify(input: NotifyInput): Promise<{
    ok: true;
    messageId?: string;
    messageIds?: string[];
    skipped?: boolean;
    updated?: boolean;
  }> {
    if (!this.transport || !this.isOnline()) {
      throw new ApiError(503, this.notReadyReason());
    }
    if (input.source === 'terminal' && String(input.workspace ?? '').trim()) {
      this.updateTerminalWorkspaceFile(input);
    }
    const rawWorkspace = String(input.workspace ?? '').trim();
    const workspacePath = rawWorkspace
      ? (this.resolveWorkspacePath(rawWorkspace) ?? (path.isAbsolute(rawWorkspace) ? path.resolve(rawWorkspace) : undefined))
      : undefined;
    const stoppedWatch = this.stopReplyWatchForNotify(input, workspacePath);
    const configured = this.notificationTargets();
    const workspaceKey = rawWorkspace ? this.workspaceKeyForInput(rawWorkspace) : undefined;
    const targets = input.target
      ? [input.target]
      : this.notificationTargets(workspacePath, input.source, workspaceKey);
    if (!input.target && !configured.length) {
      throw new ApiError(400, '没有默认的飞书接收者：请配置 feishuBridge.defaultReceiveId 或 allowedOpenIds。');
    }
    if (!targets.length) {
      this.log(`通知没有匹配工作区的群目标（工作区 ${workspacePath ?? (rawWorkspace || '未知')}），已跳过`);
      return { ok: true, skipped: true, messageIds: [] };
    }
    const payload = this.buildNotifyPayload(
      {
        title: input.title,
        body: input.body ? this.rewriteMobile(input.body) : input.body,
        level: input.level,
        taskSummary: input.taskSummary ? this.rewriteMobile(input.taskSummary) : input.taskSummary,
        sessionId: input.sessionId,
        sessionTitle: this.sessionTitleFor(
          input.sessionId,
          workspacePath ?? (rawWorkspace && path.isAbsolute(rawWorkspace) ? path.resolve(rawWorkspace) : undefined),
          input.agent,
        ),
      },
      'notify',
    );
    const turnKey = String(input.turnKey ?? '').trim();
    const existing = turnKey ? this.notifyTurns.get(turnKey) : undefined;
    const messageIds: string[] = [];
    let lastError: unknown;
    const transport = this.transport;
    if (!existing && stoppedWatch) {
      const duplicate = this.findMatchingPushedReply(stoppedWatch, input);
      if (duplicate) {
        const patched = await this.patchPushedReplyAsFinal(duplicate, payload, input, turnKey);
        if (patched) return patched;
      }
    }
    if (existing && existing.messages.length && Date.now() - existing.updatedAt < 24 * 3600 * 1000) {
      // Same logical turn (hook re-fired / intermediate step): patch the existing card(s) in place
      // instead of sending another notification message.
      let patched = 0;
      for (let i = 0; i < payload.cards.length; i += 1) {
        const entry = existing.messages[i];
        try {
          if (entry) {
            await transport.patchCard(entry.messageId, payload.cards[i]);
            messageIds.push(entry.messageId);
            patched += 1;
          } else {
            const base = existing.messages[0];
            const target: SendTarget = { receiveId: base.receiveId, receiveIdType: base.receiveIdType };
            const id = await transport.sendCard(target, payload.cards[i]);
            if (id) {
              existing.messages.push({ receiveId: base.receiveId, receiveIdType: base.receiveIdType, messageId: id });
              messageIds.push(id);
              patched += 1;
            }
          }
        } catch (error) {
          lastError = error;
          this.log(`原地更新通知卡片失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (payload.file) {
        const base = existing.messages[0];
        const target: SendTarget = { receiveId: base.receiveId, receiveIdType: base.receiveIdType };
        try {
          const fid = transport.sendFile
            ? await transport.sendFile(target, {
                buffer: Buffer.from(payload.file.text, 'utf8'),
                fileName: payload.file.fileName,
              })
            : undefined;
          if (fid) {
            existing.messages.push({ receiveId: base.receiveId, receiveIdType: base.receiveIdType, messageId: fid });
            messageIds.push(fid);
            patched += 1;
          }
        } catch (error) {
          lastError = error;
          this.log(`发送完整内容文件失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (patched > 0) {
        existing.updatedAt = Date.now();
        this.saveNotifyTurns();
        this.registerQuotedContext(messageIds, input);
        this.log(`通知已按轮次原地更新：${turnKey}（未重复发送新消息）`);
        return { ok: true, messageId: messageIds[0], messageIds, updated: true };
      }
    }
    const recorded: Array<{
      receiveId: string;
      receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
      messageId: string;
    }> = [];
    for (const target of targets) {
      try {
        const sent = await this.sendPayloadToTarget(target, payload);
        for (const item of sent) {
          messageIds.push(item.messageId);
          recorded.push({
            receiveId: item.target.receiveId,
            receiveIdType: item.target.receiveIdType,
            messageId: item.messageId,
          });
        }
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
    if (turnKey) {
      this.notifyTurns.set(turnKey, { updatedAt: Date.now(), messages: recorded });
      this.saveNotifyTurns();
    }
    this.registerQuotedContext(messageIds, input);
    return { ok: true, messageId: messageIds[0], messageIds };
  }

  /** Read the full task log and deliver all of it (cards, or file attachment for huge logs). */
  private buildLogPayload(task: Task, logText: string): { cards: object[]; file?: { fileName: string; text: string } } {
    const text = redactSecrets(this.rewriteMobile(logText || '（暂无日志）'));
    const MAX_CHUNK_BYTES = 8000;
    const MAX_PARTS = 4;
    const cardTask = this.taskForCard(task);
    if (byteLength(text) > MAX_CHUNK_BYTES * MAX_PARTS) {
      const fileName = `task-${task.id}.log`;
      const tailText = this.tailByBytes(text, 2400);
      return {
        cards: [
          logCard(
            cardTask,
            `…（仅显示末尾预览，完整日志见附件）\n${tailText}`,
            undefined,
            `> 完整日志共 ${byteLength(text)} 字节，已作为文件 \`${fileName}\` 发送（如未收到，本地路径：\`${task.logFile}\`）。`,
            this.sessionTitleForTask(task),
          ),
        ],
        file: { fileName, text },
      };
    }
    const chunks = chunkText(text, MAX_CHUNK_BYTES);
    const n = chunks.length;
    return {
      cards: chunks.map((chunk, i) =>
        logCard(cardTask, chunk, n > 1 ? `第 ${i + 1}/${n} 段` : undefined, undefined, this.sessionTitleForTask(task)),
      ),
    };
  }

  private async sendLogExtras(
    action: CardAction | undefined,
    msg: IncomingMessage | undefined,
    task: Task,
    payload: { cards: object[]; file?: { fileName: string; text: string } },
  ): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    const extraCards = payload.cards.slice(1);
    const replyCard = async (card: object) => {
      if (msg) {
        await this.reply(msg, card);
        return;
      }
      const chatId = action?.chatId ?? task.replyChatId ?? task.chatId;
      if (chatId) {
        await transport.sendCard({ receiveId: chatId, receiveIdType: 'chat_id' }, card);
      } else if (action?.messageId) {
        await transport.replyCard(action.messageId, card);
      }
    };
    for (const card of extraCards) {
      try {
        await replyCard(card);
      } catch (error) {
        this.log(`发送日志分段失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!payload.file) return;
    const target: SendTarget | undefined = msg?.chatId
      ? { receiveId: msg.chatId, receiveIdType: 'chat_id' }
      : action?.chatId
        ? { receiveId: action.chatId, receiveIdType: 'chat_id' }
        : task.chatId
          ? { receiveId: task.chatId, receiveIdType: 'chat_id' }
          : undefined;
    let fileSent = false;
    if (target && transport.sendFile) {
      try {
        fileSent = !!(await transport.sendFile(target, {
          buffer: Buffer.from(payload.file.text, 'utf8'),
          fileName: payload.file.fileName,
        }));
      } catch (error) {
        this.log(`发送日志文件失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!fileSent) {
      // Fallback when upload is unavailable: deliver the full log in bounded chunks.
      const chunks = chunkText(payload.file.text, 8000).slice(0, 12);
      for (let i = 0; i < chunks.length; i += 1) {
        try {
          await replyCard(
            logCard(this.taskForCard(task), chunks[i], `完整日志 ${i + 1}/${chunks.length}`, undefined, this.sessionTitleForTask(task)),
          );
        } catch (error) {
          this.log(`发送日志回退分段失败：${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    }
  }

  private async replyTaskLog(msg: IncomingMessage, task: Task): Promise<void> {
    const payload = this.buildLogPayload(task, this.tasks.getLog(task));
    await this.reply(msg, payload.cards[0]);
    await this.sendLogExtras(undefined, msg, task, payload);
  }

  private async reply(msg: IncomingMessage, card: object): Promise<string | undefined> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return undefined;
    try {
      if (msg.messageId) {
        return await transport.replyCard(msg.messageId, card, { replyInThread: Boolean(msg.threadId) });
      }
      if (msg.chatId) {
        return await transport.sendCard({ receiveId: msg.chatId, receiveIdType: 'chat_id' }, card);
      }
    } catch (error) {
      this.log(`回复飞书消息失败：${error instanceof Error ? error.message : String(error)}`);
      try {
        if (msg.chatId) return await transport.sendCard({ receiveId: msg.chatId, receiveIdType: 'chat_id' }, card);
      } catch (fallbackError) {
        this.log(`补发飞书消息也失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Task lifecycle → Feishu card updates

  private async onTaskEvent(task: Task, kind: string): Promise<void> {
    if (this.closing) return;
    this.pendingDeliveries += 1;
    try {
      if (kind === 'created') {
        const init = this.sendInitialCard(task);
        this.cardInitRuns.set(task.id, init);
        try {
          await init;
        } finally {
          if (this.cardInitRuns.get(task.id) === init) this.cardInitRuns.delete(task.id);
        }
      } else if (kind === 'started') {
        this.scheduleCardUpdate(task.id, true);
      } else if (kind === 'progress') {
        this.scheduleCardUpdate(task.id, false);
      } else if (kind === 'finished') {
        this.scheduleCardUpdate(task.id, true);
        // Deliver the task result first; deferred choice cards (e.g. commit confirmation)
        // are sent only after the result card/alert is on Feishu.
        const init = this.cardInitRuns.get(task.id);
        if (init) await init.catch(() => undefined);
        this.scheduleCardUpdate(task.id, true);
        await this.flushCard(task.id);
        await this.sendCompletionAlert(task);
        await this.sendDeferredAsks(task);
      }
    } catch (error) {
      this.log(`任务 #${task.id} 卡片更新出错：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.pendingDeliveries = Math.max(0, this.pendingDeliveries - 1);
    }
  }

  /**
   * Feishu card patches are silent: updating the task card in place never triggers a new
   * message notification. For tasks that ran long enough that the user has left the chat,
   * send a fresh top-level notification to every group bound to the task's workspace so the
   * Feishu client actually alerts/pushes on completion.
   */
  private async sendCompletionAlert(task: Task): Promise<void> {
    if (this.closing) return;
    if (this.completionAlertSent.has(task.id)) return;
    const transport = this.transport;
    if (!transport || !this.isOnline()) return;
    if (task.status !== 'succeeded' && task.status !== 'failed') return;
    const settings = this.opts.getSettings();
    const minSeconds = Math.max(0, Number(settings.notifyFinishMinSeconds ?? 10));
    const startedAt = task.startedAt ?? task.createdAt;
    const endedAt = task.endedAt ?? Date.now();
    const duration = Math.max(0, endedAt - startedAt);
    if (minSeconds > 0 && duration < minSeconds * 1000) return;
    // Card patches are silent in Feishu, so always send a fresh top-level completion
    // message to the workspace's notification targets (even when the task card is in
    // the same chat) to trigger a real message notification. The card still keeps the
    // full result; this alert makes completion visible/audible in Feishu.
    const targets = this.notificationTargets(task.workspace, undefined, task.workspaceKey);
    if (!targets.length) return;
    this.completionAlertSent.add(task.id);
    const meta = statusMeta(task.status);
    const taskText = taskOverview(task.prompt, 300);
    const lines = [
      `**会话**：${sessionModeLabel(task)}`,
      `**任务概述**：${taskText}`,
      `**工作区**：${task.workspaceName} · **Agent**：\`${task.agent}\` · **耗时**：${formatDuration(duration)}`,
    ];
    if (task.status === 'succeeded' && task.result?.trim()) {
      lines.push('', task.result.trim());
    } else if (task.status === 'failed') {
      lines.push('', `**错误**：${(task.error || '未知错误').trim()}`);
      if (task.result?.trim()) lines.push('', '**部分输出**', '', task.result.trim());
    }
    lines.push('', `_发送 \`/log ${task.id}\` 可查看完整日志；引用本卡片可继续续聊_`);
    const payload = this.buildNotifyPayload(
      {
        title: `任务 #${task.id} ${meta.label} · ${task.workspaceName}`,
        body: this.rewriteMobile(lines.join('\n')),
        level: task.status === 'succeeded' ? 'success' : 'error',
        taskSummary: task.prompt,
        sessionId: task.sessionId,
        sessionTitle: this.sessionTitleForTask(task),
      },
      `task-${task.id}-alert`,
    );
    let sentAny = false;
    for (const target of targets) {
      try {
        await this.sendPayloadToTarget(target, payload);
        sentAny = true;
      } catch (error) {
        this.log(
          `发送任务 #${task.id} 完成提醒到 ${target.receiveIdType}:${target.receiveId} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!sentAny) this.completionAlertSent.delete(task.id);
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
    const card = this.renderTaskCard(task, { maxResultChars: settings.maxResultChars, queuedAhead: this.queuedAhead(task.id) });
    const messageIds: string[] = [];
    const sentChats = new Set<string>();
    const sendTo = async (target: { receiveId: string; receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email' }) => {
      try {
        const id = await transport.sendCard(target, card);
        if (id) messageIds.push(id);
        if (target.receiveIdType === 'chat_id') sentChats.add(target.receiveId);
      } catch (error) {
        this.log(
          `发送任务 #${task.id} 卡片到 ${target.receiveIdType}:${target.receiveId} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    try {
      if (task.sourceMessageId) {
        try {
          const id = await transport.replyCard(task.sourceMessageId, card, {
            replyInThread: Boolean(task.threadId),
          });
          if (id) messageIds.push(id);
          sentChats.add(task.replyChatId ?? task.chatId ?? '');
        } catch (error) {
          const chatId = task.replyChatId ?? task.chatId;
          this.log(
            `回复任务 #${task.id} 的卡片失败（${error instanceof Error ? error.message : String(error)}），改用顶层消息重试`,
          );
          if (!chatId) throw error;
          const id = await transport.sendCard({ receiveId: chatId, receiveIdType: 'chat_id' }, card);
          if (id) messageIds.push(id);
          sentChats.add(chatId);
        }
      } else if (task.chatId) {
        const id = await transport.sendCard({ receiveId: task.chatId, receiveIdType: 'chat_id' }, card);
        if (id) messageIds.push(id);
        sentChats.add(task.chatId);
      }
      // Every task's initial card is mirrored to all notification groups (all workspaces / agents),
      // skipping only the chat that already received the origin/reply card.
      if (task.sourceMessageId || task.chatId) {
        for (const target of this.notificationTargets(task.workspace, undefined, task.workspaceKey)) {
          if (target.receiveIdType !== 'chat_id') continue;
          if (sentChats.has(target.receiveId)) continue;
          await sendTo(target);
        }
      } else {
        const targets = this.notificationTargets(task.workspace, undefined, task.workspaceKey);
        if (!targets.length) {
          this.log(`任务 #${task.id} 没有可用的飞书接收者，跳过卡片通知`);
          return;
        }
        for (const target of targets) await sendTo(target);
      }
      if (!messageIds.length) return;
    } catch (error) {
      this.log(`发送任务 #${task.id} 卡片失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.tasks.setCardMessages(task.id, messageIds, [...sentChats]);
    // Task might have already progressed while the first message was being sent.
    if (task.status !== 'queued') this.scheduleCardUpdate(task.id, true);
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

  /**
   * Single-flight + coalescing card flush per task. If an update is already in
   * flight, later progress/final events only mark the task dirty; when the
   * in-flight request finishes we send one more patch with the latest state.
   * This prevents a slow/hung progress patch from building an unbounded queue
   * that delays the final card update by minutes.
   */
  private flushCard(taskId: number): Promise<void> {
    const running = this.cardFlushRuns.get(taskId);
    if (running) {
      this.cardDirty.add(taskId);
      return running;
    }
    this.cardFlushing.add(taskId);
    const run = (async () => {
      try {
        do {
          this.cardDirty.delete(taskId);
          try {
            await this.doFlushCard(taskId);
          } catch (error) {
            this.log(`更新任务 #${taskId} 卡片出错：${error instanceof Error ? error.message : String(error)}`);
          }
        } while (this.cardDirty.has(taskId) && !this.closing);
      } finally {
        this.cardFlushing.delete(taskId);
        this.cardDirty.delete(taskId);
        this.cardFlushRuns.delete(taskId);
      }
    })();
    this.cardFlushRuns.set(taskId, run);
    return run;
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
    const card = this.renderTaskCard(task, { maxResultChars: settings.maxResultChars });
    for (const messageId of ids) {
      try {
        await transport.patchCard(messageId, card);
        this.cardLastUpdate.set(taskId, Date.now());
      } catch (error) {
        this.log(
          `更新任务 #${taskId} 卡片 ${messageId} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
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

  private isTerminalWorkspace(workspace: WorkspaceInfo): boolean {
    return (
      workspace.virtualKey === TERMINAL_WORKSPACE_KEY ||
      (workspace.virtual === true && workspace.name === TERMINAL_WORKSPACE_NAME)
    );
  }

  /** Resolve a persisted workspace binding key (path, virtualKey, or `@terminal-cli`). */
  private workspaceByKey(key: string): WorkspaceInfo | undefined {
    if (!key) return undefined;
    const workspaces = this.opts.getWorkspaces();
    if (key === TERMINAL_WORKSPACE_KEY) return workspaces.find((w) => this.isTerminalWorkspace(w));
    const byKey = workspaces.find((w) => w.virtualKey === key);
    if (byKey) return byKey;
    const byPath = workspaces.find((w) => w.path === key) ?? workspaces.find((w) => path.resolve(w.path) === path.resolve(key));
    if (byPath) return byPath;
    return undefined;
  }

  resolveChatWorkspace(chatId: string): WorkspaceInfo | undefined {
    const workspaces = this.opts.getWorkspaces();
    if (!workspaces.length) return undefined;
    const saved = this.chatWorkspace.get(chatId);
    if (saved) {
      const found = this.workspaceByKey(saved);
      if (found) return found;
      this.chatWorkspace.delete(chatId);
    }
    return workspaces[0];
  }

  private workspaceKey(workspace: WorkspaceInfo): string {
    if (this.isTerminalWorkspace(workspace)) return TERMINAL_WORKSPACE_KEY;
    return workspace.virtualKey ?? workspace.path;
  }

  private workspaceDisplayName(workspacePath: string): string {
    const target = path.resolve(workspacePath);
    return this.opts.getWorkspaces().find((w) => path.resolve(w.path) === target)?.name ?? path.basename(workspacePath);
  }

  /**
   * Stable workspace key for a raw workspace name / path input. Prefers real / fixed
   * workspaces over the virtual terminal-cli workspace when paths collide (terminal-cli
   * follows the latest terminal cwd, which is usually a real workspace path).
   */
  private workspaceKeyForInput(input?: string): string | undefined {
    const raw = String(input ?? '').trim();
    if (!raw) return undefined;
    if (raw === TERMINAL_WORKSPACE_KEY) return TERMINAL_WORKSPACE_KEY;
    const workspaces = this.opts.getWorkspaces();
    const lower = raw.toLowerCase();
    if (lower === TERMINAL_WORKSPACE_NAME || lower === TERMINAL_WORKSPACE_KEY.toLowerCase()) return TERMINAL_WORKSPACE_KEY;
    const wantedPath = path.resolve(raw);
    const realByPath = workspaces.find((w) => !this.isTerminalWorkspace(w) && path.resolve(w.path) === wantedPath);
    if (realByPath) return this.workspaceKey(realByPath);
    const norm = this.normalizeName(raw);
    const realByName = workspaces.find(
      (w) =>
        !this.isTerminalWorkspace(w) &&
        (this.normalizeName(w.name) === norm || this.normalizeName(w.path) === norm),
    );
    if (realByName) return this.workspaceKey(realByName);
    const inside = workspaces.find(
      (w) => !this.isTerminalWorkspace(w) && wantedPath.startsWith(path.resolve(w.path) + path.sep),
    );
    if (inside) return this.workspaceKey(inside);
    if (path.isAbsolute(raw)) return wantedPath;
    const terminal = workspaces.find((w) => this.isTerminalWorkspace(w));
    if (terminal && (this.normalizeName(terminal.name) === norm || this.normalizeName(terminal.path) === norm)) {
      return TERMINAL_WORKSPACE_KEY;
    }
    return undefined;
  }

  /** Stable workspace binding key for a chat/group (falls back to the first workspace). */
  private workspaceKeyForChatBinding(chatId: string): string | undefined {
    const workspaces = this.opts.getWorkspaces();
    const saved = this.chatWorkspace.get(chatId);
    if (saved) {
      const found = this.workspaceByKey(saved);
      if (found) return this.workspaceKey(found);
    }
    const prefix = `${chatId}:`;
    const scoped = [...this.chatWorkspace.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value);
    if (scoped.length && scoped.every((value) => value === scoped[0])) {
      const found = this.workspaceByKey(scoped[0]);
      if (found) return this.workspaceKey(found);
    }
    return workspaces[0] ? this.workspaceKey(workspaces[0]) : undefined;
  }

  /** Workspace used by a group/chat for both interactions and notification scoping. */
  private workspacePathForChatBinding(chatId: string): string | undefined {
    const workspaces = this.opts.getWorkspaces();
    const saved = this.chatWorkspace.get(chatId);
    if (saved) {
      const found = this.workspaceByKey(saved);
      if (found) return found.path;
    }
    const prefix = `${chatId}:`;
    const scoped = [...this.chatWorkspace.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value);
    if (scoped.length && scoped.every((value) => value === scoped[0])) {
      const found = this.workspaceByKey(scoped[0]);
      if (found) return found.path;
    }
    return workspaces[0]?.path;
  }

  private workspaceMismatch(
    msg: IncomingMessage,
    targetWorkspacePath: string,
    targetWorkspaceKey?: string,
  ): WorkspaceInfo | undefined {
    const current = this.resolveChatWorkspace(this.scopeOf(msg));
    if (!current) return undefined;
    const targetKey = targetWorkspaceKey || this.workspaceKeyForInput(targetWorkspacePath);
    if (targetKey) {
      if (this.workspaceKey(current) === targetKey) return undefined;
      // The terminal-cli chat follows the latest terminal cwd, so it may continue a session
      // that belongs to the real workspace currently matching that directory.
      if (this.isTerminalWorkspace(current) && path.resolve(current.path) === path.resolve(targetWorkspacePath)) {
        return undefined;
      }
      return current;
    }
    if (path.resolve(current.path) === path.resolve(targetWorkspacePath)) return undefined;
    return current;
  }

  private async replyWorkspaceMismatch(
    msg: IncomingMessage,
    targetWorkspacePath: string,
    current: WorkspaceInfo,
  ): Promise<void> {
    const targetName = this.workspaceDisplayName(targetWorkspacePath);
    const place = msg.chatType === 'p2p' ? '本聊天' : '本群';
    await this.reply(
      msg,
      textCard(
        '📁 工作区不匹配',
        `引用的内容属于 **${targetName}** 工作区，但当前${place}的工作区是 **${current.name}**。\n\n` +
          `请先在${place}发送 \`/ws ${targetName}\` 切换工作区后再引用操作。\n` +
          `切换后，${place}的通知和交互只对应 **${targetName}** 工作区的所有 Agent / 任务。`,
        'orange',
      ),
    );
  }

  private chatNotificationsEnabled(chatId: string | undefined): boolean {
    if (!chatId || this.notifyDisabled.has(chatId)) return false;
    return (
      this.extraNotifyTargets.some((t) => t.receiveIdType === 'chat_id' && t.receiveId === chatId) ||
      (this.opts.getSettings().notifyChatIds ?? []).some((id) => String(id).trim() === chatId)
    );
  }

  /** Group notifications are ON by default: any allowed group that talks to the bot is subscribed unless opted out. */
  private autoSubscribeGroup(msg: IncomingMessage): void {
    if (msg.chatType === 'p2p' || !msg.chatId) return;
    if (this.notifyDisabled.has(msg.chatId)) return;
    const already =
      this.extraNotifyTargets.some((t) => t.receiveIdType === 'chat_id' && t.receiveId === msg.chatId) ||
      (this.opts.getSettings().notifyChatIds ?? []).some((id) => String(id).trim() === msg.chatId);
    if (already) return;
    this.extraNotifyTargets.push({ receiveId: msg.chatId, receiveIdType: 'chat_id' });
    this.saveExtraTargets();
    if (!this.chatWorkspace.has(msg.chatId)) {
      const current = this.resolveChatWorkspace(this.scopeOf(msg));
      if (current) this.setChatWorkspace(msg.chatId, this.workspaceKey(current));
    }
    this.log(`群聊通知默认开启：已自动加入 ${msg.chatId}`);
  }

  private notifyScopeNote(chatId: string | undefined, workspacePath: string): string {
    if (!chatId) return '';
    const name = this.workspaceDisplayName(workspacePath);
    if (this.chatNotificationsEnabled(chatId)) {
      return `\n本群已开启通知：只接收 **${name}** 工作区的所有 Agent / 任务提醒与交互；要接收其他工作区请再次 \`/ws\` 切换。`;
    }
    return `\n本群通知已关闭（默认开启，之前发过 /notify off）：发送 \`/notify on\` 可恢复接收 **${name}** 工作区的任务提醒。`;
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

  private loadQuotedContexts(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.quotedContextsFile, 'utf8')) as Record<string, any>;
      if (!data || typeof data !== 'object') return;
      for (const [messageId, raw] of Object.entries(data)) {
        if (!messageId || !raw || typeof raw !== 'object') continue;
        if (typeof raw.workspace !== 'string' || !raw.workspace) continue;
        if (typeof raw.sessionId !== 'string' || !raw.sessionId) continue;
        this.quotedContexts.set(messageId, {
          workspace: raw.workspace,
          agent: typeof raw.agent === 'string' && raw.agent ? raw.agent : 'claude',
          sessionId: raw.sessionId,
          redirectedFrom: typeof raw.redirectedFrom === 'string' && raw.redirectedFrom ? raw.redirectedFrom : undefined,
          source: typeof raw.source === 'string' ? raw.source : undefined,
          title: typeof raw.title === 'string' ? raw.title : undefined,
          taskSummary: typeof raw.taskSummary === 'string' ? raw.taskSummary : undefined,
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
        });
      }
    } catch {
      /* none yet */
    }
  }

  private saveQuotedContexts(): void {
    try {
      let entries = [...this.quotedContexts.entries()].sort((a, b) => b[1].createdAt - a[1].createdAt);
      if (entries.length > 600) {
        entries = entries.slice(0, 600);
        this.quotedContexts = new Map(entries);
      }
      writeFileAtomicSync(this.quotedContextsFile, JSON.stringify(Object.fromEntries(entries), null, 2));
    } catch (error) {
      this.log(`保存引用上下文失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Persist the latest terminal session cwd (used by the virtual terminal-cli workspace). */
  private updateTerminalWorkspaceFile(input: NotifyInput): void {
    const sessionId = String(input.sessionId ?? '').trim();
    const workspaceRaw = String(input.workspace ?? '').trim();
    if (!workspaceRaw) return;
    try {
      const terminalWorkspace = this.resolveWorkspacePath(workspaceRaw) ?? path.resolve(workspaceRaw);
      writeFileAtomicSync(
        this.terminalWorkspaceFile,
        JSON.stringify(
          {
            workspace: terminalWorkspace,
            updatedAt: Date.now(),
            agent: input.agent || undefined,
            sessionId: sessionId || undefined,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      this.log(`记录终端工作区失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Remember which terminal / chat session a notification card belongs to (quoted card = continue session). */
  private registerQuotedContext(messageIds: string[], input: NotifyInput): void {
    const sessionId = String(input.sessionId ?? '').trim();
    const workspaceRaw = String(input.workspace ?? '').trim();
    if (!sessionId || !workspaceRaw) return;
    const workspace = this.resolveWorkspacePath(workspaceRaw) ?? path.resolve(workspaceRaw);
    const agent = String(input.agent ?? '').trim() || 'claude';
    const ctx: QuotedContext = {
      workspace,
      agent,
      sessionId,
      source: input.source,
      title: input.title,
      taskSummary: input.taskSummary,
      createdAt: Date.now(),
    };
    let added = false;
    for (const id of messageIds) {
      if (!id) continue;
      this.quotedContexts.set(id, ctx);
      added = true;
    }
    if (added) this.saveQuotedContexts();
  }

  private quotedContextForMessage(quotedId?: string): QuotedContext | undefined {
    const id = String(quotedId ?? '').trim();
    if (!id) return undefined;
    return this.quotedContexts.get(id);
  }

  // ---------------------------------------------------------------------------
  // Mid-turn reply forwarding (user asked via Feishu → every assistant text reply
  // is pushed back to Feishu, not only the Stop-hook completion notification).

  private replyWatchKey(agent: string, workspace: string, sessionId: string): string {
    return `${String(agent || '').toLowerCase()}|${path.resolve(workspace)}|${String(sessionId || '').trim()}`;
  }

  private normalizeReplyText(text: string): string {
    return this.rewriteMobile(String(text ?? '')).replace(/\s+/g, ' ').trim();
  }

  private replyWatchBaseline(ctx: QuotedContext): { transcriptPath?: string; offset?: number } {
    const agent = String(ctx.agent || '').toLowerCase();
    if (agent !== 'claude' && agent !== 'codex') return {};
    const sessionId = String(ctx.sessionId || '').trim();
    if (!sessionId) return {};
    const transcriptPath = findReplyTranscriptPath(agent, sessionId, ctx.workspace, this.userHomeDir);
    if (!transcriptPath) return {};
    try {
      return { transcriptPath, offset: fs.statSync(transcriptPath).size };
    } catch {
      return {};
    }
  }

  private startReplyWatch(input: {
    ctx: QuotedContext;
    msg: IncomingMessage;
    prompt: string;
    source: string;
    baseline: { transcriptPath?: string; offset?: number };
  }): void {
    const agent = String(input.ctx.agent || '').toLowerCase();
    if (agent !== 'claude' && agent !== 'codex') return;
    const sessionId = String(input.ctx.sessionId || '').trim();
    if (!sessionId) return;
    const workspace = this.resolveWorkspacePath(input.ctx.workspace) ?? path.resolve(input.ctx.workspace);
    const key = this.replyWatchKey(agent, workspace, sessionId);
    const target: ReplyWatchTarget = {
      chatId: input.msg.chatId,
      messageId: input.msg.messageId || undefined,
      threadId: input.msg.threadId,
    };
    const existing = this.replyWatches.get(key);
    if (existing) {
      existing.target = target;
      existing.taskSummary = input.prompt;
      existing.prompt = input.prompt;
      existing.lastActivityAt = Date.now();
      existing.sessionTitle = this.sessionTitleFor(sessionId, workspace, agent);
      if (!existing.transcriptPath && input.baseline.transcriptPath) {
        existing.transcriptPath = input.baseline.transcriptPath;
        existing.offset = input.baseline.offset;
      }
      this.log(`中间回复监听已续接：工作区 ${path.basename(workspace)} · 会话 ${sessionId.slice(0, 8)}…`);
      return;
    }
    const watch: ReplyWatch = {
      key,
      workspace,
      agent,
      sessionId,
      source: input.source || 'vscode',
      transcriptPath: input.baseline.transcriptPath,
      offset: input.baseline.transcriptPath ? input.baseline.offset : undefined,
      target,
      taskSummary: input.prompt,
      prompt: input.prompt,
      sessionTitle: this.sessionTitleFor(sessionId, workspace, agent),
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      seenKeys: new Set(),
      pending: [],
      pushed: [],
    };
    this.replyWatches.set(key, watch);
    this.ensureReplyWatchTimer();
    this.log(
      `开始监听中间回复：工作区 ${path.basename(workspace)} · 会话 ${sessionId.slice(0, 8)}… · ` +
        `将把后续回复实时推回飞书`,
    );
  }

  private ensureReplyWatchTimer(): void {
    if (this.replyWatchTimer || this.closing) return;
    const configured = Number(this.opts.replyWatchPollMs);
    const interval = Number.isFinite(configured) && configured > 0 ? Math.max(25, configured) : 1000;
    this.replyWatchTimer = setInterval(() => {
      void this.pollReplyWatches();
    }, interval);
    this.replyWatchTimer.unref?.();
  }

  private stopReplyWatchTimerIfIdle(): void {
    if (this.replyWatches.size || !this.replyWatchTimer) return;
    clearInterval(this.replyWatchTimer);
    this.replyWatchTimer = undefined;
  }

  async pollReplyWatches(): Promise<void> {
    if (this.closing || !this.replyWatches.size) {
      this.stopReplyWatchTimerIfIdle();
      return;
    }
    // Sending a reply to Feishu can take longer than the 1s poll interval; never run
    // overlapping poll cycles or the same pending text gets sent twice.
    if (this.replyWatchPolling) return;
    this.replyWatchPolling = true;
    try {
      for (const [key, watch] of [...this.replyWatches.entries()]) {
        if (!this.replyWatches.has(key)) continue;
        try {
          await this.pollReplyWatch(watch);
        } catch (error) {
          this.log(`监听中间回复失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally {
      this.replyWatchPolling = false;
      this.stopReplyWatchTimerIfIdle();
    }
  }

  private async pollReplyWatch(watch: ReplyWatch): Promise<void> {
    if (Date.now() - watch.lastActivityAt > REPLY_WATCH_IDLE_MS) {
      this.replyWatches.delete(watch.key);
      this.log(`中间回复监听超时结束：会话 ${watch.sessionId.slice(0, 8)}…`);
      return;
    }
    if (!watch.transcriptPath) {
      watch.transcriptPath = findReplyTranscriptPath(watch.agent, watch.sessionId, watch.workspace, this.userHomeDir);
      if (!watch.transcriptPath) return;
    }
    let minTimestampMs: number | undefined;
    let offset = watch.offset;
    if (offset === undefined) {
      // Transcript did not exist at delivery time: scan from the start but skip earlier history.
      offset = 0;
      minTimestampMs = watch.startedAt - 5000;
    }
    const chunk = readNewTranscriptItems(watch.transcriptPath, offset);
    watch.offset = chunk.nextOffset;
    if (chunk.items.length) watch.lastActivityAt = Date.now();
    if (chunk.items.length) {
      const now = Date.now();
      for (const reply of extractAssistantTexts(watch.agent, chunk.items, minTimestampMs)) {
        if (watch.seenKeys.has(reply.key)) continue;
        watch.seenKeys.add(reply.key);
        const normalized = this.normalizeReplyText(reply.text);
        const duplicate =
          watch.pending.some((item) => this.normalizeReplyText(item.text) === normalized) ||
          watch.pushed.some((item) => item.normalized === normalized && now - item.at < 15 * 1000);
        if (duplicate) continue;
        watch.pending.push({ key: reply.key, text: reply.text });
      }
    }
    await this.drainReplyWatchPending(watch);
  }

  private async drainReplyWatchPending(watch: ReplyWatch): Promise<void> {
    while (watch.pending.length) {
      if (this.replyWatches.get(watch.key) !== watch) return;
      const item = watch.pending.shift() as { key: string; text: string };
      const ok = await this.pushReplyWatchText(watch, item.text);
      if (!ok) {
        watch.pending.unshift(item);
        break;
      }
    }
  }

  private async sendReplyWatchCard(target: ReplyWatchTarget, card: object): Promise<string | undefined> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return undefined;
    try {
      if (target.messageId) {
        return await transport.replyCard(target.messageId, card, { replyInThread: Boolean(target.threadId) });
      }
      if (target.chatId) {
        return await transport.sendCard({ receiveId: target.chatId, receiveIdType: 'chat_id' }, card);
      }
    } catch (error) {
      this.log(`回复中间回复卡片失败，改为发到聊天：${error instanceof Error ? error.message : String(error)}`);
      if (target.chatId) {
        try {
          return await transport.sendCard({ receiveId: target.chatId, receiveIdType: 'chat_id' }, card);
        } catch (fallbackError) {
          this.log(`补发中间回复卡片失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
        }
      }
    }
    return undefined;
  }

  private async pushReplyWatchText(watch: ReplyWatch, rawText: string): Promise<boolean> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return false;
    const text = this.rewriteMobile(rawText.trim());
    if (!text) return true;
    const folder = path.basename(watch.workspace) || watch.workspace;
    const agentLabel = watch.agent === 'codex' ? 'Codex' : 'Claude Code';
    const sourceText = watch.source === 'terminal' ? '终端' : 'VS Code';
    const sessionTitle = watch.sessionTitle ?? this.sessionTitleFor(watch.sessionId, watch.workspace, watch.agent);
    const title = `${agentLabel} 中间回复 · ${folder}`;
    const body = [
      `**来源**：${sourceText}（中间回复）`,
      '',
      `**工作区**：\`${watch.workspace}\``,
      '',
      `**会话**：\`${watch.sessionId}\``,
      '',
      `**任务概述**：${watch.taskSummary}`,
      '',
      text,
    ].join('\n');
    const notifyInput: NotifyInput = {
      title,
      body,
      level: 'info',
      workspace: watch.workspace,
      sessionId: watch.sessionId,
      agent: watch.agent,
      source: watch.source,
      taskSummary: watch.taskSummary,
    };
    const payload = this.buildNotifyPayload(
      { title, body, level: 'info', taskSummary: watch.taskSummary, sessionId: watch.sessionId, sessionTitle },
      'reply',
    );
    const sent: ReplyWatchMessage[] = [];
    for (const card of payload.cards) {
      const id = await this.sendReplyWatchCard(watch.target, card);
      if (id) sent.push({ receiveId: watch.target.chatId, receiveIdType: 'chat_id', messageId: id });
    }
    if (payload.file) {
      try {
        const fileId = transport.sendFile
          ? await transport.sendFile(
              { receiveId: watch.target.chatId, receiveIdType: 'chat_id' },
              { buffer: Buffer.from(payload.file.text, 'utf8'), fileName: payload.file.fileName },
            )
          : undefined;
        if (fileId) sent.push({ receiveId: watch.target.chatId, receiveIdType: 'chat_id', messageId: fileId });
      } catch (error) {
        this.log(`发送中间回复文件失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!sent.length) {
      this.log(`中间回复推送失败（暂时离线或发送出错），稍后重试：会话 ${watch.sessionId.slice(0, 8)}…`);
      return false;
    }
    watch.pushed.push({
      text,
      normalized: this.normalizeReplyText(text),
      at: Date.now(),
      messages: sent,
    });
    this.registerQuotedContext(
      sent.map((m) => m.messageId),
      notifyInput,
    );
    this.log(
      `已推送中间回复到飞书：工作区 ${folder} · 会话 ${watch.sessionId.slice(0, 8)}… · ${truncate(text.replace(/\s+/g, ' '), 100)}`,
    );
    return true;
  }

  private stopReplyWatchForNotify(input: NotifyInput, workspacePath?: string): ReplyWatch | undefined {
    const sessionId = String(input.sessionId ?? '').trim();
    if (!sessionId) return undefined;
    const agent = String(input.agent ?? 'claude').trim().toLowerCase() || 'claude';
    if (agent !== 'claude' && agent !== 'codex') return undefined;
    const ws =
      workspacePath ??
      (String(input.workspace ?? '').trim()
        ? (this.resolveWorkspacePath(String(input.workspace)) ?? path.resolve(String(input.workspace)))
        : '');
    if (!ws) return undefined;
    const key = this.replyWatchKey(agent, ws, sessionId);
    const watch = this.replyWatches.get(key);
    if (!watch) return undefined;
    const turnKey = String(input.turnKey ?? '').trim();
    const title = String(input.title ?? '');
    if (!turnKey && !/完成/.test(title)) return undefined;
    this.replyWatches.delete(key);
    this.stopReplyWatchTimerIfIdle();
    return watch;
  }

  private findMatchingPushedReply(watch: ReplyWatch, input: NotifyInput): ReplyWatchPushed | undefined {
    const bodyNorm = this.normalizeReplyText(String(input.body ?? ''));
    if (!bodyNorm) return undefined;
    for (let i = watch.pushed.length - 1; i >= 0; i -= 1) {
      const pushed = watch.pushed[i];
      if (pushed.normalized && bodyNorm.endsWith(pushed.normalized)) return pushed;
    }
    return undefined;
  }

  private async patchPushedReplyAsFinal(
    pushed: ReplyWatchPushed,
    payload: { cards: object[]; file?: { fileName: string; text: string } },
    input: NotifyInput,
    turnKey: string,
  ): Promise<{ ok: true; messageId?: string; messageIds: string[]; updated: boolean } | undefined> {
    const transport = this.transport;
    if (!transport) return undefined;
    const recorded: Array<ReplyWatchMessage> = [];
    const messageIds: string[] = [];
    for (let i = 0; i < payload.cards.length; i += 1) {
      const existing = pushed.messages[i];
      if (existing) {
        try {
          await transport.patchCard(existing.messageId, payload.cards[i]);
          recorded.push(existing);
          messageIds.push(existing.messageId);
          continue;
        } catch (error) {
          this.log(`原地更新中间回复为完成卡片失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const target = existing ?? pushed.messages[0];
      if (!target) continue;
      try {
        const id = await transport.sendCard(
          { receiveId: target.receiveId, receiveIdType: target.receiveIdType },
          payload.cards[i],
        );
        if (id) {
          const entry: ReplyWatchMessage = {
            receiveId: target.receiveId,
            receiveIdType: target.receiveIdType,
            messageId: id,
          };
          recorded.push(entry);
          messageIds.push(id);
        }
      } catch (error) {
        this.log(`发送完成卡片失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (payload.file && pushed.messages[0]) {
      const target = pushed.messages[0];
      try {
        const fileId = transport.sendFile
          ? await transport.sendFile(
              { receiveId: target.receiveId, receiveIdType: target.receiveIdType },
              { buffer: Buffer.from(payload.file.text, 'utf8'), fileName: payload.file.fileName },
            )
          : undefined;
        if (fileId) {
          recorded.push({ receiveId: target.receiveId, receiveIdType: target.receiveIdType, messageId: fileId });
          messageIds.push(fileId);
        }
      } catch (error) {
        this.log(`发送完成文件失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!messageIds.length) return undefined;
    if (turnKey) {
      this.notifyTurns.set(turnKey, { updatedAt: Date.now(), messages: recorded });
      this.saveNotifyTurns();
    }
    this.registerQuotedContext(messageIds, input);
    this.log(
      `中间回复即最终回答，原地更新为完成卡片（未重复发送）：会话 ${String(input.sessionId ?? '').slice(0, 8)}…`,
    );
    return { ok: true, messageId: messageIds[0], messageIds, updated: true };
  }

  private findSessionRedirect(
    sessionId: string | undefined,
    workspace: string,
    agent: string,
    label: string,
  ): SessionAlias | undefined {
    const id = String(sessionId ?? '').trim();
    if (!id) return undefined;
    let alias: SessionAlias | undefined;
    try {
      alias = resolveSessionAlias({ sessionId: id, workspace, agent, homeDir: this.userHomeDir });
    } catch (error) {
      this.log(`查找会话切换失败：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (!alias || !alias.to || alias.to === id) return undefined;
    const chain = alias.chain.length > 2 ? `（${alias.chain.map((s) => s.slice(0, 8)).join(' → ')}）` : '';
    this.log(`检测到${label}因上下文切换：${id.slice(0, 8)}… → ${alias.to.slice(0, 8)}…${chain} · ${alias.detectedBy}`);
    return alias;
  }

  /** Redirect a quoted notification card from an old (context-overflowed) session to its successor. */
  private redirectQuotedContextIfSwitched(ctx: QuotedContext): SessionAlias | undefined {
    const original = ctx.redirectedFrom || ctx.sessionId;
    const alias = this.findSessionRedirect(ctx.sessionId, ctx.workspace, ctx.agent, '引用会话');
    if (!alias) return undefined;
    const from = ctx.sessionId;
    let updated = 0;
    for (const [id, item] of this.quotedContexts.entries()) {
      if (!item.sessionId || item.workspace !== ctx.workspace || item.agent !== ctx.agent) continue;
      if (item.sessionId !== from) continue;
      this.quotedContexts.set(id, {
        ...item,
        sessionId: alias.to,
        redirectedFrom: item.redirectedFrom || original,
      });
      updated += 1;
    }
    ctx.sessionId = alias.to;
    ctx.redirectedFrom = original;
    if (updated) this.saveQuotedContexts();
    this.log(
      `引用会话已重定向：旧会话 ${String(original ?? '').slice(0, 8)}… → 新会话 ${alias.to.slice(0, 8)}…` +
        `（${path.basename(ctx.workspace)} · ${ctx.agent} · 同步 ${updated} 张卡片）`,
    );
    return alias;
  }

  /** Resolve a workspace's remembered session through switch aliases and persist the live successor. */
  private refreshWorkspaceSessionAlias(scope: string, workspace: string, agent: string): string | undefined {
    const remembered = this.tasks.getSessionId(scope, workspace, agent);
    if (!remembered) return undefined;
    const redirect = this.findSessionRedirect(
      remembered,
      workspace,
      agent,
      `工作区 ${path.basename(workspace)} 当前会话`,
    );
    if (!redirect) return remembered;
    this.tasks.setSessionId(scope, workspace, agent, redirect.to);
    this.log(
      `已更新工作区会话映射：旧会话 ${remembered.slice(0, 8)}… → 新会话 ${redirect.to.slice(0, 8)}…` +
        `（${path.basename(workspace)} · ${agent}）`,
    );
    return redirect.to;
  }

  // ---------------------------------------------------------------------------
  // Interactive choice cards (ask / choice)

  private loadAsks(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.asksFile, 'utf8')) as Record<string, any>;
      if (!raw || typeof raw !== 'object') return;
      const now = Date.now();
      for (const [id, value] of Object.entries(raw)) {
        if (!id || !value || typeof value !== 'object') continue;
        const options: AskOption[] = Array.isArray(value.options)
          ? value.options
              .filter((o: any) => o && typeof o.label === 'string' && o.label.trim())
              .map((o: any, i: number) => ({
                id: typeof o.id === 'string' && o.id ? o.id : `opt_${i + 1}`,
                label: String(o.label),
                ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
              }))
          : [];
        if (!options.length) continue;
        const rawStatus = ['pending', 'answered', 'expired', 'cancelled'].includes(String(value.status))
          ? (value.status as AskRecord['status'])
          : 'expired';
        const selected =
          value.selected && typeof value.selected === 'object' && typeof value.selected.label === 'string'
            ? {
                optionId: typeof value.selected.optionId === 'string' ? value.selected.optionId : undefined,
                index: Number.isInteger(value.selected.index) ? Number(value.selected.index) : undefined,
                label: String(value.selected.label),
                operatorOpenId:
                  typeof value.selected.operatorOpenId === 'string' ? value.selected.operatorOpenId : undefined,
                at: Number(value.selected.at) || now,
              }
            : undefined;
        const messages: AskRecord['messages'] = Array.isArray(value.messages)
          ? value.messages
              .filter(
                (m: any) =>
                  m &&
                  typeof m.messageId === 'string' &&
                  m.messageId &&
                  typeof m.receiveId === 'string' &&
                  m.receiveId &&
                  ['open_id', 'chat_id', 'user_id', 'email'].includes(String(m.receiveIdType)),
              )
              .map((m: any) => ({
                receiveId: String(m.receiveId),
                receiveIdType: m.receiveIdType as AskRecord['messages'][number]['receiveIdType'],
                messageId: String(m.messageId),
              }))
          : [];
        const targets: AskRecord['targets'] = Array.isArray(value.targets)
          ? value.targets
              .filter(
                (t: any) =>
                  t &&
                  typeof t.receiveId === 'string' &&
                  t.receiveId &&
                  ['open_id', 'chat_id', 'user_id', 'email'].includes(String(t.receiveIdType)),
              )
              .map((t: any) => ({
                receiveId: String(t.receiveId),
                receiveIdType: t.receiveIdType as AskRecord['messages'][number]['receiveIdType'],
              }))
          : undefined;
        const timeoutSecondsRaw = Number(value.timeoutSeconds);
        const parsedTimeoutSeconds =
          Number.isFinite(timeoutSecondsRaw) && timeoutSecondsRaw >= 0
            ? Math.min(1800, Math.round(timeoutSecondsRaw))
            : undefined;
        const question = typeof value.question === 'string' ? value.question : '';
        const commitConfirm = isCommitConfirmationAsk(
          question,
          options.map((o) => o.label),
        );
        const timeoutSeconds = commitConfirm ? 0 : parsedTimeoutSeconds;
        const rawExpiresAt = Number(value.expiresAt);
        let expiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt >= 0 ? rawExpiresAt : now;
        if (timeoutSeconds === 0) expiresAt = 0;
        const followUpOnAnswer = value.followUpOnAnswer === true;
        // Pending asks from a previous process lost their in-memory waiter. Sent deferred
        // cards (e.g. no-expiry commit confirmation) can still be clicked after a restart,
        // so keep them pending; everything else is marked expired.
        const canResumeAfterRestart =
          messages.length > 0 && followUpOnAnswer && (expiresAt === 0 || expiresAt > now);
        const status = rawStatus === 'pending' && !canResumeAfterRestart ? 'expired' : rawStatus;
        const record: AskRecord = {
          id,
          question,
          detail: typeof value.detail === 'string' ? value.detail : undefined,
          options,
          workspace: typeof value.workspace === 'string' ? value.workspace : undefined,
          workspaceName: typeof value.workspaceName === 'string' ? value.workspaceName : undefined,
          agent: typeof value.agent === 'string' ? value.agent : undefined,
          sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
          source: typeof value.source === 'string' ? value.source : undefined,
          taskSummary: typeof value.taskSummary === 'string' ? value.taskSummary : undefined,
          createdAt: Number(value.createdAt) || now,
          expiresAt,
          status,
          selected,
          answeredAt: typeof value.answeredAt === 'number' ? value.answeredAt : undefined,
          messages,
          taskId: Number.isInteger(value.taskId) ? Number(value.taskId) : undefined,
          targets: targets?.length ? targets : undefined,
          timeoutSeconds,
          deferUntilResult: value.deferUntilResult === true ? true : undefined,
          followUpOnAnswer: followUpOnAnswer ? true : undefined,
          followUpStarted: value.followUpStarted === true ? true : undefined,
        };
        this.asks.set(id, record);
        if (status === 'pending' && expiresAt > 0) this.armAskTimeout(record);
        if (status === 'pending' && messages.length > 0 && timeoutSeconds === 0) {
          // Card may still show the legacy deadline line; refresh it once online.
          this.pendingAskCardRefresh.add(id);
        }
      }
    } catch {
      /* no saved asks yet */
    }
  }

  private saveAsks(): void {
    try {
      const entries = [...this.asks.entries()].sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, 300);
      if (entries.length !== this.asks.size) this.asks = new Map(entries);
      writeFileAtomicSync(this.asksFile, JSON.stringify(Object.fromEntries(entries), null, 2));
    } catch (error) {
      this.log(`保存选择记录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  summarizeAsk(ask: AskRecord): AskSummary {
    return {
      id: ask.id,
      question: ask.question,
      detail: ask.detail,
      options: ask.options,
      status: ask.status,
      selected: ask.selected,
      workspace: ask.workspace,
      workspaceName: ask.workspaceName,
      agent: ask.agent,
      sessionId: ask.sessionId,
      source: ask.source,
      taskSummary: ask.taskSummary,
      createdAt: ask.createdAt,
      expiresAt: ask.expiresAt,
      answeredAt: ask.answeredAt,
      messageIds: ask.messages.map((m) => m.messageId),
      ...(ask.deferUntilResult && !ask.messages.length ? { deferred: true } : {}),
    };
  }

  private normalizeAskOptions(raw: unknown): AskOption[] {
    if (!Array.isArray(raw)) throw new ApiError(400, 'options 必须是数组');
    const options: AskOption[] = [];
    const usedIds = new Set<string>();
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      let label = '';
      let description = '';
      let rawId = '';
      if (typeof item === 'string') {
        label = item;
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        label = String(obj.label ?? obj.text ?? obj.value ?? '');
        description = obj.description === undefined || obj.description === null ? '' : String(obj.description);
        rawId = obj.id === undefined || obj.id === null ? '' : String(obj.id);
      }
      label = label.trim().slice(0, 200);
      if (!label) continue;
      const baseId = rawId.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || `opt_${i + 1}`;
      let id = baseId;
      let n = 2;
      while (usedIds.has(id)) {
        id = `${baseId}_${n}`;
        n += 1;
      }
      usedIds.add(id);
      options.push({
        id,
        label,
        ...(description.trim() ? { description: description.trim().slice(0, 600) } : {}),
      });
    }
    if (!options.length) throw new ApiError(400, '至少需要一个非空选项');
    if (options.length > 8) throw new ApiError(400, '最多支持 8 个选项');
    return options;
  }

  private normalizeAskTarget(input: unknown): SendTarget | null {
    const types = ['open_id', 'chat_id', 'user_id', 'email'] as const;
    if (typeof input === 'string') {
      const raw = input.trim();
      if (!raw) return null;
      const sep = raw.indexOf(':');
      if (sep > 0 && (types as readonly string[]).includes(raw.slice(0, sep))) {
        return {
          receiveId: raw.slice(sep + 1).trim(),
          receiveIdType: raw.slice(0, sep) as SendTarget['receiveIdType'],
        };
      }
      if (raw.startsWith('oc_')) return { receiveId: raw, receiveIdType: 'chat_id' };
      if (raw.startsWith('ou_')) return { receiveId: raw, receiveIdType: 'open_id' };
      if (raw.includes('@')) return { receiveId: raw, receiveIdType: 'email' };
      return { receiveId: raw, receiveIdType: 'chat_id' };
    }
    if (input && typeof input === 'object') {
      const obj = input as Record<string, unknown>;
      const receiveId = String(obj.receiveId ?? obj.id ?? '').trim();
      if (!receiveId) return null;
      const explicitType = (types as readonly string[]).includes(String(obj.receiveIdType))
        ? (String(obj.receiveIdType) as SendTarget['receiveIdType'])
        : undefined;
      const inferred: SendTarget['receiveIdType'] = receiveId.startsWith('ou_')
        ? 'open_id'
        : receiveId.startsWith('oc_')
          ? 'chat_id'
          : 'chat_id';
      return { receiveId, receiveIdType: explicitType ?? inferred };
    }
    return null;
  }

  private resolveAskTargets(
    input: AskInput,
    workspacePath: string | undefined,
    task: Task | undefined,
    workspaceKey?: string,
  ): SendTarget[] {
    const targets: SendTarget[] = [];
    const seen = new Set<string>();
    const add = (target: SendTarget | null | undefined) => {
      if (!target || !target.receiveId) return;
      const key = `${target.receiveIdType}:${target.receiveId}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ receiveId: target.receiveId, receiveIdType: target.receiveIdType });
    };
    if (input.target !== undefined && input.target !== null && input.target !== '') {
      const explicit = this.normalizeAskTarget(input.target);
      if (!explicit) throw new ApiError(400, 'target 格式无效（示例：oc_xxx / ou_xxx / chat_id:oc_xxx）');
      add(explicit);
      return targets;
    }
    for (const chatId of [task?.chatId, task?.replyChatId]) {
      const value = String(chatId ?? '').trim();
      if (value) add({ receiveId: value.split(':')[0], receiveIdType: 'chat_id' });
    }
    for (const target of this.notificationTargets(workspacePath, input.source, workspaceKey)) add(target);
    return targets;
  }

  private async sendAskCardToTargets(record: AskRecord, targets: SendTarget[]): Promise<void> {
    const transport = this.transport;
    if (!transport || !this.isOnline()) throw new ApiError(503, this.notReadyReason());
    const card = this.renderAskCard(record);
    let lastError: unknown;
    for (const target of targets) {
      try {
        const messageId = await transport.sendCard(target, card);
        if (messageId) {
          record.messages.push({
            receiveId: target.receiveId,
            receiveIdType: target.receiveIdType,
            messageId,
          });
        }
      } catch (error) {
        lastError = error;
        this.log(
          `发送选择卡片 ${record.id} 到 ${target.receiveIdType}:${target.receiveId} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!record.messages.length) {
      throw new ApiError(
        502,
        `发送选择卡片失败：${lastError instanceof Error ? lastError.message : String(lastError ?? '没有目标')}`,
      );
    }
    void this.sendAskStrongReminder(record).catch((error) => {
      this.log(`选择卡片 ${record.id} 强提醒异常：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private askUrgentKinds(mode: AskUrgentMode | undefined): AskUrgentKind[] {
    if (mode === 'off') return [];
    if (mode === 'sms') return ['sms', 'app'];
    if (mode === 'app') return ['app'];
    return ['phone', 'sms', 'app'];
  }

  private urgentKindLabel(kind: AskUrgentKind): string {
    return kind === 'phone' ? '电话' : kind === 'sms' ? '短信' : '应用内';
  }

  /**
   * Choice cards need a hard-to-miss reminder: apply Feishu urgent (加急) to the card
   * message. If urgent fails on the group card (permission/quota), fall back to a direct
   * bot-chat copy to each allowed user and try urgent there too.
   */
  private async sendAskStrongReminder(record: AskRecord): Promise<void> {
    const settings = this.opts.getSettings();
    const kinds = this.askUrgentKinds(settings.askUrgentMode ?? 'phone');
    if (!kinds.length) return;
    const transport = this.transport;
    if (!transport?.urgentMessage || !this.isOnline()) return;
    const allowed = this.allowedIds(settings);
    const primary = record.messages[0];
    if (!primary) return;
    const recipients =
      primary.receiveIdType === 'open_id' ? [primary.receiveId] : [...new Set(allowed)].filter(Boolean);
    if (!recipients.length) {
      this.log(`选择卡片 ${record.id} 需要强提醒，但没有可用的 allowedOpenIds 作为接收人`);
      return;
    }
    const failures: string[] = [];
    for (const kind of kinds) {
      try {
        await transport.urgentMessage(primary.messageId, recipients, kind);
        this.log(
          `已为选择卡片 ${record.id} 发送${this.urgentKindLabel(kind)}加急强提醒（${recipients.join(', ')}）`,
        );
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${this.urgentKindLabel(kind)}：${message}`);
        this.log(`选择卡片 ${record.id} ${this.urgentKindLabel(kind)}加急失败：${message}`);
      }
    }
    if (record.status !== 'pending') return;
    const directTargets = allowed.filter(
      (openId) => !record.messages.some((m) => m.receiveIdType === 'open_id' && m.receiveId === openId),
    );
    if (!directTargets.length) return;
    for (const openId of directTargets) {
      if (record.status !== 'pending') return;
      try {
        const messageId = await transport.sendCard(
          { receiveId: openId, receiveIdType: 'open_id' },
          this.renderAskCard(record),
        );
        if (!messageId) continue;
        record.messages.push({ receiveId: openId, receiveIdType: 'open_id', messageId });
        this.saveAsks();
        let reminded = false;
        for (const kind of kinds) {
          try {
            await transport.urgentMessage(messageId, [openId], kind);
            this.log(
              `选择卡片 ${record.id} 已补发到用户单聊并发送${this.urgentKindLabel(kind)}加急强提醒（${openId}）`,
            );
            reminded = true;
            break;
          } catch (error) {
            this.log(
              `选择卡片 ${record.id} 单聊${this.urgentKindLabel(kind)}加急失败：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        if (!reminded) this.log(`选择卡片 ${record.id} 已补发到用户单聊（加急均失败）`);
      } catch (error) {
        this.log(
          `选择卡片 ${record.id} 补发用户单聊失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.log(`选择卡片 ${record.id} 群内加急均失败，已尝试补发单聊（${failures.join('；')}）`);
  }

  private armAskTimeout(ask: AskRecord): void {
    const existing = this.askTimers.get(ask.id);
    if (existing) clearTimeout(existing);
    if (!ask.expiresAt || ask.expiresAt <= 0) {
      this.askTimers.delete(ask.id);
      return;
    }
    const delay = Math.max(1, ask.expiresAt - Date.now());
    const timer = setTimeout(() => this.expireAsk(ask.id), delay);
    timer.unref?.();
    this.askTimers.set(ask.id, timer);
  }

  /** Send deferred choice cards after the origin task's result card/alert has been delivered. */
  private async sendDeferredAsks(task: Task): Promise<void> {
    if (this.closing) return;
    const deferred = [...this.asks.values()]
      .filter(
        (ask) =>
          ask.deferUntilResult &&
          ask.taskId === task.id &&
          ask.status === 'pending' &&
          ask.messages.length === 0,
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    if (!deferred.length) return;
    if (task.status === 'stopped') {
      for (const ask of deferred) {
        ask.status = 'cancelled';
        ask.followUpOnAnswer = false;
        this.log(`任务 #${task.id} 已停止，取消延后选择卡片 ${ask.id}`);
      }
      this.saveAsks();
      return;
    }
    if (!this.transport || !this.isOnline()) {
      this.log(`任务 #${task.id} 已结束但飞书未连接，${deferred.length} 张延后选择卡片未发送`);
      return;
    }
    for (const ask of deferred) {
      try {
        const commitConfirm = isCommitConfirmationAsk(
          ask.question,
          ask.options.map((option) => option.label),
        );
        const timeoutSeconds = commitConfirm ? 0 : normalizeAskTimeout(ask.timeoutSeconds, 540);
        ask.timeoutSeconds = timeoutSeconds;
        ask.expiresAt = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : 0;
        ask.followUpOnAnswer = true;
        await this.sendAskCardToTargets(ask, ask.targets ?? []);
        this.saveAsks();
        this.log(
          `已发送延后选择卡片 ${ask.id}（任务 #${task.id} 结果之后）：${truncate(ask.question, 120)} · 选项：` +
            `${ask.options.map((option) => option.label).join(' / ')} · ${askExpiryLabel(ask.expiresAt)}`,
        );
        if (ask.expiresAt > 0) this.armAskTimeout(ask);
      } catch (error) {
        ask.status = 'expired';
        this.saveAsks();
        this.log(`发送延后选择卡片 ${ask.id} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Create and send a choice card; when wait is true, resolve once the user clicks an option or it times out. */
  async ask(input: AskInput): Promise<{
    ok: true;
    status?: 'answered' | 'timeout' | 'cancelled' | 'deferred';
    ask: AskSummary;
  }> {
    if (!this.transport || !this.isOnline()) {
      throw new ApiError(503, this.notReadyReason());
    }
    const question = String(input?.question ?? '').trim();
    if (!question) throw new ApiError(400, 'question 不能为空');
    const options = this.normalizeAskOptions(input?.options);
    const taskId = Number(input?.taskId);
    const task = Number.isInteger(taskId) ? this.tasks.getTask(taskId) : undefined;
    const explicitWorkspace = String(input?.workspace ?? '').trim();
    const rawWorkspace = explicitWorkspace || String(task?.workspace ?? '').trim();
    const workspacePath = rawWorkspace
      ? (this.resolveWorkspacePath(rawWorkspace) ?? (path.isAbsolute(rawWorkspace) ? path.resolve(rawWorkspace) : undefined))
      : undefined;
    let workspaceKey = explicitWorkspace ? this.workspaceKeyForInput(explicitWorkspace) : task?.workspaceKey;
    if (
      task?.workspaceKey &&
      rawWorkspace &&
      task.workspace &&
      path.resolve(rawWorkspace) === path.resolve(task.workspace)
    ) {
      // A task running in terminal-cli (or another virtual workspace) sets FEISHU_BRIDGE_WORKSPACE
      // to its physical path; keep the stable key so targets don't collide with the real workspace.
      workspaceKey = task.workspaceKey;
    }
    if (!workspaceKey && rawWorkspace) workspaceKey = this.workspaceKeyForInput(rawWorkspace);
    const targets = this.resolveAskTargets(input, workspacePath, task, workspaceKey);
    if (!targets.length) {
      throw new ApiError(
        400,
        '没有可接收选择卡片的飞书目标：请确认当前工作区已绑定通知群，或用 --workspace / --target 指定聊天',
      );
    }
    const commitConfirm = isCommitConfirmationAsk(
      question,
      options.map((option) => option.label),
    );
    // Commit confirmation asks never expire; timeoutSeconds 0 = no expiry for other asks.
    const timeoutSeconds = commitConfirm ? 0 : normalizeAskTimeout(input.timeoutSeconds, 540);
    const defer = input?.deferUntilResult === true;
    const taskActive = Boolean(task && (task.status === 'running' || task.status === 'queued'));
    const deferNow = defer && taskActive;
    const now = Date.now();
    const id = `ask_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const record: AskRecord = {
      id,
      question: this.rewriteMobile(question),
      detail: input.detail ? this.rewriteMobile(String(input.detail).trim()) || undefined : undefined,
      options: options.map((option) => ({
        id: option.id,
        label: this.rewriteMobile(option.label),
        ...(option.description ? { description: this.rewriteMobile(option.description) } : {}),
      })),
      workspace: workspacePath,
      workspaceName: workspacePath ? this.workspaceDisplayName(workspacePath) : undefined,
      agent: String(input.agent ?? task?.agent ?? '').trim() || undefined,
      sessionId: String(input.sessionId ?? '').trim() || undefined,
      source: String(input.source ?? '').trim() || undefined,
      taskSummary: input.taskSummary
        ? this.rewriteMobile(String(input.taskSummary).trim())
        : task?.prompt
          ? taskOverview(task.prompt, 300)
          : undefined,
      createdAt: now,
      expiresAt: deferNow || timeoutSeconds <= 0 ? 0 : now + timeoutSeconds * 1000,
      status: 'pending',
      messages: [],
      taskId: task?.id,
      targets: defer ? targets : undefined,
      timeoutSeconds,
      deferUntilResult: defer ? true : undefined,
      followUpOnAnswer: defer && task ? true : undefined,
    };
    this.asks.set(id, record);
    if (deferNow) {
      this.saveAsks();
      this.log(
        `已登记延后选择卡片 ${id}（任务 #${task!.id} 结果发送后推送）：${truncate(record.question, 120)} · 选项：` +
          `${record.options.map((option) => option.label).join(' / ')}`,
      );
      return { ok: true, status: 'deferred', ask: this.summarizeAsk(record) };
    }
    try {
      await this.sendAskCardToTargets(record, targets);
    } catch (error) {
      this.asks.delete(id);
      throw error;
    }
    this.saveAsks();
    this.log(
      `已发送选择卡片 ${id}（${record.messages.length} 个目标）：${truncate(record.question, 120)} · 选项：` +
        `${record.options.map((option) => option.label).join(' / ')} · ${askExpiryLabel(record.expiresAt)}`,
    );
    if (defer) {
      // Task already finished before registration: send now, still allow click to continue the session.
      if (record.expiresAt > 0) this.armAskTimeout(record);
      return { ok: true, status: 'deferred', ask: this.summarizeAsk(record) };
    }
    if (input.wait === false) {
      return { ok: true, ask: this.summarizeAsk(record) };
    }
    const status = await new Promise<'answered' | 'timeout' | 'cancelled'>((resolve) => {
      let settled = false;
      const settle = (result: 'answered' | 'timeout' | 'cancelled') => {
        if (settled) return;
        settled = true;
        this.askWaiters.delete(id);
        const timer = this.askTimers.get(id);
        if (timer) {
          clearTimeout(timer);
          this.askTimers.delete(id);
        }
        resolve(result);
      };
      this.askWaiters.set(id, settle);
      if (record.expiresAt > 0) {
        const timer = setTimeout(() => this.expireAsk(id), Math.max(1, record.expiresAt - Date.now()));
        timer.unref?.();
        this.askTimers.set(id, timer);
      }
    });
    return { ok: true, status, ask: this.summarizeAsk(this.asks.get(id) ?? record) };
  }

  private patchAskMirrors(ask: AskRecord, exceptMessageId?: string): void {
    const transport = this.transport;
    if (!transport || !this.isOnline()) return;
    const card = this.renderAskCard(ask);
    for (const item of ask.messages) {
      if (item.messageId === exceptMessageId) continue;
      void transport.patchCard(item.messageId, card).catch((error) => {
        this.log(`更新选择卡片副本 ${item.messageId} 失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private settleAsk(askId: string, status: 'answered' | 'timeout' | 'cancelled'): void {
    const timer = this.askTimers.get(askId);
    if (timer) {
      clearTimeout(timer);
      this.askTimers.delete(askId);
    }
    const waiter = this.askWaiters.get(askId);
    if (waiter) {
      this.askWaiters.delete(askId);
      waiter(status);
    }
  }

  private expireAsk(askId: string): void {
    const ask = this.asks.get(askId);
    if (!ask || ask.status !== 'pending') {
      this.settleAsk(askId, 'timeout');
      return;
    }
    ask.status = 'expired';
    this.saveAsks();
    this.log(`选择卡片已过期（未选择）：${askId}`);
    this.settleAsk(askId, 'timeout');
    this.patchAskMirrors(ask);
  }

  private answerAsk(
    askId: string,
    optionId: string,
    optionIndex: number,
    action: CardAction,
  ): { ok: boolean; record?: AskRecord; message?: string } {
    const ask = this.asks.get(askId);
    if (!ask) return { ok: false, message: '找不到这个选择（可能已过期或被清理）' };
    if (ask.status === 'answered') {
      return { ok: false, record: ask, message: `已经选择过：${ask.selected?.label ?? ''}` };
    }
    if (ask.status === 'expired') return { ok: false, record: ask, message: '这个选择已过期，请让 Agent 重新发起' };
    if (ask.status === 'cancelled') return { ok: false, record: ask, message: '这个选择已取消' };
    let option = optionId ? ask.options.find((o) => o.id === optionId) : undefined;
    if (!option && Number.isInteger(optionIndex) && optionIndex >= 0 && optionIndex < ask.options.length) {
      option = ask.options[optionIndex];
    }
    if (!option) return { ok: false, record: ask, message: '无效的选项' };
    const index = ask.options.indexOf(option);
    const now = Date.now();
    ask.status = 'answered';
    ask.answeredAt = now;
    ask.selected = {
      optionId: option.id,
      index,
      label: option.label,
      operatorOpenId: action.operatorOpenId || undefined,
      at: now,
    };
    if (ask.followUpOnAnswer && !ask.followUpStarted) ask.followUpStarted = true;
    this.saveAsks();
    this.log(
      `选择卡片已选择：${askId} · ${option.label}${action.operatorOpenId ? `（${action.operatorOpenId}）` : ''}`,
    );
    this.settleAsk(askId, 'answered');
    this.patchAskMirrors(ask, action.messageId);
    if (ask.followUpOnAnswer && ask.followUpStarted) {
      this.enqueueDeferredAskFollowUp(ask);
    }
    return { ok: true, record: ask };
  }

  /**
   * A deferred card (registered with --after-result) is answered after its origin
   * task has already ended, so resume that task's session with a follow-up task
   * carrying the selected option.
   */
  private enqueueDeferredAskFollowUp(ask: AskRecord): void {
    const selected = ask.selected?.label || '';
    if (!selected) return;
    const origin = ask.taskId ? this.tasks.getTask(ask.taskId) : undefined;
    const workspacePath = origin?.workspace || ask.workspace;
    if (!workspacePath) {
      this.log(`选择卡片 ${ask.id} 已选择，但缺少工作区，无法自动续接处理`);
      return;
    }
    const chatTarget = ask.messages.find((m) => m.receiveIdType === 'chat_id');
    const chatId = origin?.chatId || origin?.replyChatId || chatTarget?.receiveId;
    const replyChatId = origin?.replyChatId || origin?.chatId || chatId;
    const agent = ask.agent || origin?.agent || this.opts.getSettings().agent;
    const sessionId = origin?.sessionId || ask.sessionId;
    const prompt = [
      `用户已在飞书选择卡片中选择：「${selected}」`,
      `问题：${ask.question}`,
      ...(ask.detail ? [`说明：${ask.detail}`] : []),
      '请按这个选择继续完成上一轮任务，不要再次发起同一个选择卡片，完成后简要汇报结果。',
    ].join('\n');
    try {
      const followup = this.tasks.enqueue({
        prompt,
        workspacePath,
        workspaceKey: origin?.workspaceKey ?? this.workspaceKeyForInput(workspacePath),
        agent,
        source: 'feishu',
        chatId,
        scopeId: origin?.scopeId || chatId,
        threadId: origin?.threadId,
        replyChatId,
        senderOpenId: ask.selected?.operatorOpenId || origin?.senderOpenId,
        resumeSessionId: sessionId,
        sessionSource: origin?.sessionSource,
      });
      this.log(
        `选择卡片 ${ask.id} 已选择，自动续接任务 #${followup.id}` +
          `（会话 ${sessionId ? `${sessionId.slice(0, 8)}…` : '新会话'}）：${truncate(selected, 80)}`,
      );
    } catch (error) {
      this.log(`选择卡片 ${ask.id} 自动续接任务失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  cancelAsk(askId: string): { ok: boolean; ask?: AskSummary; message?: string } {
    const ask = this.asks.get(askId);
    if (!ask) return { ok: false, message: '找不到这个选择' };
    if (ask.status !== 'pending') {
      return { ok: true, ask: this.summarizeAsk(ask), message: `该选择当前状态：${ask.status}` };
    }
    ask.status = 'cancelled';
    this.saveAsks();
    this.log(`选择卡片已取消：${askId}`);
    this.settleAsk(askId, 'cancelled');
    this.patchAskMirrors(ask);
    return { ok: true, ask: this.summarizeAsk(ask) };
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

  private async buildQuotaCard(): Promise<object> {
    let result: CapacityResult;
    try {
      result = this.opts.quotaProvider ? await this.opts.quotaProvider() : await fetchCapacity();
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    if (result.error || !result.data) {
      return textCard(
        '📊 Agent 剩余额度',
        `读取额度信息失败：${truncate(redactSecrets(result.error || '未知错误'), 600)}\n\n请确认 WSL 中可运行 \`ai-capacity --json\`（或用环境变量 \`FEISHU_BRIDGE_CAPACITY_BIN\` 指定路径）。`,
        'orange',
      );
    }
    const report = buildQuotaReport(result.data, result.now);
    return textCard('📊 Agent 剩余额度', report.text, report.hasLow ? 'orange' : 'blue');
  }

  private buildPanelCard(scope: string): object {
    const current = this.resolveChatWorkspace(scope);
    const agent = this.currentAgent(scope);
    const sessionId = current ? this.tasks.getSessionId(scope, current.path, agent) : undefined;
    return panelCard({
      workspaces: this.opts.getWorkspaces().map((w) => ({
        name: w.name,
        path: w.path,
        virtual: w.virtual,
        virtualKey: w.virtualKey,
      })),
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

  /** Map a quoted Feishu message (task card / user task message) back to its task. */
  private taskForQuotedMessage(quotedId?: string): Task | undefined {
    const id = String(quotedId ?? '').trim();
    if (!id) return undefined;
    for (const task of [...this.tasks.tasks].reverse()) {
      if (task.sourceMessageId === id || task.cardMessageId === id || task.cardMessageIds?.includes(id)) return task;
    }
    return undefined;
  }

  /** Follow-up / retry routed to the quoted task's workspace, agent, session and corresponding chat. */
  private enqueueQuotedFollowup(quoted: Task, prompt: string, msg: IncomingMessage): Task {
    const originChatId = quoted.chatId;
    const crossChat = Boolean(originChatId && originChatId !== msg.chatId);
    const scope = quoted.scopeId || quoted.chatId || `quoted:${quoted.id}`;
    const rememberedSessionId =
      quoted.sessionId || this.tasks.getSessionId(scope, quoted.workspace, quoted.agent);
    const redirect = this.findSessionRedirect(
      rememberedSessionId,
      quoted.workspace,
      quoted.agent,
      `任务 #${quoted.id} 的会话`,
    );
    const resumeSessionId =
      rememberedSessionId && redirect ? redirect.to : rememberedSessionId;
    if (redirect && rememberedSessionId) {
      const mapScope = quoted.scopeId || quoted.chatId;
      if (mapScope) {
        try {
          this.tasks.setSessionId(mapScope, quoted.workspace, quoted.agent, redirect.to);
        } catch {
          /* best-effort mapping refresh */
        }
      }
    }
    return this.tasks.enqueue({
      prompt,
      workspacePath: quoted.workspace,
      workspaceKey: quoted.workspaceKey ?? this.workspaceKeyForInput(quoted.workspace),
      agent: quoted.agent,
      source: 'feishu',
      chatId: originChatId || msg.chatId,
      scopeId: scope,
      threadId: crossChat ? quoted.threadId : (msg.threadId ?? quoted.threadId),
      replyChatId: crossChat ? (quoted.replyChatId || quoted.chatId) : msg.chatId,
      senderOpenId: msg.senderOpenId,
      resumeSessionId,
      sessionSource: quoted.sessionSource,
    });
  }

  /** Correct older Codex cards whose VS Code chat session was recorded as terminal. */
  private fixQuotedContextSource(ctx: QuotedContext): void {
    if (!ctx.sessionId || ctx.agent.toLowerCase() !== 'codex') return;
    if (ctx.source !== 'terminal' && ctx.source !== 'vscode' && ctx.source !== undefined) return;
    let origin: 'vscode' | 'terminal' | undefined;
    try {
      origin = codexSessionOrigin(ctx.sessionId, { homeDir: this.userHomeDir });
    } catch {
      return;
    }
    if (!origin || origin === ctx.source) return;
    const from = ctx.source;
    const sessionId = ctx.sessionId;
    let updated = 0;
    for (const [id, item] of this.quotedContexts.entries()) {
      if (
        item.sessionId !== sessionId ||
        item.workspace !== ctx.workspace ||
        item.agent.toLowerCase() !== 'codex' ||
        item.source !== from
      ) {
        continue;
      }
      this.quotedContexts.set(id, { ...item, source: origin });
      updated += 1;
    }
    ctx.source = origin;
    if (updated) this.saveQuotedContexts();
    this.log(
      `修正引用卡片来源：Codex 会话 ${sessionId.slice(0, 8)}… 实际为 ${origin === 'vscode' ? 'VS Code' : '终端'}` +
        `（原记录 ${from ?? '未知'} · 同步 ${updated} 张卡片）`,
    );
  }

  /** Whether this quoted context (VS Code or terminal completion card) can be delivered into a live session. */
  private canDeliverQuotedContext(ctx: QuotedContext): boolean {
    if (!ctx.sessionId || !ctx.agent) return false;
    const agent = ctx.agent.toLowerCase();
    if (ctx.source === 'vscode') return agent === 'claude' || agent === 'antigravity' || agent === 'codex';
    if (ctx.source === 'terminal') return agent === 'claude' || agent === 'codex';
    return false;
  }

  /**
   * Quoting a VS Code / terminal completion card: instead of resuming the session
   * in a headless CLI process (which the open VS Code chat / terminal never shows),
   * ask the owning VS Code window to deliver into the corresponding session:
   * - VS Code Claude card -> Claude Code terminal via the extension command
   * - terminal Claude card -> type directly into the running terminal when that
   *   terminal is a VS Code integrated terminal, else open a resumed terminal
   * - terminal Codex card -> open a VS Code terminal with `codex resume`
   */
  private async tryDeliverQuotedContextToVsCodeChat(
    ctx: QuotedContext,
    prompt: string,
    msg: IncomingMessage,
  ): Promise<boolean> {
    const settings = this.opts.getSettings();
    if (settings.deliverQuotedToVsCodeChat === false) return false;
    if (!this.canDeliverQuotedContext(ctx)) return false;
    const deliver = this.opts.deliverClaudeChat;
    if (!deliver) return false;
    const ws = this.opts.getWorkspaces().find((w) => path.resolve(w.path) === path.resolve(ctx.workspace));
    const wsLabel = ws?.name ?? path.basename(ctx.workspace);
    const terminalSource = ctx.source === 'terminal';
    const agent = ctx.agent.toLowerCase();
    const agentLabel = agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : 'Claude Code';
    const vscodeChatLabel =
      agent === 'antigravity'
        ? 'VS Code Antigravity 聊天'
        : agent === 'codex'
          ? 'VS Code Codex 聊天'
          : 'VS Code Claude 聊天';
    // Codex VS Code chat and terminal threads both accept `codex queue --thread`.
    // Older extension builds only expose that path for source='terminal', so keep
    // the transport source for Codex while logging/replying by the real ctx.source.
    const deliverySource = agent === 'codex' ? 'terminal' : ctx.source;
    const redirectNote =
      ctx.redirectedFrom && ctx.sessionId && ctx.redirectedFrom !== ctx.sessionId
        ? `\n\n♻️ 旧会话 \`${ctx.redirectedFrom.slice(0, 8)}…\` 已因上下文切换转到新会话 \`${ctx.sessionId.slice(0, 8)}…\`，本条消息已自动投递到新会话。`
        : '';
    const sessionTitle = this.sessionTitleFor(ctx.sessionId, ctx.workspace, ctx.agent);
    const watchBaseline = this.replyWatchBaseline(ctx);
    let result: QuotedDeliveryResult;
    try {
      result = await deliver({
        workspace: ctx.workspace,
        sessionId: ctx.sessionId!,
        prompt,
        agent: ctx.agent,
        source: deliverySource,
      });
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!result.ok) {
      const reason = truncate(result.error || '未知错误', 300);
      this.log(
        terminalSource
          ? `投递引用消息到终端会话失败：${reason}；回退为后台任务`
          : `投递引用消息到 ${vscodeChatLabel}失败：${reason}；回退为后台任务`,
      );
      await this.reply(
        msg,
        textCard(
          terminalSource ? '⚠️ 终端会话投递失败，改走后台任务' : '⚠️ VS Code 聊天投递失败，改走后台任务',
          terminalSource
            ? `无法把消息投递到 **${wsLabel}** 的 ${agentLabel} 终端会话：${reason}\n\n` +
              `**会话**：\`${ctx.sessionId}\`\n\n**任务概述**：${taskOverview(prompt, 300)}${redirectNote}\n\n将按原方式在后台续接会话执行，结果显示在这里的任务卡片。`
            : `无法把消息投递到 **${wsLabel}** 的 ${vscodeChatLabel}：${reason}\n\n` +
              `**会话**：\`${ctx.sessionId}\`\n\n**任务概述**：${taskOverview(prompt, 300)}${redirectNote}\n\n将按原方式在后台续接会话执行，结果显示在这里的任务卡片。`,
          'orange',
          sessionTitle,
        ),
      );
      return false;
    }
    const sessionShort = ctx.sessionId!.slice(0, 8);
    this.startReplyWatch({
      ctx,
      msg,
      prompt,
      source: ctx.source || (terminalSource ? 'terminal' : 'vscode'),
      baseline: watchBaseline,
    });
    const forwardNote =
      agent === 'claude' || agent === 'codex'
        ? '_该会话本轮后续的中间回复会实时推回飞书；整轮结束后 Stop Hook 还会补完成通知。_'
        : '_本轮结束后 Stop Hook 会把结果通知推回飞书通知群。_';
    if (terminalSource) {
      this.log(
        `引用消息已投递到 ${agentLabel} 终端会话（${result.mode === 'terminal-input' ? '原终端会话' : '恢复终端'}）：工作区 ${wsLabel} · 会话 ${sessionShort}… · 问题：${truncate(prompt, 120)}`,
      );
      const body =
        result.mode === 'terminal-input'
          ? `已在 **${wsLabel}** 正在运行的终端 ${agentLabel} 会话（♻️ 续接会话 \`${sessionShort}…\`，未新建会话）中投递这条消息，原终端会话会接收并继续对话。\n\n` +
            `**任务概述**：${truncate(prompt, 500)}${redirectNote}\n\n${forwardNote}`
          : `已在 **${wsLabel}** 的 VS Code 集成终端中恢复 ${agentLabel} 会话（♻️ 续接会话 \`${sessionShort}…\`，未新建会话）并发送这条消息，\n` +
            `可直接在终端里的会话查看并交互。\n\n` +
            `**任务概述**：${truncate(prompt, 500)}${redirectNote}\n\n${forwardNote}`;
      const sentId = await this.reply(msg, textCard('💻 已投递到终端会话', body, 'green', sessionTitle));
      this.rememberDeliveryReplyContext(sentId, ctx);
      return true;
    }
    this.log(
      `引用消息已投递到 ${vscodeChatLabel}（${result.mode === 'panel-opened' ? '已打开会话' : '现有聊天'}）：工作区 ${wsLabel} · 会话 ${sessionShort}… · 问题：${truncate(prompt, 120)}`,
    );
    const sentId = await this.reply(
      msg,
      textCard(
        `💻 已投递到 ${vscodeChatLabel}`,
        `已把这条消息发送到 **${wsLabel}** 的 ${vscodeChatLabel}界面（♻️ 续接会话 \`${sessionShort}…\`，未新建会话）` +
          `${result.mode === 'panel-opened' ? '，并已打开该会话' : ''}，可在 ${vscodeChatLabel}窗口直接查看并继续交互。\n\n` +
          `**任务概述**：${truncate(prompt, 500)}${redirectNote}\n\n${forwardNote}`,
        'green',
        sessionTitle,
      ),
    );
    this.rememberDeliveryReplyContext(sentId, ctx, prompt);
    return true;
  }

  /**
   * Quoting a "已投递到…" confirmation card should keep continuing the session it refers to
   * instead of falling back to the chat's default agent/old remembered session.
   */
  private rememberDeliveryReplyContext(messageId: string | undefined, ctx: QuotedContext, taskSummary?: string): void {
    const id = String(messageId ?? '').trim();
    if (!id || !ctx.sessionId) return;
    this.quotedContexts.set(id, {
      ...ctx,
      workspace: ctx.workspace,
      agent: ctx.agent,
      sessionId: ctx.sessionId,
      source: ctx.source,
      taskSummary: taskSummary ? truncate(taskSummary, 500) : ctx.taskSummary,
      createdAt: Date.now(),
    });
    this.saveQuotedContexts();
  }

  /** Follow-up to a terminal / VS Code chat notification card: run in its workspace/agent and resume its session. */
  private enqueueQuotedContextFollowup(ctx: QuotedContext, prompt: string, msg: IncomingMessage): Task {
    const scope = `context:${ctx.sessionId || `${ctx.workspace}|${ctx.agent}`}`;
    return this.tasks.enqueue({
      prompt,
      workspacePath: ctx.workspace,
      workspaceKey: this.workspaceKeyForInput(ctx.workspace),
      agent: ctx.agent,
      source: 'feishu',
      chatId: msg.chatId,
      scopeId: scope,
      threadId: msg.threadId,
      replyChatId: msg.chatId,
      senderOpenId: msg.senderOpenId,
      resumeSessionId: ctx.sessionId,
      sessionSource: ctx.source,
    });
  }

  private clearQuotedContextSession(ctx: QuotedContext): number {
    const scope = `context:${ctx.sessionId || `${ctx.workspace}|${ctx.agent}`}`;
    const removed = this.tasks.clearSessions(scope, ctx.workspace);
    let cleared = 0;
    for (const [id, item] of this.quotedContexts.entries()) {
      if (
        item.sessionId &&
        item.workspace === ctx.workspace &&
        item.agent === ctx.agent &&
        item.sessionId === ctx.sessionId
      ) {
        this.quotedContexts.set(id, { ...item, sessionId: undefined, redirectedFrom: undefined });
        cleared += 1;
      }
    }
    if (cleared) this.saveQuotedContexts();
    return cleared + removed;
  }

  /** In a non-notify chat, acknowledge where a cross-chat quoted follow-up was routed. */
  private async notifyQuotedRouting(quoted: Task, followup: Task, msg: IncomingMessage): Promise<void> {
    if (!quoted.chatId || quoted.chatId === msg.chatId) return;
    const isNotifyChat = this.notificationTargets().some(
      (t) => t.receiveIdType === 'chat_id' && t.receiveId === msg.chatId,
    );
    if (isNotifyChat) return;
    const ws = this.opts.getWorkspaces().find((w) => w.path === quoted.workspace)?.name ?? path.basename(quoted.workspace);
    await this.reply(
      msg,
      textCard(
        `↪️ 已引用任务 #${quoted.id}`,
        `按该任务的工作区 **${ws}** · Agent \`${quoted.agent}\` 继续，已提交为任务 #${followup.id}；状态会同步到对应聊天。\n` +
          `**会话**：${sessionModeLabel(followup)}\n\n` +
          `**任务概述**：${taskOverview(quoted.prompt, 200)}\n\n**本次任务**：${taskOverview(followup.prompt, 200)}`,
        'blue',
        this.sessionTitleForTask(quoted),
      ),
    );
  }

  /**
   * Explicit Side question trigger: `/btw <question>` or `btw <question>` (BTW also
   * accepts `:` / `：` / `,` / `，` after it). Ordinary messages never become side questions.
   */
  private sideQuestionFromText(text: string): { explicit: true; question: string } | null {
    const raw = String(text ?? '').trim();
    const match = /^(?:\/btw|btw)(?=$|[\s:：,，;；—–-])/i.exec(raw);
    if (!match) return null;
    const question = raw.slice(match[0].length).replace(/^[\s:：,，;；—–-]+/, '').trim();
    return { explicit: true, question };
  }

  /** Whether a mid-task message asks for progress/status (answered as a read-only Side chat instead of queueing). */
  private isProgressQuestion(text: string): boolean {
    const s = String(text ?? '').trim();
    if (!s || s.length > 160 || s.startsWith('/')) return false;
    if (/^(?:现在|目前|当前|最新)?(?:的)?(?:进度|状态|进展|情况|结果)[?？!！。]*$/.test(s)) return true;
    // Progress-broadcast imperatives / requests, e.g. 「进度播报」「播报进度」「汇报一下进度」
    // 「进度同步下」「播报一下」, are read-only status checks just like 「进度怎么样」.
    const progressNoun = '(?:进度|进展|状态|情况|结果)';
    const broadcastVerb = '(?:播报|汇报|报告|同步|刷新|刷|报|说|发|更新|看|查看|查)';
    const broadcastSuffix = '(?:一下|下|个)?';
    const pose = '[?？!！。～~]*';
    if (
      new RegExp(
        `^(?:请|麻烦|帮我)?(?:${progressNoun}${broadcastVerb}${broadcastSuffix}|${broadcastVerb}${broadcastSuffix}(?:当前|现在|目前|最新)?(?:的)?(?:任务)?${progressNoun})${pose}$`,
      ).test(s) ||
      /^(?:请|麻烦|帮我)?(?:播报|汇报|报告|报)(?:一下|下)[?？!！。～~]*$/.test(s)
    ) {
      return true;
    }
    const topic =
      /(?:进度|进展|做到哪|到哪一步|跑到哪|跑完|完成|结束|有结果|结果|怎么样|啥情况|什么情况|状态|还要多久|还剩|多少轮|第几轮|卡住|还在跑|进行到)/;
    const ask = /(?:[?？]|吗|呢|么|没(?:有)?$|怎么样|如何|多少|几轮|第几|多久|啥|什么|是否|有没有|到哪|什么时候)/;
    return topic.test(s) && ask.test(s);
  }

  /**
   * Whether a mid-task message is only a read-only question (status/definition/explanation)
   * that can be answered as a Side question. Messages that ask to change code/tasks/files
   * (「帮我改…」「把…实现…」「继续…」等) return false and run as normal queued tasks.
   */
  private isSimpleSideQuestion(text: string): boolean {
    const s = String(text ?? '').trim();
    if (!s || s.startsWith('/')) return false;
    if (this.isProgressQuestion(s)) return true;
    if (/^(?:现在|目前|当前|最新)?(?:的)?(?:任务)?(?:进度|状态|进展|情况|结果)[?？!！。]*$/.test(s)) return true;
    const explicitActionRequest =
      /(?:帮我|帮忙|麻烦|请(?!问)|替我)\s*(?:把|将|改|修改|修|加|添加|新增|删|删除|去掉|移除|更新|重构|优化|调整|替换|提交|推送|合入|合并|部署|发布|安装|升级|回滚|停止|停掉|重启|创建|新建|生成|写入|导入|导出|实现|修复|跑|重跑|执行|运行|继续|完成|处理|选)/;
    const imperativeStart =
      /^(?:继续|开始|执行|运行|跑|重跑|实现|修复|修改|改|添加|新增|加上|删除|删掉|去掉|移除|更新|重构|优化|调整|替换|提交|推送|合并|合入|部署|发布|安装|升级|回滚|停止|停掉|重启|创建|新建|生成|写入|导入|导出|写|选|把|将)/;
    const coverbChange = /(?:把|将).{0,120}(?:改|加|删|移|换|修|更新|替换|放到|移到|写到|去掉|加上)/;
    if (explicitActionRequest.test(s) || imperativeStart.test(s) || coverbChange.test(s)) return false;
    const questionLike =
      /[?？]\s*$/.test(s) ||
      /(?:吗|么|呢)[?？!！。]*$/.test(s) ||
      /(?:是什么|是啥|啥意思|什么意思|为什么|为啥|怎么|如何|哪|谁|几|多少|是否|有没有|是不是|能不能|可不可以|对不对|怎么样|干嘛|解释|说明|分析|介绍|确认|查一下|看看)/.test(
        s,
      );
    return questionLike;
  }

  /** The task currently running in this chat / topic scope (for side questions). */
  private runningTaskForChat(msg: IncomingMessage, scope: string): Task | undefined {
    const running = this.tasks.tasks.filter((t) => t.status === 'running');
    if (!running.length) return undefined;
    const direct = running.filter((t) => {
      if (t.scopeId === scope) return true;
      // Topic groups isolate threads: only match other-scope tasks in the same thread.
      if (msg.threadId) return t.threadId === msg.threadId;
      return t.chatId === msg.chatId || t.replyChatId === msg.chatId;
    });
    return direct.sort((a, b) => b.id - a.id)[0];
  }

  /**
   * A running task in the same workspace + session (same chat/scope, or another chat
   * remembered to the same agent session). New messages in this lane are answered as
   * read-only Side questions instead of queueing behind the task. Different
   * workspaces/sessions keep the normal queue/concurrency behavior.
   */
  private runningTaskInSameSession(
    scope: string,
    workspacePath: string,
    agent: string,
  ): Task | undefined {
    const running = this.tasks.tasks.filter((t) => t.status === 'running');
    if (!running.length) return undefined;
    const remembered = this.tasks.getSessionId(scope, workspacePath, agent);
    const direct = running.filter((t) => {
      if (path.resolve(t.workspace) !== path.resolve(workspacePath) || t.agent !== agent) return false;
      if (t.scopeId === scope) return true;
      const taskSessionIds = [t.sessionId, t.resumedSessionId, t.resumeSessionId].filter(
        (id): id is string => typeof id === 'string' && !!id,
      );
      return Boolean(remembered && taskSessionIds.includes(remembered));
    });
    return direct.sort((a, b) => b.id - a.id)[0];
  }

  /**
   * Side question: answer the user's extra question while the chat's task keeps running.
   * Does not enqueue, interrupt or share the main task's session/process; the answer is
   * rendered into a separate card (acknowledged immediately, then patched when ready).
   */
  private async handleSideQuestion(msg: IncomingMessage, question: string, task: Task): Promise<void> {
    if (this.closing) return;
    const parent = this.tasks.getTask(task.id) ?? task;
    const recentSteps = Array.isArray(parent.steps) && parent.steps.length
      ? '\n\n**最近步骤**：\n' +
        parent.steps
          .slice(-4)
          .map((step) => `- ${truncate(this.rewriteMobile(step).replace(/\s+/g, ' ').trim(), 180)}`)
          .join('\n')
      : '';
    const progress = parent.progress
      ? `\n\n**当前进度**：${truncate(this.rewriteMobile(parent.progress), 300)}${recentSteps}`
      : recentSteps;
    const sessionTitle = this.sessionTitleForTask(parent);
    const ackCard = textCard(
      `💬 Side question · 任务 #${parent.id} 继续运行`,
      `主任务 #${parent.id} 仍在运行，不会被这条消息打断；正在只读回答…\n\n` +
        `**会话**：${sessionModeLabel(parent)}\n\n` +
        `**任务概述**：${taskOverview(parent.prompt, 200)}\n\n**问题**：${truncate(question, 500)}${progress}`,
      'blue',
      sessionTitle,
    );
    const ackMessageId = await this.reply(msg, ackCard);
    void (async () => {
      let result: { ok: boolean; text: string; error?: string };
      try {
        result = await this.tasks.runSideQuestion(parent, question);
      } catch (error) {
        result = { ok: false, text: '', error: error instanceof Error ? error.message : String(error) };
      }
      if (this.closing) return;
      const latest = this.tasks.getTask(parent.id);
      const stateLine =
        latest?.status === 'running'
          ? `主任务 #${parent.id} 仍在运行。`
          : `主任务 #${parent.id} 当前状态：${latest?.status ?? '已结束'}。`;
      const latestProgress = latest?.progress
        ? `\n\n**当前进度**：${truncate(this.rewriteMobile(latest.progress), 300)}`
        : '';
      const overviewLine = `**会话**：${sessionModeLabel(parent)}\n\n**任务概述**：${taskOverview(parent.prompt, 200)}\n\n${stateLine}${latestProgress}\n\n`;
      const body = result.ok
        ? `${overviewLine}**Side question 回答**：\n${truncate(
            this.rewriteMobile(result.text.trim()),
            3500,
          )}`
        : `${overviewLine}**Side question 失败**：${truncate(
            this.rewriteMobile((result.error || result.text || '未知错误').trim()),
            1200,
          )}`;
      const finalCard = textCard(
        result.ok ? `💬 Side question 回答 · 任务 #${parent.id}` : `⚠️ Side question 失败 · 任务 #${parent.id}`,
        body,
        result.ok ? 'green' : 'orange',
        sessionTitle,
      );
      const transport = this.transport;
      if (!transport || !this.isOnline()) return;
      if (ackMessageId) {
        try {
          await transport.patchCard(ackMessageId, finalCard);
          return;
        } catch (error) {
          this.log(`更新 Side question 卡片失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      try {
        await transport.sendCard({ receiveId: msg.chatId, receiveIdType: 'chat_id' }, finalCard);
      } catch (error) {
        this.log(`发送 Side question 回答失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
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
    const quotedTask = this.taskForQuotedMessage(normalized.quotedMessageId);
    const quotedContext = quotedTask ? undefined : this.quotedContextForMessage(normalized.quotedMessageId);
    if (quotedContext) {
      this.redirectQuotedContextIfSwitched(quotedContext);
      this.fixQuotedContextSource(quotedContext);
    }
    if (normalized.chatType !== 'p2p') {
      if (!settings.allowGroupChats) return;
      // Quoting a task / terminal-session message is an explicit directed action, allowed without @mention.
      if (settings.requireMentionInGroup !== false && !normalized.mentionedBot && !quotedTask && !quotedContext) return;
      this.autoSubscribeGroup(normalized);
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
          !quotedTask &&
          !quotedContext &&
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
      await this.handleText(normalized, text, quotedTask, quotedContext);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`处理飞书消息出错：${message}`);
      await this.reply(normalized, textCard('❌ 处理失败', truncate(message, 1500), 'red'));
    }
  }

  private async handleText(
    msg: IncomingMessage,
    text: string,
    quotedTask?: Task,
    quotedContext?: QuotedContext,
  ): Promise<void> {
    const scope = this.scopeOf(msg);
    const sideQuestion = this.sideQuestionFromText(text);
    if (sideQuestion) {
      if (quotedTask) {
        const mismatch = this.workspaceMismatch(msg, quotedTask.workspace, quotedTask.workspaceKey);
        if (mismatch) {
          await this.replyWorkspaceMismatch(msg, quotedTask.workspace, mismatch);
          return;
        }
      }
      if (!sideQuestion.question) {
        await this.reply(
          msg,
          textCard(
            '💬 Side question 用法',
            '写 `/btw <问题>` 或 `btw <问题>` 可以在任务继续运行时只读提问；同一工作区/同一会话有任务运行时，简单提问和进度/状态询问会自动走 Side question，需要修改任务/文件的消息会作为正常任务排队执行；不同工作区/会话仍按正常任务排队或并行。',
            'blue',
          ),
        );
        return;
      }
      const target = quotedTask
        ? quotedTask.status === 'running'
          ? quotedTask
          : undefined
        : this.runningTaskForChat(msg, scope);
      if (!target) {
        await this.reply(
          msg,
          textCard(
            '💬 没有运行中的任务',
            quotedTask
              ? `任务 #${quotedTask.id} 当前状态是 **${quotedTask.status}**，该工作区/会话当前没有运行中的任务；引用它直接发消息会作为新的后续任务执行。`
              : '当前聊天没有运行中的任务；直接发消息即可派发任务，任务运行中发消息会自动按 Side question 只读回答。',
            'orange',
          ),
        );
        return;
      }
      await this.handleSideQuestion(msg, sideQuestion.question, target);
      return;
    }
    if (text.startsWith('/')) {
      await this.handleCommand(msg, text, quotedTask, quotedContext);
      return;
    }
    if (quotedTask) {
      const mismatch = this.workspaceMismatch(msg, quotedTask.workspace, quotedTask.workspaceKey);
      if (mismatch) {
        await this.replyWorkspaceMismatch(msg, quotedTask.workspace, mismatch);
        return;
      }
      const natural = normalizeVoiceCommand(text);
      const controlCommands = ['/stop', '/retry', '/log', '/status', '/new'];
      if (
        natural !== text &&
        controlCommands.some((c) => natural === c || natural.startsWith(`${c} `))
      ) {
        await this.handleCommand(msg, natural, quotedTask);
        return;
      }
      // Quoting a task card while a task is running in the same workspace/session:
      // simple read-only questions become Side questions, but messages that ask to
      // change the task/files still queue as a normal follow-up task.
      const quotedFresh = this.tasks.getTask(quotedTask.id) ?? quotedTask;
      const runningForQuote =
        quotedFresh.status === 'running'
          ? quotedFresh
          : (this.runningTaskInSameSession(
              quotedFresh.scopeId || quotedFresh.chatId || scope,
              quotedFresh.workspace,
              quotedFresh.agent,
            ) ?? this.runningTaskInSameSession(scope, quotedFresh.workspace, quotedFresh.agent));
      if (runningForQuote && this.isSimpleSideQuestion(text)) {
        await this.handleSideQuestion(msg, text, runningForQuote);
        return;
      }
      const followup = this.enqueueQuotedFollowup(quotedTask, text, msg);
      await this.notifyQuotedRouting(quotedTask, followup, msg);
      return;
    }
    if (quotedContext) {
      const mismatch = this.workspaceMismatch(msg, quotedContext.workspace);
      if (mismatch) {
        await this.replyWorkspaceMismatch(msg, quotedContext.workspace, mismatch);
        return;
      }
      const natural = normalizeVoiceCommand(text);
      const controlCommands = ['/stop', '/retry', '/log', '/status', '/new'];
      if (
        natural !== text &&
        controlCommands.some((c) => natural === c || natural.startsWith(`${c} `))
      ) {
        await this.handleCommand(msg, natural, undefined, quotedContext);
        return;
      }
      if (await this.tryDeliverQuotedContextToVsCodeChat(quotedContext, text, msg)) return;
      this.enqueueQuotedContextFollowup(quotedContext, text, msg);
      return;
    }
    // Natural-language switches typed in chat ("切到 codex", "切换到 xxx 工作区").
    const natural = normalizeVoiceCommand(text);
    if (natural !== text && natural.startsWith('/')) {
      const wsMatch = /^\/ws\s+(.+)$/i.exec(natural);
      if (wsMatch) {
        const target = this.findWorkspaceByInput(wsMatch[1]);
        if (target) {
          this.setChatWorkspace(scope, this.workspaceKey(target));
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
    // Bare names: send `codex` / `claude` / `antigravity` / `custom` or a workspace name to switch.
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
        this.setChatWorkspace(scope, this.workspaceKey(wsTarget));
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
    // Mid-task progress/status questions are answered as a read-only Side chat and
    // pushed back to Feishu (the running task keeps going). Other ordinary text joins
    // the normal task queue; `/btw` always forces a Side question.
    if (this.isProgressQuestion(text)) {
      const running = this.runningTaskForChat(msg, scope);
      if (running) {
        await this.handleSideQuestion(msg, text, running);
        return;
      }
    }
    // Ordinary text while a task is running (or queued) joins the normal task queue
    // for this chat/session.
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
    const agent = this.currentAgent(scope);
    // Normal messages reuse the remembered workspace session; if that session was
    // auto-switched after a context overflow, follow the alias to its live successor
    // instead of resuming the blocked old transcript.
    this.refreshWorkspaceSessionAlias(scope, workspace.path, agent);
    // Same workspace + same session with a task already running: simple questions
    // become read-only Side questions; change requests still queue as normal tasks.
    const runningSameSession = this.runningTaskInSameSession(scope, workspace.path, agent);
    if (runningSameSession && this.isSimpleSideQuestion(text)) {
      await this.handleSideQuestion(msg, text, runningSameSession);
      return;
    }
    this.tasks.enqueue({
      prompt: text,
      workspacePath: workspace.path,
      workspaceKey: this.workspaceKey(workspace),
      agent,
      source: 'feishu',
      chatId: msg.chatId,
      scopeId: scope,
      threadId: msg.threadId,
      sourceMessageId: msg.messageId,
      replyChatId: msg.chatId,
      senderOpenId: msg.senderOpenId,
    });
  }

  private async handleCommand(
    msg: IncomingMessage,
    text: string,
    quotedTask?: Task,
    quotedContext?: QuotedContext,
  ): Promise<void> {
    const settings = this.opts.getSettings();
    const parts = text.split(/\s+/);
    const rawCmd = parts[0] ?? '';
    const cmd = rawCmd.toLowerCase().replace(/@.*$/, '');
    const arg = parts.slice(1).join(' ').trim();
    const scope = this.scopeOf(msg);
    const quoted = quotedTask ? (this.tasks.getTask(quotedTask.id) ?? quotedTask) : undefined;
    const ctx = quoted ? undefined : quotedContext;
    const externalHint = (action: string) =>
      textCard(
        `ℹ️ 不能${action}终端/聊天通知`,
        `你引用的是 Claude Code / Codex 完成通知（不是飞书桥托管的任务），无法直接${action}。\n` +
          '直接引用它发一句话，就会按这个会话的工作区、Agent、会话 ID 继续执行并同步进度；' +
          '也可以引用后发 `/status` 查看上下文。',
        'orange',
      );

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
      '/诊断': '/doctor',
      '/差异': '/diff',
      '/变更': '/diff',
      '/额度': '/quota',
      '/余量': '/quota',
      '/用量': '/quota',
      '/quota': '/quota',
    };
    const normalizedCmd = aliases[cmd] ?? cmd;

    // Cross-workspace quoted interactions are not allowed: switch this chat's /ws first.
    const taskScopedCmds = ['/stop', '/retry', '/log', '/status', '/new'];
    if (taskScopedCmds.includes(normalizedCmd) && !arg && (quoted || ctx)) {
      const targetWorkspace = quoted ? quoted.workspace : ctx!.workspace;
      const mismatch = quoted
        ? this.workspaceMismatch(msg, quoted.workspace, quoted.workspaceKey)
        : this.workspaceMismatch(msg, ctx!.workspace);
      if (mismatch) {
        await this.replyWorkspaceMismatch(msg, targetWorkspace, mismatch);
        return;
      }
    }

    switch (normalizedCmd) {
      case '/help':
        await this.reply(msg, helpCard());
        return;
      case '/doctor': {
        const report = this.buildDoctorReport();
        await this.reply(msg, textCard('🩺 飞书桥自检', report.text, report.ok ? 'green' : 'orange'));
        return;
      }
      case '/diff': {
        let task: Task | undefined;
        if (arg) {
          const id = Number(arg.replace(/^#/, ''));
          task = Number.isInteger(id) ? this.tasks.getTask(id) : undefined;
          if (!task) {
            await this.reply(msg, textCard('❌ 找不到任务', `没有编号为 \`${arg}\` 的任务。`, 'orange'));
            return;
          }
        } else if (quoted) {
          task = quoted;
        } else {
          task = this.tasks.latestTask();
        }
        if (!task) {
          await this.reply(msg, textCard('📝 工作区变更', '还没有任务。', 'grey'));
          return;
        }
        const summary = this.workspaceDiffSummary(task.workspace);
        await this.reply(
          msg,
          textCard(
            `📝 工作区变更 · 任务 #${task.id}`,
            `**工作区**：${task.workspaceName}（\`${task.workspace}\`）\n\n${summary}`,
            'blue',
          ),
        );
        return;
      }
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
        if (quoted) {
          await this.reply(msg, this.renderTaskCard(quoted, { maxResultChars: settings.maxResultChars }));
          return;
        }
        if (ctx) {
          const ws = this.opts.getWorkspaces().find((w) => w.path === ctx.workspace)?.name ?? path.basename(ctx.workspace);
          await this.reply(
            msg,
            textCard(
              '🔎 引用上下文',
              `**类型**：${ctx.source === 'vscode' ? 'VS Code 聊天' : ctx.source === 'terminal' ? '终端会话' : '外部会话'} 的完成通知\n` +
                `**工作区**：**${ws}**（\`${ctx.workspace}\`）\n` +
                `**Agent**：\`${ctx.agent}\`\n` +
                `**会话**：${ctx.sessionId ? `\`${ctx.sessionId}\`（♻️ 续接会话，不新建）` : '（无）'}\n` +
                `**任务概述**：${taskOverview(ctx.taskSummary || ctx.title || '（未知）', 300)}\n\n` +
                '引用这张卡片发文字即可续接该会话；`/new` 可清除会话记忆。',
              'blue',
              this.sessionTitleFor(ctx.sessionId, ctx.workspace, ctx.agent),
            ),
          );
          return;
        }
        await this.reply(msg, statusCard(this.statusCardInfo(scope)));
        return;
      }
      case '/quota': {
        await this.reply(msg, await this.buildQuotaCard());
        return;
      }
      case '/new': {
        if (ctx) {
          const cleared = this.clearQuotedContextSession(ctx);
          await this.reply(
            msg,
            textCard(
              '🆕 已开启新会话',
              cleared
                ? '已清除该终端/聊天上下文记住的会话；之后引用它发消息会开新会话（原终端/聊天不受影响）。'
                : '该上下文本来就没有记住的会话；之后引用它发消息会开新会话。',
              'green',
            ),
          );
          return;
        }
        if (quoted) {
          const quotedScope = quoted.scopeId || quoted.chatId || `quoted:${quoted.id}`;
          const removed = this.tasks.clearSessions(quotedScope, quoted.workspace);
          const wsName = this.opts.getWorkspaces().find((w) => w.path === quoted.workspace)?.name ?? path.basename(quoted.workspace);
          await this.reply(
            msg,
            textCard(
              '🆕 已开启新会话',
              removed
                ? `已清除任务 #${quoted.id} 对应上下文（${wsName} · ${quoted.agent}）的会话记忆，下个任务会从全新的对话开始。`
                : `任务 #${quoted.id} 对应的 ${wsName} · ${quoted.agent} 本来就没有历史会话，下个任务会新建会话。`,
              'green',
            ),
          );
          return;
        }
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
        const has = this.chatNotificationsEnabled(msg.chatId);
        if (!sub || sub === 'list' || sub === 'status') {
          const targets = this.notificationTargets();
          const lines = targets.length
            ? targets
                .map((t, i) => {
                  const bound = t.receiveIdType === 'chat_id' ? this.workspacePathForChatBinding(t.receiveId) : undefined;
                  const boundName = bound ? this.workspaceDisplayName(bound) : '';
                  const mark = t.receiveIdType === 'chat_id' && t.receiveId === msg.chatId ? '（本群）' : '';
                  return `${i + 1}. ${targetLabel(t)}${boundName ? `（仅 ${boundName} 工作区）` : ''}${mark}`;
                })
                .join('\n')
            : '（未设置）';
          await this.reply(
            msg,
            textCard(
              '🔔 通知目标',
              `每个开启通知的群只接收它当前 \`/ws\` 工作区的所有 Agent / 任务（含其他聊天、VS Code、CLI）和提醒：\n${lines}\n\n本群：${has ? '已开启 ✅' : '未开启'}（当前工作区：${this.workspaceDisplayName(this.resolveChatWorkspace(scope)?.path ?? '')}）\n` +
                `${targets.some((t) => t.receiveIdType === 'chat_id') ? '私聊副本：已关闭（有群通知目标时不再单独私聊发你一份）' : '目前没有群目标，提醒会发到你的私聊'}\n\n` +
                '群聊通知默认开启（绑定各自 \`/ws\` 工作区）；\`/notify off\` 可关闭本群并记住，\`/notify on\` 恢复。',
              'blue',
            ),
          );
          return;
        }
        if (sub === 'on' || sub === 'here' || sub === 'add') {
          if (this.notifyDisabled.delete(msg.chatId)) this.saveNotifyDisabled();
          // Lock this group to its current /ws workspace (default first workspace if never switched).
          if (!this.chatWorkspace.has(msg.chatId)) {
            const current = this.resolveChatWorkspace(scope);
            if (current) this.setChatWorkspace(msg.chatId, this.workspaceKey(current));
          }
          const boundPath = this.workspacePathForChatBinding(msg.chatId);
          const boundName = boundPath ? this.workspaceDisplayName(boundPath) : '默认工作区';
          if (!this.extraNotifyTargets.some((t) => t.receiveIdType === 'chat_id' && t.receiveId === msg.chatId)) {
            this.extraNotifyTargets.push(target);
            this.saveExtraTargets();
          }
          await this.reply(
            msg,
            textCard(
              '✅ 已开启本群通知',
              `本群绑定工作区 **${boundName}**：只推送 **${boundName}** 工作区里**所有 Agent（Claude / Codex / custom）的所有任务**状态更新和 \`feishu-bridge notify\` 提醒（含其他聊天、VS Code、终端 / CLI 发起的任务），不会再单独私聊发你一份。\n\n` +
                `只支持和 **${boundName}** 工作区相关的引用续聊 / 控制；想接收或交互另一个工作区，请先在本群发 \`/ws <工作区>\` 切换（通知范围会同步切换）。\n\n` +
                '引用本工作区的任务卡片发消息即可按该任务的 Agent / 会话继续并发回对应聊天；引用卡片发 `/stop`、`/retry`、`/log`、`/status` 可直接控制该任务。\n\n' +
                '群聊通知默认开启；发送 `/notify off` 可关闭本群通知（会记住，之后 `/notify on` 恢复）。',
              'green',
            ),
          );
          return;
        }
        if (sub === 'off' || sub === 'remove' || sub === 'stop') {
          this.notifyDisabled.add(msg.chatId);
          this.saveNotifyDisabled();
          const before = this.extraNotifyTargets.length;
          this.extraNotifyTargets = this.extraNotifyTargets.filter(
            (t) => !(t.receiveIdType === target.receiveIdType && t.receiveId === target.receiveId),
          );
          if (this.extraNotifyTargets.length !== before) this.saveExtraTargets();
          await this.reply(
            msg,
            textCard(
              '🔕 已关闭本群通知',
              `已关闭本群（\`${msg.chatId}\`）的通知；之后不会自动重新开启。发送 \`/notify on\` 可恢复（恢复当前 \`/ws\` 工作区的通知）。`,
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
        this.setChatWorkspace(scope, this.workspaceKey(target));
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
          await this.reply(msg, textCard('❌ 不支持的 Agent', '可选：`claude`、`codex`、`antigravity`、`custom`', 'orange'));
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
        if (ctx && !arg) {
          await this.reply(msg, externalHint('查看桥日志'));
          return;
        }
        let task: Task | undefined;
        if (arg) {
          const id = Number(arg.replace(/^#/, ''));
          task = Number.isInteger(id) ? this.tasks.getTask(id) : undefined;
          if (!task) {
            await this.reply(msg, textCard('❌ 找不到任务', `没有编号为 \`${arg}\` 的任务。`, 'orange'));
            return;
          }
        } else if (quoted) {
          task = quoted;
        } else {
          task = this.tasks.latestTask();
          if (!task) {
            await this.reply(msg, textCard('📜 任务日志', '还没有任务。', 'grey'));
            return;
          }
        }
        await this.replyTaskLog(msg, task);
        return;
      }
      case '/stop': {
        if (!arg && !quoted && ctx) {
          await this.reply(msg, externalHint('停止'));
          return;
        }
        if (arg || quoted) {
          const id = arg ? Number(arg.replace(/^#/, '')) : quoted!.id;
          if (!Number.isInteger(id)) {
            await this.reply(msg, textCard('❌ 用法错误', '用法：`/stop 任务号`', 'orange'));
            return;
          }
          const r = this.stopTask(id);
          const stopped = this.tasks.getTask(id);
          const stoppedTitle = stopped ? this.sessionTitleForTask(stopped) : undefined;
          const overview = stopped
            ? `\n\n**会话**：${sessionModeLabel(stopped)}\n\n**任务概述**：${taskOverview(stopped.prompt, 300)}`
            : '';
          if (!r.ok) {
            await this.reply(msg, textCard('⚠️ 无法停止', `${r.message}${overview}`, 'orange', stoppedTitle));
          } else {
            await this.reply(msg, textCard('⏹ 停止任务', `${r.message}${overview}`, 'grey', stoppedTitle));
          }
        } else {
          const activeBefore = this.tasks.tasks.filter((t) => t.status === 'running' || t.status === 'queued');
          const summary = this.tasks.stopAll();
          const overviews = activeBefore
            .map(
              (t) =>
                `- #${t.id}（会话 ${t.sessionId ? `\`${t.sessionId.slice(0, 8)}…\`` : '未定'}）${taskOverview(t.prompt, 150)}`,
            )
            .join('\n');
          await this.reply(
            msg,
            textCard('⏹ 停止全部任务', overviews ? `${summary}\n\n**任务概述**\n${overviews}` : summary, 'grey'),
          );
        }
        return;
      }
      case '/retry': {
        if (!arg && !quoted && ctx) {
          await this.reply(msg, externalHint('重试'));
          return;
        }
        if (!arg && quoted) {
          const retried = this.enqueueQuotedFollowup(quoted, quoted.prompt, msg);
          await this.notifyQuotedRouting(quoted, retried, msg);
          return;
        }
        if (!arg) {
          await this.reply(msg, textCard('❌ 用法错误', '用法：`/retry 任务号`（或引用任务消息发 `/retry`）', 'orange'));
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
          workspaceKey: old.workspaceKey ?? this.workspaceKeyForInput(old.workspace),
          agent: old.agent,
          source: 'feishu',
          chatId: msg.chatId,
          scopeId: scope,
          threadId: msg.threadId,
          sourceMessageId: msg.messageId,
          replyChatId: msg.chatId,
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
    if (act === 'ask') {
      const askId = String(value.askId ?? '').trim();
      if (!askId) return { toast: { type: 'error', content: '缺少选择编号' } };
      const result = this.answerAsk(
        askId,
        String(value.optionId ?? '').trim(),
        Number(value.index),
        action,
      );
      const card = result.record ? this.renderAskCard(result.record) : undefined;
      if (!result.ok) {
        return {
          toast: { type: 'warning', content: result.message ?? '无法选择' },
          ...(card ? { card: { type: 'raw' as const, data: card } } : {}),
        };
      }
      return {
        toast: { type: 'success', content: `已选择：${result.record!.selected!.label}` },
        card: { type: 'raw', data: card! },
      };
    }
    if (act === 'quota') {
      return {
        toast: { type: 'success', content: '已刷新额度' },
        card: { type: 'raw', data: await this.buildQuotaCard() },
      };
    }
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
        const targetKey = String(value.value ?? '');
        const target = this.workspaceByKey(targetKey);
        if (!target) return { toast: { type: 'error', content: '该工作区当前不可用（未打开或被移除）' } };
        this.setChatWorkspace(scope, this.workspaceKey(target));
        return {
          toast: {
            type: 'success',
            content: `已切换工作区：${target.name}${
              this.chatNotificationsEnabled(action.chatId) ? '（本群通知范围同步切到该工作区）' : '（本群未开启通知）'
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
          card: { type: 'raw', data: this.renderTaskCard(fresh, { maxResultChars }) },
        };
      }
      case 'retry': {
        try {
          const newTask = this.retryTask(task, action.operatorOpenId, action.messageId, action.chatId ?? task.chatId);
          return { toast: { type: 'success', content: `已重新提交为任务 #${newTask.id}` } };
        } catch (error) {
          return { toast: { type: 'error', content: `重试失败：${error instanceof Error ? error.message : String(error)}` } };
        }
      }
      case 'log': {
        const fresh = this.tasks.getTask(taskId) ?? task;
        const payload = this.buildLogPayload(fresh, this.tasks.getLog(fresh));
        if (payload.cards.length > 1 || payload.file) {
          void this.sendLogExtras(action, undefined, fresh, payload);
        }
        return { card: { type: 'raw', data: payload.cards[0] } };
      }
      case 'status': {
        const fresh = this.tasks.getTask(taskId) ?? task;
        return { card: { type: 'raw', data: this.renderTaskCard(fresh, { maxResultChars }) } };
      }
      default:
        return { toast: { type: 'warning', content: `未知操作：${act || '(空)'}` } };
    }
  }

  retryTask(old: Task, operatorOpenId?: string, sourceMessageId?: string, replyChatId?: string): Task {
    if (!old.workspace) throw new Error('原任务没有工作区信息');
    return this.tasks.enqueue({
      prompt: old.prompt,
      workspacePath: old.workspace,
      workspaceKey: old.workspaceKey ?? this.workspaceKeyForInput(old.workspace),
      agent: old.agent,
      source: old.source,
      chatId: old.chatId,
      scopeId: old.scopeId,
      threadId: old.threadId,
      sourceMessageId,
      replyChatId: replyChatId ?? old.replyChatId ?? old.chatId,
      senderOpenId: operatorOpenId ?? old.senderOpenId,
      sessionSource: old.sessionSource,
    });
  }

  // ---------------------------------------------------------------------------
  // Local API / CLI

  dispatchLocalTask(prompt: string, opts: { workspace?: string; agent?: string; source?: 'vscode' | 'cli' } = {}): Task {
    return this.tasks.enqueue({
      prompt,
      workspacePath: opts.workspace,
      workspaceKey: this.workspaceKeyForInput(opts.workspace),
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
      cardMessageId: task.cardMessageId,
      sessionMode: task.sessionMode,
      sessionId: task.sessionId,
      resumedSessionId: task.resumedSessionId,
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
    const pending = this.pendingDeliveries;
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
      // Count in-flight result/card/ask deliveries as "running" so an idle hot restart
      // (including an older extension host that only checks running/queued) cannot kill
      // the daemon mid-delivery and leave a finished task's card stuck at 运行中.
      counts: { ...counts, running: counts.running + pending, pending },
      apiPort: this.apiServer?.port ?? null,
      daemon: !!this.opts.daemon,
      canNotify: this.canNotify(),
      tasks: this.tasks.listTasks(10).map((t) => this.summarizeTask(t)),
    };
  }

  /** `git status --short` + `git diff --stat` snapshot for a workspace (used by /diff). */
  private workspaceDiffSummary(workspace: string): string {
    const run = (args: string[]) =>
      spawnSync('git', ['-C', workspace, ...args], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
    const status = run(['status', '--short']);
    const diff = run(['diff', '--stat', '--no-color']);
    const statusOut = status.error || status.status !== 0 ? '' : String(status.stdout ?? '').trim();
    const diffOut = diff.error || diff.status !== 0 ? '' : String(diff.stdout ?? '').trim();
    if (!statusOut && !diffOut) {
      if (status.error || diff.error || status.status !== 0) return '无法读取 git 状态（可能不是 git 仓库）。';
      return '工作区当前没有未提交的变更。';
    }
    const parts: string[] = [];
    if (diffOut) {
      parts.push(`**git diff --stat**：\n\`\`\`text\n${truncate(diffOut, 5000)}\n\`\`\``);
    }
    if (statusOut) {
      parts.push(`**git status --short**：\n\`\`\`text\n${truncate(statusOut, 2500)}\n\`\`\``);
    }
    return parts.join('\n\n');
  }

  /** Local self-check used by /doctor and GET /doctor. */
  buildDoctorReport(): { ok: boolean; text: string } {
    const settings = this.opts.getSettings();
    const workspaces = this.opts.getWorkspaces();
    const counts = this.tasks.counts();
    const ok = this.connState === 'connected' || this.connState === 'mock';
    const lines: string[] = [];
    lines.push(
      `**版本**：v${BRIDGE_VERSION} · **传输**：${this.transport?.kind ?? '无'} · **连接**：${this.connState}` +
        `${this.connDetail ? `（${this.connDetail}）` : ''}${this.connError ? ` · 错误：${this.connError}` : ''}`,
    );
    lines.push(`**本地 API**：${this.apiServer ? `http://127.0.0.1:${this.apiPortRunning}（token 已启用）` : '未启动'}`);
    lines.push(`**数据目录**：\`${this.homeDir}\``);
    lines.push(`**任务**：运行中 ${counts.running} · 排队 ${counts.queued} · 总计 ${this.tasks.tasks.length}`);
    lines.push(
      `**工作区**（${workspaces.length}）：${workspaces.map((w) => `${w.name}${w.virtual ? '（虚拟）' : ''}`).join('、') || '无'}`,
    );
    const groupTargets = this.notificationTargets().filter((t) => t.receiveIdType === 'chat_id');
    lines.push(`**通知群**：${groupTargets.length} 个${this.notifyDisabled.size ? `（已关闭 ${this.notifyDisabled.size}）` : ''}`);
    const agentLines = ['claude', 'codex', 'agy'].map((cmd) => {
      try {
        const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
        if (r.error || r.status !== 0) return `${cmd}: 未找到`;
        const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
        return `${cmd}: ${out.slice(0, 60) || '可用'}`;
      } catch {
        return `${cmd}: 未找到`;
      }
    });
    lines.push(`**Agent CLI**：${agentLines.join(' · ')}`);
    const failed = this.tasks.tasks.filter((t) => t.status === 'failed').slice(-3);
    if (failed.length) {
      lines.push(`**最近失败**：${failed.map((t) => `#${t.id} ${truncate(firstLine(t.error || '', 60), 60)}`).join('；')}`);
    }
    const logPath = path.join(this.homeDir, 'bridge.log');
    try {
      const stat = fs.statSync(logPath);
      lines.push(`**桥日志**：\`${logPath}\`（${(stat.size / 1024).toFixed(1)} KB）`);
    } catch {
      lines.push(`**桥日志**：\`${logPath}\`（暂无）`);
    }
    try {
      const seen = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'last-seen.json'), 'utf8'));
      const count = Array.isArray(seen?.recentIds) ? seen.recentIds.length : 0;
      lines.push(`**已记住消息**：${count} 条 · **通知轮次状态**：${this.notifyTurns.size} 条`);
    } catch {
      /* optional */
    }
    const pendingAsks = [...this.asks.values()].filter((a) => a.status === 'pending').length;
    lines.push(`**选择卡片**：待选择 ${pendingAsks} 个 · 累计记录 ${this.asks.size} 个`);
    lines.push(`**配置**：默认 Agent \`${settings.agent}\` · 并发 ${settings.maxConcurrentTasks} · maxResultChars ${settings.maxResultChars}`);
    return { ok, text: lines.join('\n') };
  }

  async handleApiRequest(method: string, pathname: string, body: any): Promise<{ status?: number; body?: unknown; contentType?: string }> {
    const settings = this.opts.getSettings();
    if (method === 'GET' && pathname === '/status') {
      return { body: this.getStatus() };
    }
    if (method === 'GET' && pathname === '/doctor') {
      const report = this.buildDoctorReport();
      return { body: { ok: report.ok, text: report.text, version: BRIDGE_VERSION } };
    }
    if (method === 'POST' && pathname === '/admin/settings') {
      if (!this.opts.onSettingsUpdate) {
        throw new ApiError(400, '当前不是 daemon 模式，不支持更新执行核心设置');
      }
      if (!body || typeof body !== 'object') throw new ApiError(400, '设置必须是 JSON 对象');
      await this.opts.onSettingsUpdate(body);
      return { body: { ok: true, status: this.getStatus() } };
    }
    if (method === 'POST' && pathname === '/admin/restart-transport') {
      await this.restartTransport();
      return {
        body: {
          ok: true,
          connection: { state: this.connState, detail: this.connDetail || undefined, error: this.connError || undefined },
        },
      };
    }
    if (method === 'POST' && pathname === '/notify') {
      const title = String(body?.title ?? '').trim();
      const text = typeof body?.body === 'string' ? body.body : '';
      if (!title && !text) throw new ApiError(400, '需要 title 或 body');
      const level = ['info', 'success', 'error', 'warning'].includes(body?.level) ? body.level : 'info';
      const workspace = typeof body?.workspace === 'string' ? body.workspace : undefined;
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : undefined;
      const agent = typeof body?.agent === 'string' ? body.agent : undefined;
      const source = typeof body?.source === 'string' ? body.source : undefined;
      const taskSummary = typeof body?.taskSummary === 'string' ? body.taskSummary : undefined;
      const turnKey = typeof body?.turnKey === 'string' ? body.turnKey : undefined;
      const result = await this.notify({
        title: title || '来自 VS Code 的通知',
        body: text,
        level,
        workspace,
        sessionId,
        agent,
        source,
        taskSummary,
        turnKey,
      });
      return { body: result };
    }
    if (method === 'POST' && pathname === '/ask') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ApiError(400, '请求体必须是 JSON 对象');
      }
      const result = await this.ask(body as AskInput);
      return { body: result };
    }
    if (method === 'GET' && pathname === '/asks') {
      const asks = [...this.asks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 50)
        .map((ask) => this.summarizeAsk(ask));
      return { body: { ok: true, asks } };
    }
    const askMatch = /^\/ask\/([^/]+)(?:\/(cancel))?$/.exec(pathname);
    if (askMatch) {
      const askId = decodeURIComponent(askMatch[1]);
      const sub = askMatch[2] ?? '';
      if (!sub && method === 'GET') {
        const ask = this.asks.get(askId);
        if (!ask) throw new ApiError(404, `找不到选择 ${askId}`);
        return { body: { ok: true, ask: this.summarizeAsk(ask) } };
      }
      if (sub === 'cancel' && method === 'POST') {
        const result = this.cancelAsk(askId);
        if (!result.ok) throw new ApiError(404, result.message || `找不到选择 ${askId}`);
        return { body: { ok: true, ask: result.ask, message: result.message } };
      }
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
        return { body: this.tasks.getLog(task), contentType: 'text/plain; charset=utf-8' };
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
