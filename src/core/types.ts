export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped';

export interface WorkspaceInfo {
  name: string;
  path: string;
  /** VS Code window that owns this folder (set when several windows share one bridge). */
  windowId?: string;
}

export interface Task {
  id: number;
  prompt: string;
  workspace: string;
  workspaceName: string;
  /** Window that owns the workspace; unset or local means the primary window. */
  windowId?: string;
  agent: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  progress?: string;
  result?: string;
  error?: string;
  logFile: string;
  chatId?: string;
  /** Session scope: `${chatId}:${threadId}` for topic threads, otherwise chatId. */
  scopeId?: string;
  threadId?: string;
  sourceMessageId?: string;
  cardMessageId?: string;
  /** All card messages carrying this task's status (local tasks notify several targets). */
  cardMessageIds?: string[];
  senderOpenId?: string;
  source: 'feishu' | 'vscode' | 'cli';
  stopRequested?: boolean;
  interrupted?: boolean;
  timedOut?: boolean;
  /** Agent session id (Claude session_id / Codex thread_id) captured from output. */
  sessionId?: string;
  /** Recent progress steps (assistant text / tool calls) for the live card. */
  steps?: string[];
}

export interface BridgeSettings {
  transport: 'openapi' | 'mock';
  domain: 'feishu' | 'lark';
  appId: string;
  appSecret: string;
  allowedOpenIds: string[];
  defaultReceiveId: string;
  defaultReceiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
  agent: string;
  customCommand: string;
  customArgs: string[];
  maxConcurrentTasks: number;
  taskTimeoutMinutes: number;
  progressIntervalSeconds: number;
  maxResultChars: number;
  allowGroupChats: boolean;
  apiPort: number;
  notifyVsCodeTaskEvents: 'off' | 'failures' | 'all';
  /** Remember Claude/Codex session per Feishu chat + workspace and resume it on the next task. */
  keepSessionHistory: boolean;
  /** When false, group messages are handled without requiring an @bot mention (needs im:message.group_msg on the Feishu app). */
  requireMentionInGroup: boolean;
  /** Extra chat ids (or open ids) that receive VS Code / CLI task progress cards and notifications. */
  notifyChatIds: string[];
  /** Transcribe Feishu voice messages locally and treat them as text commands/tasks. */
  transcribeVoice: boolean;
}

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType: string;
  senderOpenId: string;
  text: string;
  mentionedBot: boolean;
  /** Topic / thread id (omt_*). Topic groups scope sessions, workspace and agent per thread. */
  threadId?: string;
  rootId?: string;
  /** Feishu voice message payload (needs download + local transcription). */
  audio?: { fileKey: string; durationMs?: number };
}

export interface CardAction {
  operatorOpenId: string;
  value: Record<string, unknown> | null;
  messageId?: string;
  chatId?: string;
}

export interface CardActionResponse {
  toast?: {
    type: 'success' | 'info' | 'warning' | 'error';
    content: string;
  };
  card?: {
    type: 'raw';
    data: object;
  };
}

export type ConnectionState = 'unconfigured' | 'connecting' | 'connected' | 'error' | 'mock' | 'stopped';

export interface SendTarget {
  receiveId: string;
  receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
}

export interface Transport {
  readonly kind: 'openapi' | 'mock';
  start(): Promise<void>;
  stop(): Promise<void>;
  sendCard(target: SendTarget, card: object): Promise<string | undefined>;
  replyCard(messageId: string, card: object, opts?: { replyInThread?: boolean }): Promise<string | undefined>;
  patchCard(messageId: string, card: object): Promise<void>;
  downloadMessageAudio?(messageId: string, fileKey: string): Promise<Buffer>;
  onMessage(handler: (msg: IncomingMessage) => void | Promise<void>): void;
  onCardAction(handler: (action: CardAction) => Promise<CardActionResponse>): void;
  getState(): { state: ConnectionState; error?: string; detail?: string };
}

export interface TaskInput {
  prompt: string;
  workspacePath?: string;
  agent?: string;
  source: 'feishu' | 'vscode' | 'cli';
  chatId?: string;
  /** Session scope: `${chatId}:${threadId}` for topic threads, otherwise chatId. */
  scopeId?: string;
  threadId?: string;
  sourceMessageId?: string;
  senderOpenId?: string;
}

export interface NotifyInput {
  title: string;
  body?: string;
  level?: 'info' | 'success' | 'error' | 'warning';
  target?: SendTarget;
  /** Workspace name/path/cwd this notification belongs to (filters group targets bound to another workspace). */
  workspace?: string;
}

export const DEFAULT_SETTINGS: BridgeSettings = {
  transport: 'openapi',
  domain: 'feishu',
  appId: '',
  appSecret: '',
  allowedOpenIds: [],
  defaultReceiveId: '',
  defaultReceiveIdType: 'open_id',
  agent: 'claude',
  customCommand: 'claude',
  customArgs: ['-p', '{prompt}', '--output-format', 'stream-json', '--verbose'],
  maxConcurrentTasks: 1,
  taskTimeoutMinutes: 60,
  progressIntervalSeconds: 5,
  maxResultChars: 2500,
  allowGroupChats: false,
  apiPort: 17766,
  notifyVsCodeTaskEvents: 'failures',
  keepSessionHistory: true,
  requireMentionInGroup: true,
  notifyChatIds: [],
  transcribeVoice: true,
};
