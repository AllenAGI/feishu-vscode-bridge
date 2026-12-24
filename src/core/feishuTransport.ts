import * as lark from '@larksuiteoapi/node-sdk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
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

  private static readonly REQUEST_TIMEOUT_MS = 12000;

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
    this.setState('connecting', '正在建立飞书长连接…');
    const domain = this.opts.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
    const logger = {
      error: (...args: unknown[]) => this.opts.log(`[lark:ws:error] ${args.map((a) => String(a)).join(' ')}`),
      warn: (...args: unknown[]) => this.opts.log(`[lark:ws:warn] ${args.map((a) => String(a)).join(' ')}`),
      info: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
    };
    const ws = new lark.WSClient({
      appId: this.opts.appId,
      appSecret: this.opts.appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.error,
      logger,
      autoReconnect: true,
      onReady: () => {
        if (this.stopped) return;
        this.opts.log('飞书长连接已建立');
        this.setState('connected', '长连接已建立');
      },
      onReconnecting: () => {
        if (this.stopped) return;
        this.opts.log('飞书长连接断开，正在重连…');
        this.setState('connecting', '长连接断开，正在重连…');
      },
      onReconnected: () => {
        if (this.stopped) return;
        this.opts.log('飞书长连接已重新建立');
        this.setState('connected', '长连接已建立');
      },
      onError: (err: Error) => {
        if (this.stopped) return;
        this.opts.log(`飞书长连接出错：${err?.message ?? String(err)}`);
        this.setState('error', '', err?.message ?? String(err));
      },
    });
    this.ws = ws;

    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger }).register({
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

    await ws.start({ eventDispatcher: dispatcher });
  }

  private async handleIncomingEvent(data: any): Promise<void> {
    const msg = data?.message;
    const sender = data?.sender;
    if (!msg || !sender) return;
    if (sender.sender_type && sender.sender_type !== 'user') return;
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

  async sendCard(target: SendTarget, card: object): Promise<string | undefined> {
    const receiveIdType = target.receiveIdType as 'open_id' | 'chat_id' | 'user_id' | 'email';
    const resp = await this.timedApi('飞书发送消息', () =>
      this.client.im.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: target.receiveId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      }),
    );
    this.checkResp(resp, '发送消息');
    return resp?.data?.message_id;
  }

  async replyCard(
    messageId: string,
    card: object,
    opts?: { replyInThread?: boolean },
  ): Promise<string | undefined> {
    const resp = await this.timedApi('飞书回复卡片', () =>
      this.client.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: 'interactive',
          content: JSON.stringify(card),
          ...(opts?.replyInThread ? { reply_in_thread: true } : {}),
        },
      }),
    );
    this.checkResp(resp, '回复消息');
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

  async patchCard(messageId: string, card: object): Promise<void> {
    const resp = await this.timedApi('飞书更新卡片', () =>
      this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      }),
    );
    this.checkResp(resp, '更新卡片');
  }

  async stop(): Promise<void> {
    this.stopped = true;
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
