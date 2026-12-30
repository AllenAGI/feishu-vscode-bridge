import * as lark from '@larksuiteoapi/node-sdk';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AskUrgentKind,
  CardAction,
  CardActionResponse,
  ConnectionState,
  IncomingMessage,
  SendTarget,
  Transport,
} from './types.ts';
import { safeJsonParse } from './util.ts';

export interface OpenApiTransportOptions {
  appId: string;
  appSecret: string;
  domain?: 'feishu' | 'lark';
  log: (line: string) => void;
  onStateChange?: (state: ConnectionState, detail?: string, error?: string) => void;
  /** File where the last processed message time + recent message ids are persisted for catch-up. */
  catchUpFile?: string;
  /** Maximum lookback window for missed-message catch-up (default 1800s). */
  catchUpMaxSeconds?: number;
  /** Extra chat ids (e.g. p2p chats) to include when catching up missed messages. */
  getCatchUpChatIds?: () => string[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 32-char hex idempotency key for Feishu message create/reply dedup. */
export function newMessageUuid(): string {
  return crypto.randomBytes(16).toString('hex');
}

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const RETRYABLE_FEISHU_CODES = new Set([99991400, 99991403]);
const RETRYABLE_MESSAGE_RE =
  /(timeout|timed out|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|service unavailable|bad gateway|gateway timeout|status code 5\d\d)/i;

/** Transient errors worth retrying: network failures, timeouts, 429/5xx, Feishu rate-limit codes. */
export function isRetryableApiError(error: unknown): boolean {
  if (!error) return false;
  const err = error as any;
  if (typeof err.code === 'string' && RETRYABLE_NETWORK_CODES.has(err.code)) return true;
  if (typeof err.code === 'number' && RETRYABLE_FEISHU_CODES.has(err.code)) return true;
  const status = Number(err.response?.status ?? err.status ?? err.statusCode ?? 0);
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
  const message = typeof err.message === 'string' ? err.message : String(error);
  if (RETRYABLE_MESSAGE_RE.test(message)) return true;
  const codeMatch = /code\s+(\d+)/i.exec(message);
  if (codeMatch && RETRYABLE_FEISHU_CODES.has(Number(codeMatch[1]))) return true;
  return false;
}

/** Run an API call with bounded exponential-ish backoff; non-retryable errors are thrown immediately. */
export async function runWithRetry<T>(
  label: string,
  fn: (attempt: number) => Promise<T>,
  opts: { delaysMs?: number[]; log?: (line: string) => void } = {},
): Promise<T> {
  const delays = opts.delaysMs ?? [600, 1800];
  const attempts = delays.length + 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableApiError(error)) throw error;
      const delay = delays[attempt - 1] ?? 1800;
      opts.log?.(`${label}失败，${delay}ms 后重试（${attempt + 1}/${attempts}）：${describeError(error)}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export const CATCHUP_MAX_WINDOW_MS = 30 * 60 * 1000;
/** Local clock may lag behind Feishu servers; allow future-dated messages/end_time within this slack. */
const CATCHUP_FUTURE_SLACK_MS = 120 * 1000;
const CATCHUP_SUPPORTED_TYPES = new Set(['text', 'post', 'audio']);

export interface CatchUpStats {
  chats: number;
  delivered: number;
  skipped: number;
  failed: boolean;
}

/**
 * Convert one item from `im.message.list` into the event payload shape used by
 * `handleIncomingEvent`. Returns null for bot/other-sender messages, deleted
 * messages, and message types the bridge does not act on.
 */
export function messageListItemToEvent(item: any, chatType: string): any | null {
  if (!item || item.deleted) return null;
  const sender = item.sender;
  if (!sender || sender.sender_type !== 'user') return null;
  if (sender.id_type && sender.id_type !== 'open_id') return null;
  if (!sender.id) return null;
  if (!CATCHUP_SUPPORTED_TYPES.has(String(item.msg_type ?? ''))) return null;
  if (!item.message_id || !item.chat_id) return null;
  const message = {
    message_id: String(item.message_id),
    chat_id: String(item.chat_id),
    chat_type: chatType,
    message_type: String(item.msg_type),
    content: String(item.body?.content ?? '{}'),
    mentions: Array.isArray(item.mentions) ? item.mentions : [],
    parent_id: item.parent_id,
    root_id: item.root_id,
    thread_id: item.thread_id,
    create_time: item.create_time,
  };
  return {
    message,
    sender: { sender_type: 'user', sender_id: { open_id: String(sender.id) } },
  };
}

export interface CatchUpDeps {
  /** `client.im` (chat.list / chat.get / message.list) — injectable for tests. */
  im: any;
  /** Earliest message time to replay (ms epoch). */
  sinceMs: number;
  /** Current time (ms epoch). */
  nowMs: number;
  maxWindowMs?: number;
  /** Extra chat ids not returned by chat.list (notably p2p chats). */
  knownChatIds?: string[];
  /** Message ids already processed (recent ring persisted by the transport). */
  ignoreMessageIds?: Set<string>;
  log?: (line: string) => void;
  onEvent: (data: any) => void | Promise<void>;
}

/** Fetch messages sent while the long connection was down and replay them via onEvent. */
export async function catchUpMissedMessages(deps: CatchUpDeps): Promise<CatchUpStats> {
  const stats: CatchUpStats = { chats: 0, delivered: 0, skipped: 0, failed: false };
  const { im, log } = deps;
  const maxWindowMs = deps.maxWindowMs ?? CATCHUP_MAX_WINDOW_MS;
  const fromMs = Math.max(deps.sinceMs, deps.nowMs - maxWindowMs);
  const startSec = String(Math.max(0, Math.floor(fromMs / 1000)));
  const endSec = String(Math.floor((deps.nowMs + CATCHUP_FUTURE_SLACK_MS) / 1000));
  const chatTypes = new Map<string, string>();

  // 1) Groups the bot is in (chat.list does not include p2p chats).
  try {
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const resp: any = await im.chat.list({
        params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      });
      for (const item of resp?.data?.items ?? []) {
        if (!item?.chat_id) continue;
        chatTypes.set(String(item.chat_id), item.chat_mode === 'p2p' ? 'p2p' : 'group');
      }
      if (!resp?.data?.has_more || !resp?.data?.page_token) break;
      pageToken = String(resp.data.page_token);
    }
  } catch (error) {
    stats.failed = true;
    log?.(`补拉消息：获取群列表失败：${describeError(error)}`);
  }

  // 2) Known chats from bridge state (covers p2p chats and groups the bot list misses).
  for (const raw of deps.knownChatIds ?? []) {
    const chatId = String(raw ?? '').trim();
    if (!chatId || chatTypes.has(chatId)) continue;
    chatTypes.set(chatId, '');
  }
  for (const [chatId, knownType] of [...chatTypes.entries()]) {
    if (knownType) continue;
    try {
      const resp: any = await im.chat.get({ path: { chat_id: chatId } });
      const mode = resp?.data?.chat_mode ?? resp?.data?.chat?.chat_mode ?? '';
      chatTypes.set(chatId, mode === 'p2p' ? 'p2p' : 'group');
    } catch (error) {
      stats.failed = true;
      log?.(`补拉消息：查询会话 ${chatId} 类型失败：${describeError(error)}`);
      chatTypes.delete(chatId);
    }
  }

  // 3) Per chat, page through history since fromMs.
  const seenIds = new Set<string>();
  for (const [chatId, chatType] of chatTypes) {
    stats.chats += 1;
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < 10; page += 1) {
        const resp: any = await im.message.list({
          params: {
            container_id_type: 'chat',
            container_id: chatId,
            start_time: startSec,
            end_time: endSec,
            sort_type: 'ByCreateTimeAsc',
            page_size: 50,
            user_id_type: 'open_id',
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
        for (const item of resp?.data?.items ?? []) {
          const id = String(item?.message_id ?? '');
          if (!id || seenIds.has(id) || deps.ignoreMessageIds?.has(id)) continue;
          seenIds.add(id);
          const created = Number(item?.create_time ?? NaN);
          const createdMs = Number.isFinite(created) && created > 0 ? (created < 1e12 ? created * 1000 : created) : undefined;
          if (createdMs !== undefined && (createdMs < fromMs - 1000 || createdMs > deps.nowMs + CATCHUP_FUTURE_SLACK_MS)) continue;
          const event = messageListItemToEvent(item, chatType);
          if (!event) {
            stats.skipped += 1;
            continue;
          }
          await deps.onEvent(event);
          stats.delivered += 1;
        }
        if (!resp?.data?.has_more || !resp?.data?.page_token) break;
        pageToken = String(resp.data.page_token);
      }
    } catch (error) {
      stats.failed = true;
      log?.(`补拉消息：读取会话 ${chatId} 历史失败：${describeError(error)}`);
    }
  }
  return stats;
}

function apiBase(domain: 'feishu' | 'lark' | undefined): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

/** Checks App ID / App Secret and returns the bot name when credentials are valid. */
export async function verifyCredentials(opts: {
  appId: string;
  appSecret: string;
  domain?: 'feishu' | 'lark';
}): Promise<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }> {
  const base = apiBase(opts.domain);
  try {
    const tokenResp = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: opts.appId, app_secret: opts.appSecret }),
      signal: AbortSignal.timeout(15000),
    });
    const tokenJson = (await tokenResp.json()) as any;
    if (!tokenResp.ok || tokenJson?.code !== 0 || !tokenJson?.tenant_access_token) {
      const msg = tokenJson?.msg || `HTTP ${tokenResp.status}`;
      return { ok: false, error: `获取 tenant_access_token 失败：${msg}（code ${tokenJson?.code ?? '?'}）` };
    }
    const token = tokenJson.tenant_access_token as string;
    let botName = '';
    let botOpenId = '';
    try {
      const botResp = await fetch(`${base}/open-apis/bot/v3/info`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      const botJson = (await botResp.json()) as any;
      if (botJson?.code === 0 && botJson?.bot) {
        botName = String(botJson.bot.app_name ?? '');
        botOpenId = String(botJson.bot.open_id ?? '');
      }
    } catch {
      /* bot info is best-effort */
    }
    return { ok: true, botName, botOpenId };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `网络请求失败：${msg}` };
  }
}

export function extractMessageText(message: any): { text: string; mentionCount: number } {
  const type = message?.message_type;
  const content = safeJsonParse<any>(message?.content) ?? {};
  let text = '';
  if (type === 'text') {
    text = typeof content.text === 'string' ? content.text : '';
  } else if (type === 'post') {
    const post = content.zh_cn ?? content.en_us ?? content.ja_jp ?? content;
    const lines: string[] = [];
    if (post?.title) lines.push(String(post.title));
    if (Array.isArray(post?.content)) {
      for (const para of post.content) {
        if (!Array.isArray(para)) continue;
        const parts = para.map((n: any) => {
          if (!n || typeof n !== 'object') return '';
          if (n.tag === 'text') return String(n.text ?? '');
          if (n.tag === 'a') return `${n.text ?? ''} ${n.href ?? ''}`;
          if (n.tag === 'at') return '';
          return String(n.text ?? '');
        });
        lines.push(parts.join(''));
      }
    }
    text = lines.join('\n');
  }
  const mentions = Array.isArray(message?.mentions) ? message.mentions : [];
  for (const m of mentions) {
    if (typeof m?.key === 'string' && m.key) text = text.split(m.key).join('');
  }
  text = text.replace(/@_user_\d+/g, '').replace(/\s+/g, ' ').trim();
  return { text, mentionCount: mentions.length };
}

export class OpenApiTransport implements Transport {
  readonly kind = 'openapi' as const;
  private opts: OpenApiTransportOptions;
  private client: lark.Client;
  private ws: lark.WSClient | null = null;
  private messageHandler?: (msg: IncomingMessage) => void | Promise<void>;
  private actionHandler?: (action: CardAction) => Promise<CardActionResponse>;
  private state: ConnectionState = 'connecting';
  private detail = '';
  private error = '';
  private stopped = false;
  private connected = false;
  private watchdog: NodeJS.Timeout | null = null;
  private dispatcher: lark.EventDispatcher | null = null;
  private lastSeenMs = 0;
  private hasPersistedSeen = false;
  private resumeBaselineMs = 0;
  private firstReady = true;
  private catchingUp = false;
  private recentIds: string[] = [];
  private recentIdSet = new Set<string>();

  private static readonly REQUEST_TIMEOUT_MS = 12000;
  private static readonly SEND_RETRY_DELAYS_MS = [600, 1800];
  private static readonly RECONNECT_WATCHDOG_MS = 20000;
  private static readonly RECENT_ID_LIMIT = 1000;

  private static httpWithTimeout(): lark.HttpInstance {
    const base = lark.defaultHttpInstance;
    const withTimeout = <T extends Record<string, any> | undefined>(opts?: T): any => ({
      ...(opts ?? {}),
      timeout: (opts as { timeout?: number } | undefined)?.timeout ?? OpenApiTransport.REQUEST_TIMEOUT_MS,
    });
    return {
      request: (opts) => base.request(withTimeout(opts)),
      get: (url, opts) => base.get(url, withTimeout(opts)),
      delete: (url, opts) => base.delete(url, withTimeout(opts)),
      head: (url, opts) => base.head(url, withTimeout(opts)),
      options: (url, opts) => base.options(url, withTimeout(opts)),
      post: (url, data, opts) => base.post(url, data, withTimeout(opts)),
      put: (url, data, opts) => base.put(url, data, withTimeout(opts)),
      patch: (url, data, opts) => base.patch(url, data, withTimeout(opts)),
    } as lark.HttpInstance;
  }

  private async timedApi<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      const result = await fn();
      const elapsed = Date.now() - started;
      if (elapsed >= 4000) this.opts.log(`${label}耗时 ${(elapsed / 1000).toFixed(1)}s`);
      return result;
    } catch (error) {
      this.opts.log(`${label}失败（${Date.now() - started}ms）：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  constructor(opts: OpenApiTransportOptions) {
    this.opts = opts;
    this.loadPersistedSeen();
    const logger = {
      error: (...args: unknown[]) => this.opts.log(`[lark:error] ${args.map((a) => String(a)).join(' ')}`),
      warn: (...args: unknown[]) => this.opts.log(`[lark:warn] ${args.map((a) => String(a)).join(' ')}`),
      info: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
    };
    const domain = opts.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
    this.client = new lark.Client({
      appId: opts.appId,
      appSecret: opts.appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.error,
      logger,
      appType: lark.AppType.SelfBuild,
      httpInstance: OpenApiTransport.httpWithTimeout(),
    });
  }

  private setState(state: ConnectionState, detail = '', error = ''): void {
    this.state = state;
    this.detail = detail;
    this.error = error;
    try {
      this.opts.onStateChange?.(state, detail || undefined, error || undefined);
    } catch {
      /* ignore */
    }
  }

  getState(): { state: ConnectionState; error?: string; detail?: string } {
    return { state: this.state, error: this.error || undefined, detail: this.detail || undefined };
  }

  onMessage(handler: (msg: IncomingMessage) => void | Promise<void>): void {
    this.messageHandler = handler;
  }

  onCardAction(handler: (action: CardAction) => Promise<CardActionResponse>): void {
    this.actionHandler = handler;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.connected = false;
    this.firstReady = true;
    this.resumeBaselineMs = this.hasPersistedSeen ? this.lastSeenMs : 0;
    this.setState('connecting', '正在建立飞书长连接…');
    const logger = {
      error: (...args: unknown[]) => this.opts.log(`[lark:ws:error] ${args.map((a) => String(a)).join(' ')}`),
      warn: (...args: unknown[]) => this.opts.log(`[lark:ws:warn] ${args.map((a) => String(a)).join(' ')}`),
      info: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
    };
    this.dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger }).register({
      'im.message.receive_v1': async (data: any) => {
        try {
          await this.handleIncomingEvent(data);
        } catch (error) {
          this.opts.log(`处理飞书消息事件出错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        }
        return undefined;
      },
      'card.action.trigger': async (data: any) => {
        try {
          return await this.handleCardActionEvent(data);
        } catch (error) {
          this.opts.log(`处理卡片回调出错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
          return { toast: { type: 'error', content: '处理失败，请查看 VS Code 日志' } } satisfies CardActionResponse;
        }
      },
    });
    await this.connectWs(logger);
    if (!this.connected && !this.stopped) this.scheduleWatchdog('建立连接');
  }

  private async connectWs(logger: {
    error: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    info: () => void;
    debug: () => void;
    trace: () => void;
  }): Promise<void> {
    const ws = new lark.WSClient({
      appId: this.opts.appId,
      appSecret: this.opts.appSecret,
      domain: this.opts.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.error,
      logger,
      autoReconnect: true,
      handshakeTimeoutMs: 10000,
      wsConfig: { pingTimeout: 30 },
      onReady: () => {
        if (this.stopped) return;
        this.connected = true;
        this.clearWatchdog();
        this.opts.log('飞书长连接已建立');
        this.logWsConfig();
        this.setState('connected', '长连接已建立');
        const baseline = this.firstReady ? this.resumeBaselineMs : this.lastSeenMs;
        this.firstReady = false;
        void this.runCatchUp('连接建立', baseline);
      },
      onReconnecting: () => {
        if (this.stopped) return;
        this.connected = false;
        this.opts.log('飞书长连接断开，正在重连…');
        this.setState('connecting', '长连接断开，正在重连…');
        this.scheduleWatchdog('断线');
      },
      onReconnected: () => {
        if (this.stopped) return;
        this.connected = true;
        this.clearWatchdog();
        this.opts.log('飞书长连接已重新建立');
        this.logWsConfig();
        this.setState('connected', '长连接已建立');
        void this.runCatchUp('重连成功', this.lastSeenMs);
      },
      onError: (err: Error) => {
        if (this.stopped) return;
        this.connected = false;
        this.opts.log(`飞书长连接出错：${err?.message ?? String(err)}`);
        this.setState('error', '', err?.message ?? String(err));
        this.scheduleWatchdog('出错');
      },
    });
    this.ws = ws;
    await ws.start({ eventDispatcher: this.dispatcher! });
  }

  private logWsConfig(): void {
    try {
      const cfg = (this.ws as any)?.wsConfig?.getWS?.();
      if (!cfg) return;
      const secs = (value: unknown) => Math.round(Number(value) / 1000);
      this.opts.log(
        `飞书长连接参数：ping ${secs(cfg.pingInterval)}s，重连间隔 ${secs(cfg.reconnectInterval)}s，重连随机延迟 ${secs(cfg.reconnectNonce)}s`,
      );
    } catch {
      /* best effort */
    }
  }

  private scheduleWatchdog(reason: string): void {
    if (this.stopped || this.watchdog || this.connected) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.stopped || this.connected) return;
      void this.forceReconnect(reason);
    }, OpenApiTransport.RECONNECT_WATCHDOG_MS);
    this.watchdog.unref?.();
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  /** The SDK may wait up to ~120s + random nonce before retrying; rebuild the socket sooner. */
  private async forceReconnect(reason: string): Promise<void> {
    if (this.stopped || this.connected) return;
    const waitSec = Math.round(OpenApiTransport.RECONNECT_WATCHDOG_MS / 1000);
    this.opts.log(`飞书长连接${reason}后超过 ${waitSec}s 未恢复，重建连接…`);
    try {
      this.ws?.close({ force: true });
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.setState('connecting', '正在重建飞书长连接…');
    const logger = {
      error: (...args: unknown[]) => this.opts.log(`[lark:ws:error] ${args.map((a) => String(a)).join(' ')}`),
      warn: (...args: unknown[]) => this.opts.log(`[lark:ws:warn] ${args.map((a) => String(a)).join(' ')}`),
      info: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
    };
    try {
      await this.connectWs(logger);
    } catch (error) {
      const msg = describeError(error);
      this.opts.log(`飞书长连接重建失败：${msg}`);
      this.setState('error', '', msg);
    }
    if (!this.connected && !this.stopped) this.scheduleWatchdog('重建连接');
  }

  // ---------------------------------------------------------------------------
  // Missed-message catch-up (long-connection events are not replayed while offline)

  private loadPersistedSeen(): void {
    this.lastSeenMs = 0;
    this.hasPersistedSeen = false;
    this.recentIds = [];
    this.recentIdSet.clear();
    const file = this.opts.catchUpFile;
    if (!file) return;
    try {
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const value = typeof raw === 'number' ? raw : Number(raw?.lastSeenMs);
      if (Number.isFinite(value) && value > 0) {
        this.lastSeenMs = value;
        this.hasPersistedSeen = true;
      }
      const ids = Array.isArray(raw?.recentIds) ? raw.recentIds : raw?.recentIds ? [raw.recentIds] : [];
      for (const id of ids.slice(-OpenApiTransport.RECENT_ID_LIMIT)) {
        if (typeof id === 'string' && id) {
          this.recentIds.push(id);
          this.recentIdSet.add(id);
        }
      }
    } catch {
      /* corrupted state file: start clean */
    }
  }

  private persistSeen(): void {
    const file = this.opts.catchUpFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ lastSeenMs: this.lastSeenMs, recentIds: this.recentIds }));
    } catch {
      /* best effort */
    }
  }

  private markSeen(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (ms > this.lastSeenMs) {
      this.lastSeenMs = ms;
      this.hasPersistedSeen = true;
      this.persistSeen();
    }
  }

  private rememberId(id: string): void {
    if (!id || this.recentIdSet.has(id)) return;
    this.recentIds.push(id);
    this.recentIdSet.add(id);
    while (this.recentIds.length > OpenApiTransport.RECENT_ID_LIMIT) {
      const old = this.recentIds.shift();
      if (old) this.recentIdSet.delete(old);
    }
    this.persistSeen();
  }

  private async runCatchUp(reason: string, baselineMs: number): Promise<void> {
    if (this.stopped || this.catchingUp) return;
    const now = Date.now();
    if (baselineMs <= 0) {
      // First ever start: baseline now instead of replaying old history.
      this.markSeen(now);
      this.persistSeen();
      return;
    }
    this.catchingUp = true;
    try {
      const maxWindowMs = this.opts.catchUpMaxSeconds
        ? Math.max(0, this.opts.catchUpMaxSeconds * 1000)
        : CATCHUP_MAX_WINDOW_MS;
      const sinceMs = Math.max(baselineMs - 2000, now - maxWindowMs);
      if (sinceMs >= now) {
        // Local clock moved backwards; skip this round rather than querying an invalid range.
        this.markSeen(now);
        return;
      }
      const stats = await catchUpMissedMessages({
        im: this.client.im as any,
        sinceMs,
        nowMs: now,
        maxWindowMs,
        knownChatIds: this.opts.getCatchUpChatIds?.() ?? [],
        ignoreMessageIds: this.recentIdSet,
        log: this.opts.log,
        onEvent: (data) => this.handleIncomingEvent(data),
      });
      if (!stats.failed) this.markSeen(now);
      this.opts.log(
        `飞书消息补拉（${reason}）：检查 ${stats.chats} 个会话，补回 ${stats.delivered} 条${stats.skipped ? `，跳过 ${stats.skipped} 条` : ''}${stats.failed ? '（部分失败）' : ''}`,
      );
    } catch (error) {
      this.opts.log(`飞书消息补拉出错：${describeError(error)}`);
    } finally {
      this.catchingUp = false;
    }
  }

  private async handleIncomingEvent(data: any): Promise<void> {
    const msg = data?.message;
    const sender = data?.sender;
    if (!msg || !sender) return;
    if (sender.sender_type && sender.sender_type !== 'user') return;
    const rawMessageId = String(msg.message_id ?? '');
    if (rawMessageId) {
      if (this.recentIdSet.has(rawMessageId)) {
        this.opts.log(`忽略重复飞书消息事件：${rawMessageId}`);
        return;
      }
      this.rememberId(rawMessageId);
    }
    const createdRaw = Number(msg.create_time);
    if (Number.isFinite(createdRaw) && createdRaw > 0) {
      this.markSeen(createdRaw < 1e12 ? createdRaw * 1000 : createdRaw);
    }
    const senderOpenId = String(sender.sender_id?.open_id ?? '');
    let { text, mentionCount } = extractMessageText(msg);
    let audio: IncomingMessage['audio'];
    if (msg.message_type === 'audio') {
      const content = safeJsonParse<any>(msg.content) ?? {};
      const mentions = Array.isArray(msg.mentions) ? msg.mentions.length : 0;
      mentionCount = mentions;
      const inline =
        typeof content.text === 'string' && content.text.trim()
          ? content.text.trim()
          : typeof content.speech_to_text === 'string'
            ? content.speech_to_text.trim()
            : '';
      if (inline) {
        text = inline;
      } else if (typeof content.file_key === 'string' && content.file_key) {
        audio = { fileKey: content.file_key, durationMs: Number(content.duration) || undefined };
        text = '';
      }
    }
    const chatType = String(msg.chat_type ?? '');
    let threadId = typeof msg.thread_id === 'string' && msg.thread_id ? msg.thread_id : undefined;
    if (!threadId && chatType !== 'p2p') {
      // Feishu often omits thread_id on topic-group events (notably the message that
      // opens a new topic). The raw message API still carries it.
      threadId = await this.lookupThreadId(String(msg.message_id ?? ''));
    }
    const incoming: IncomingMessage = {
      messageId: String(msg.message_id ?? ''),
      chatId: String(msg.chat_id ?? ''),
      chatType,
      senderOpenId,
      text,
      mentionedBot: chatType === 'p2p' ? true : mentionCount > 0,
      threadId,
      rootId: typeof msg.root_id === 'string' ? msg.root_id : undefined,
      quotedMessageId: typeof msg.parent_id === 'string' && msg.parent_id ? msg.parent_id : undefined,
      audio,
    };
    await this.messageHandler?.(incoming);
  }

  private async lookupThreadId(messageId: string): Promise<string | undefined> {
    if (!messageId) return undefined;
    try {
      const resp: any = await this.client.im.message.get({ path: { message_id: messageId } });
      const item = resp?.data?.items?.[0];
      return typeof item?.thread_id === 'string' && item.thread_id ? item.thread_id : undefined;
    } catch {
      return undefined;
    }
  }

  private async handleCardActionEvent(data: any): Promise<CardActionResponse> {
    const operatorOpenId = String(data?.operator?.open_id ?? data?.operator?.openId ?? '');
    let value: any = data?.action?.value;
    if (typeof value === 'string') value = safeJsonParse(value);
    if (!value && typeof data?.action_value === 'string') value = safeJsonParse(data.action_value);
    const messageId = data?.context?.open_message_id ?? data?.open_message_id ?? undefined;
    const chatId = data?.context?.open_chat_id ?? data?.open_chat_id ?? undefined;
    if (!this.actionHandler) {
      return { toast: { type: 'error', content: '桥接尚未就绪，请稍后再试' } };
    }
    return this.actionHandler({
      operatorOpenId,
      value: value && typeof value === 'object' ? value : null,
      messageId,
      chatId,
    });
  }

  private checkResp(resp: any, what: string): void {
    if (resp && typeof resp.code === 'number' && resp.code !== 0) {
      throw new Error(`${what}失败（code ${resp.code}）：${resp.msg ?? ''}`);
    }
  }

  private retryOptions() {
    return { delaysMs: OpenApiTransport.SEND_RETRY_DELAYS_MS, log: (line: string) => this.opts.log(line) };
  }

  async sendCard(target: SendTarget, card: object): Promise<string | undefined> {
    const receiveIdType = target.receiveIdType as 'open_id' | 'chat_id' | 'user_id' | 'email';
    // One uuid per logical send: retries after a timeout are deduplicated by Feishu.
    const uuid = newMessageUuid();
    const resp = await runWithRetry(
      '飞书发送消息',
      () =>
        this.timedApi('飞书发送消息', async () => {
          const result = await this.client.im.message.create({
            params: { receive_id_type: receiveIdType },
            data: {
              receive_id: target.receiveId,
              msg_type: 'interactive',
              content: JSON.stringify(card),
              uuid,
            },
          });
          this.checkResp(result, '发送消息');
          return result;
        }),
      this.retryOptions(),
    );
    return resp?.data?.message_id;
  }

  async replyCard(
    messageId: string,
    card: object,
    opts?: { replyInThread?: boolean },
  ): Promise<string | undefined> {
    const uuid = newMessageUuid();
    const resp = await runWithRetry(
      '飞书回复卡片',
      () =>
        this.timedApi('飞书回复卡片', async () => {
          const result = await this.client.im.message.reply({
            path: { message_id: messageId },
            data: {
              msg_type: 'interactive',
              content: JSON.stringify(card),
              uuid,
              ...(opts?.replyInThread ? { reply_in_thread: true } : {}),
            },
          });
          this.checkResp(result, '回复消息');
          return result;
        }),
      this.retryOptions(),
    );
    return resp?.data?.message_id;
  }

  async downloadMessageAudio(messageId: string, fileKey: string): Promise<Buffer> {
    const res: any = await this.client.im.messageResource.get({
      params: { type: 'file' },
      path: { message_id: messageId, file_key: fileKey },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of res.getReadableStream()) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async sendFile(target: SendTarget, file: { buffer: Buffer; fileName: string }): Promise<string | undefined> {
    const receiveIdType = target.receiveIdType as 'open_id' | 'chat_id' | 'user_id' | 'email';
    const upload = await runWithRetry(
      '飞书上传文件',
      () =>
        this.timedApi('飞书上传文件', async () => {
          const result: any = await this.client.im.file.create({
            data: {
              file_type: 'stream',
              file_name: file.fileName,
              file: file.buffer,
            },
          });
          if (!result?.file_key) {
            this.checkResp(result, '上传文件');
            throw new Error(`上传文件未返回 file_key：${JSON.stringify(result ?? {}).slice(0, 200)}`);
          }
          return result;
        }),
      this.retryOptions(),
    );
    const uuid = newMessageUuid();
    const resp = await runWithRetry(
      '飞书发送文件',
      () =>
        this.timedApi('飞书发送文件', async () => {
          const result = await this.client.im.message.create({
            params: { receive_id_type: receiveIdType },
            data: {
              receive_id: target.receiveId,
              msg_type: 'file',
              content: JSON.stringify({ file_key: upload.file_key }),
              uuid,
            },
          });
          this.checkResp(result, '发送文件');
          return result;
        }),
      this.retryOptions(),
    );
    return resp?.data?.message_id;
  }

  async patchCard(messageId: string, card: object): Promise<void> {
    await runWithRetry(
      '飞书更新卡片',
      () =>
        this.timedApi('飞书更新卡片', async () => {
          const result = await this.client.im.message.patch({
            path: { message_id: messageId },
            data: { content: JSON.stringify(card) },
          });
          this.checkResp(result, '更新卡片');
          return result;
        }),
      this.retryOptions(),
    );
  }

  async urgentMessage(messageId: string, userIds: string[], kind: AskUrgentKind): Promise<void> {
    const ids = [...new Set(userIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!ids.length) throw new Error('没有可加急的用户 open_id');
    const label = kind === 'phone' ? '电话' : kind === 'sms' ? '短信' : '应用内';
    const payload = {
      path: { message_id: messageId },
      params: { user_id_type: 'open_id' as const },
      data: { user_id_list: ids },
    };
    const resp: any = await runWithRetry(
      `飞书${label}加急`,
      () =>
        this.timedApi(`飞书${label}加急`, async () => {
          const result =
            kind === 'phone'
              ? await this.client.im.message.urgentPhone(payload)
              : kind === 'sms'
                ? await this.client.im.message.urgentSms(payload)
                : await this.client.im.message.urgentApp(payload);
          this.checkResp(result, '消息加急');
          return result;
        }),
      this.retryOptions(),
    );
    const invalid = resp?.data?.invalid_user_id_list;
    if (Array.isArray(invalid) && invalid.length) {
      throw new Error(`加急接收人无效：${invalid.join(', ')}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearWatchdog();
    this.connected = false;
    try {
      this.persistSeen();
    } catch {
      /* ignore */
    }
    try {
      this.ws?.close({ force: true });
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.setState('stopped');
  }
}

/** Resolve where mock cards are recorded. Exported for tests. */
export function mockOutboxPath(dataDir: string): string {
  return path.join(dataDir, 'mock-outbox.jsonl');
}

export function appendOutbox(dataDir: string, record: object): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(mockOutboxPath(dataDir), `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}
