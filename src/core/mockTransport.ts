import { appendOutbox, mockOutboxPath } from './feishuTransport.ts';
import type {
  AskUrgentKind,
  CardAction,
  CardActionResponse,
  ConnectionState,
  IncomingMessage,
  SendTarget,
  Transport,
} from './types.ts';

export interface MockRecord {
  at: number;
  kind: 'send' | 'reply' | 'patch' | 'file';
  messageId: string;
  replyTo?: string;
  target?: SendTarget;
  card: object;
  replyInThread?: boolean;
  fileName?: string;
  fileSize?: number;
}

/** A local-only transport used for tests and for trying the bridge without Feishu credentials. */
export class MockTransport implements Transport {
  readonly kind = 'mock' as const;
  dataDir: string;
  log: (line: string) => void;
  records: MockRecord[] = [];
  urgentCalls: Array<{ messageId: string; userIds: string[]; kind: AskUrgentKind; ok: boolean }> = [];
  urgentFailures = new Set<AskUrgentKind>();
  /** Fail the next N urgent calls regardless of kind (tests for fallback chains). */
  urgentFailCount = 0;
  private seq = 0;
  private messageHandler?: (msg: IncomingMessage) => void | Promise<void>;
  private actionHandler?: (action: CardAction) => Promise<CardActionResponse>;
  private state: ConnectionState = 'mock';

  constructor(opts: { dataDir: string; log: (line: string) => void }) {
    this.dataDir = opts.dataDir;
    this.log = opts.log;
  }

  get outboxFile(): string {
    return mockOutboxPath(this.dataDir);
  }

  async start(): Promise<void> {
    this.state = 'mock';
    this.log(`模拟飞书模式已启动，发出的卡片会记录到 ${this.outboxFile}`);
  }

  async stop(): Promise<void> {
    this.state = 'stopped';
  }

  onMessage(handler: (msg: IncomingMessage) => void | Promise<void>): void {
    this.messageHandler = handler;
  }

  onCardAction(handler: (action: CardAction) => Promise<CardActionResponse>): void {
    this.actionHandler = handler;
  }

  getState(): { state: ConnectionState; error?: string; detail?: string } {
    return { state: this.state, detail: '本地模拟模式（不连飞书）' };
  }

  private record(rec: MockRecord): void {
    this.records.push(rec);
    if (this.records.length > 300) this.records.splice(0, this.records.length - 300);
    appendOutbox(this.dataDir, rec);
  }

  async sendCard(target: SendTarget, card: object): Promise<string | undefined> {
    const messageId = `mock-msg-${++this.seq}`;
    this.record({ at: Date.now(), kind: 'send', messageId, target, card });
    this.log(`[mock] send ${messageId} -> ${target.receiveIdType}:${target.receiveId} | ${cardTitle(card)}`);
    return messageId;
  }

  async replyCard(
    messageId: string,
    card: object,
    opts?: { replyInThread?: boolean },
  ): Promise<string | undefined> {
    const newId = `mock-msg-${++this.seq}`;
    const rec: MockRecord = { at: Date.now(), kind: 'reply', messageId: newId, replyTo: messageId, card };
    if (opts?.replyInThread) rec.replyInThread = true;
    this.record(rec);
    this.log(`[mock] reply ${newId} -> ${messageId}${opts?.replyInThread ? ' (in thread)' : ''} | ${cardTitle(card)}`);
    return newId;
  }

  async sendFile(target: SendTarget, file: { buffer: Buffer; fileName: string }): Promise<string | undefined> {
    const messageId = `mock-file-${++this.seq}`;
    this.record({
      at: Date.now(),
      kind: 'file',
      messageId,
      target,
      card: {},
      fileName: file.fileName,
      fileSize: file.buffer.length,
    });
    this.log(`[mock] file ${messageId} -> ${target.receiveIdType}:${target.receiveId} | ${file.fileName} (${file.buffer.length} bytes)`);
    return messageId;
  }

  async patchCard(messageId: string, card: object): Promise<void> {
    this.record({ at: Date.now(), kind: 'patch', messageId, card });
    this.log(`[mock] patch ${messageId} | ${cardTitle(card)}`);
  }

  async urgentMessage(messageId: string, userIds: string[], kind: AskUrgentKind): Promise<void> {
    const forced = this.urgentFailCount > 0;
    if (forced) this.urgentFailCount -= 1;
    const fail = forced || this.urgentFailures.has(kind);
    this.urgentCalls.push({ messageId, userIds: [...userIds], kind, ok: !fail });
    if (fail) throw new Error(`模拟${kind}加急失败`);
    this.log(`[mock] urgent ${kind} ${messageId} -> ${userIds.join(',')}`);
  }

  /** Fake audio bytes returned for Feishu voice messages in tests. */
  mockAudio: Buffer = Buffer.from('mock-voice-audio');

  async downloadMessageAudio(_messageId: string, _fileKey: string): Promise<Buffer> {
    return this.mockAudio;
  }

  /** Simulate a user message arriving from Feishu. */
  async injectMessage(msg: IncomingMessage): Promise<void> {
    await this.messageHandler?.(msg);
  }

  /** Simulate a card button click. */
  async injectAction(action: CardAction): Promise<CardActionResponse> {
    if (!this.actionHandler) return {};
    return this.actionHandler(action);
  }

  lastRecord(): MockRecord | undefined {
    return this.records[this.records.length - 1];
  }

  cardsFor(messageId: string): object[] {
    return this.records.filter((r) => r.messageId === messageId).map((r) => r.card);
  }

  clearRecords(): void {
    this.records = [];
  }
}

function cardTitle(card: object): string {
  try {
    const c = card as any;
    return String(c?.header?.title?.content ?? '(无标题)');
  } catch {
    return '(无标题)';
  }
}
