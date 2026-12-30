export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'stopped';

export interface WorkspaceInfo {
  name: string;
  path: string;
  /** VS Code window that owns this folder (set when several windows share one bridge). */
  windowId?: string;
  /** Virtual workspace: runs locally in the primary host, not routed to a VS Code window. */
  virtual?: boolean;
  /**
   * Stable binding key for a virtual workspace. Defaults to its path for fixed
   * extra workspaces; `terminal-cli` uses `@terminal-cli` so the binding follows
   * the latest terminal directory.
   */
  virtualKey?: string;
}

/** Virtual workspace that handles terminal / non-VS Code CLI tasks in the primary host. */
export const TERMINAL_WORKSPACE_NAME = 'terminal-cli';
export const TERMINAL_WORKSPACE_KEY = '@terminal-cli';

export interface Task {
  id: number;
  prompt: string;
  workspace: string;
  workspaceName: string;
  /**
   * Stable workspace binding key: `@terminal-cli` for the dynamic terminal virtual workspace,
   * otherwise the workspace path (or virtualKey). Disambiguates path collisions between the
   * terminal-cli virtual workspace and a real workspace that happens to be the latest cwd.
   */
  workspaceKey?: string;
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
  /** Chat where the initial/status card is replied (may differ from origin chat when controlled via a quote). */
  replyChatId?: string;
  cardMessageId?: string;
  /** All card messages carrying this task's status (local tasks notify several targets). */
  cardMessageIds?: string[];
  /** Chat ids (chat_id targets) that already own a task status card (avoid duplicate completion alerts). */
  cardChatIds?: string[];
  senderOpenId?: string;
  source: 'feishu' | 'vscode' | 'cli';
  stopRequested?: boolean;
  interrupted?: boolean;
  timedOut?: boolean;
  /** Agent session id (Claude session_id / Codex thread_id) captured from output. */
  sessionId?: string;
  /** Explicit session to resume (set when a follow-up quotes a running/finished task). */
  resumeSessionId?: string;
  /** Whether this run starts a fresh agent session or resumes an existing one. */
  sessionMode?: 'new' | 'resume';
  /** Prior session id resumed by this run (explicit quote or remembered per chat/workspace/agent). */
  resumedSessionId?: string;
  /** Where the resumed session lives: `vscode` (VS Code extension profile) or `terminal` (CLI profile). */
  sessionSource?: string;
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
  /** Send a fresh top-level completion alert for tasks running at least this many seconds (0 = every finished task). */
  notifyFinishMinSeconds: number;
  /** Deliver quoted VS Code Claude completion-card follow-ups into the Claude Code chat UI instead of running headless. */
  deliverQuotedToVsCodeChat: boolean;
  /** Transcribe Feishu voice messages locally and treat them as text commands/tasks. */
  transcribeVoice: boolean;
  /** Directory for the virtual `terminal-cli` workspace (optional; empty = terminal hook cwd → home). */
  terminalWorkspace?: string;
  /** Strong reminder level for choice cards (Feishu urgent/加急); phone → sms → app fallback. */
  askUrgentMode: AskUrgentMode;
}

export type AskUrgentKind = 'app' | 'sms' | 'phone';
export type AskUrgentMode = 'off' | AskUrgentKind;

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
  /** Message being quoted/replied to (Feishu parent_id). Maps to a task for quote-based follow-up/control. */
  quotedMessageId?: string;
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
  /** Send a Feishu urgent (加急) reminder for a message to the given users (open_id). */
  urgentMessage?(messageId: string, userIds: string[], kind: AskUrgentKind): Promise<void>;
  /** Upload a file (log / long output) and send it as a file message. Optional: mock/older transports may not support it. */
  sendFile?(target: SendTarget, file: { buffer: Buffer; fileName: string }): Promise<string | undefined>;
  downloadMessageAudio?(messageId: string, fileKey: string): Promise<Buffer>;
  onMessage(handler: (msg: IncomingMessage) => void | Promise<void>): void;
  onCardAction(handler: (action: CardAction) => Promise<CardActionResponse>): void;
  getState(): { state: ConnectionState; error?: string; detail?: string };
}

export interface TaskInput {
  prompt: string;
  workspacePath?: string;
  /** Stable workspace binding key (e.g. `@terminal-cli`); preferred over workspacePath when both match. */
  workspaceKey?: string;
  agent?: string;
  source: 'feishu' | 'vscode' | 'cli';
  chatId?: string;
  /** Session scope: `${chatId}:${threadId}` for topic threads, otherwise chatId. */
  scopeId?: string;
  threadId?: string;
  sourceMessageId?: string;
  replyChatId?: string;
  senderOpenId?: string;
  /** Force the first run to resume this agent session (quoted-task follow-up). */
  resumeSessionId?: string;
  /** Where the resumed session lives: `vscode` / `terminal` (chooses Antigravity app data dir). */
  sessionSource?: string;
}

/** Request to deliver a quoted follow-up into a VS Code chat / terminal session. */
export interface QuotedDeliveryRequest {
  workspace: string;
  sessionId: string;
  prompt: string;
  /** Agent owning the session: claude / codex / antigravity. */
  agent: string;
  /** Origin of the quoted notification: vscode / terminal. */
  source?: string;
}

export interface QuotedDeliveryResult {
  ok: boolean;
  error?: string;
  /** panel-input/panel-opened: VS Code Claude chat UI; terminal-input/terminal-opened: integrated/resumed terminal. */
  mode?: 'panel-input' | 'panel-opened' | 'terminal-input' | 'terminal-opened';
}

export interface NotifyInput {
  title: string;
  body?: string;
  level?: 'info' | 'success' | 'error' | 'warning';
  target?: SendTarget;
  /** Workspace name/path/cwd this notification belongs to (used to attach terminal/chat session context). */
  workspace?: string;
  /** Agent session id for the message this notification came from (lets a quoted card continue the session). */
  sessionId?: string;
  /** Agent name for the notification context (claude / codex / antigravity / custom). */
  agent?: string;
  /** Where the notification came from (terminal / vscode / cli …). */
  source?: string;
  /** Task overview (the user request that produced this notification), rendered in the card. */
  taskSummary?: string;
  /**
   * Stable key for one logical notification/turn (e.g. `claude|session|last-user-uuid`).
   * Repeated notifications with the same key patch the existing card(s) instead of sending
   * a new message, so a multi-step turn never spams duplicate notifications.
   */
  turnKey?: string;
}

export interface AskOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskSelected {
  optionId?: string;
  index?: number;
  label: string;
  operatorOpenId?: string;
  at: number;
}

export type AskStatus = 'pending' | 'answered' | 'expired' | 'cancelled';

export interface AskRecord {
  id: string;
  question: string;
  detail?: string;
  options: AskOption[];
  workspace?: string;
  workspaceName?: string;
  agent?: string;
  sessionId?: string;
  source?: string;
  taskSummary?: string;
  createdAt: number;
  /** Epoch ms when the ask expires; 0 = never expires (e.g. commit confirmation cards). */
  expiresAt: number;
  status: AskStatus;
  selected?: AskSelected;
  answeredAt?: number;
  messages: Array<{
    receiveId: string;
    receiveIdType: 'open_id' | 'chat_id' | 'user_id' | 'email';
    messageId: string;
  }>;
  /** Origin task id for deferred (after-result) asks and answer follow-ups. */
  taskId?: number;
  /** Card targets resolved at registration for deferred asks. */
  targets?: SendTarget[];
  /** Wait timeout in seconds, applied when a deferred card is actually sent; 0 = never expires. */
  timeoutSeconds?: number;
  /** Send the card only after the origin task's result has been delivered. */
  deferUntilResult?: boolean;
  /** On answer, resume the origin task's session via a follow-up task. */
  followUpOnAnswer?: boolean;
  /** Guard so one answer only creates one follow-up task. */
  followUpStarted?: boolean;
}

export interface AskInput {
  question: string;
  detail?: string;
  options: Array<string | { id?: string; label?: string; text?: string; value?: string; description?: string }>;
  workspace?: string;
  agent?: string;
  sessionId?: string;
  source?: string;
  taskSummary?: string;
  /** Task that asked the question; the card is also sent to that task's chat. */
  taskId?: number;
  /** Explicit Feishu target (open_id / chat_id / `type:id`). */
  target?: string | SendTarget | { receiveId?: string; receiveIdType?: string };
  /** Wait duration for the user to pick an option (default 540s, 1..1800; 0 = never expires). */
  timeoutSeconds?: number;
  /** false = return the ask id immediately without waiting for a click. */
  wait?: boolean;
  /**
   * Defer sending the choice card until the origin task's result has been sent.
   * Returns immediately; after the user clicks, the bridge resumes the origin
   * task's session with the selected option as a follow-up task.
   */
  deferUntilResult?: boolean;
}

export interface AskSummary {
  id: string;
  question: string;
  detail?: string;
  options: AskOption[];
  status: AskStatus;
  selected?: AskSelected;
  workspace?: string;
  workspaceName?: string;
  agent?: string;
  sessionId?: string;
  source?: string;
  taskSummary?: string;
  createdAt: number;
  expiresAt: number;
  answeredAt?: number;
  messageIds: string[];
  /** True while a deferred card is registered but not yet sent. */
  deferred?: boolean;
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
  maxResultChars: 6000,
  allowGroupChats: false,
  apiPort: 17766,
  notifyVsCodeTaskEvents: 'failures',
  keepSessionHistory: true,
  requireMentionInGroup: true,
  notifyChatIds: [],
  notifyFinishMinSeconds: 10,
  deliverQuotedToVsCodeChat: true,
  transcribeVoice: true,
  terminalWorkspace: '',
  askUrgentMode: 'phone',
};
