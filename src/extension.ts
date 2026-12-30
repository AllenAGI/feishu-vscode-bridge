import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { deliverAntigravityMessage } from './core/antigravityDelivery.ts';
import { Bridge, BRIDGE_VERSION } from './core/bridge.ts';
import {
  DaemonClient,
  isDaemonRuntime,
  readDaemonRuntime,
  spawnDaemonProcess,
} from './core/daemonClient.ts';
import { writeDaemonSettings } from './core/daemonHost.ts';
import { stateLabel, statusMeta } from './core/cards.ts';
import { verifyCredentials } from './core/feishuTransport.ts';
import { setupAppViaQr } from './core/qrSetup.ts';
import { listWindows } from './core/registry.ts';
import { execOnWindow, invokeClaudeChatOnWindow } from './core/remoteExec.ts';
import {
  DEFAULT_SETTINGS,
  TERMINAL_WORKSPACE_KEY,
  TERMINAL_WORKSPACE_NAME,
  type BridgeSettings,
  type QuotedDeliveryRequest,
  type QuotedDeliveryResult,
  type Task,
  type WorkspaceInfo,
} from './core/types.ts';
import {
  deliverClaudePeerMessage,
  listClaudeSessionRecords,
  matchTerminalIndex,
  normalizeTerminalPrompt,
  queueCodexSessionMessage,
  readProcessParents,
  type ClaudeSessionRecord,
} from './core/terminalDelivery.ts';
import {
  buildClaudePanelInputLine,
  pickClaudePanelChild,
  type ActiveChildLike,
} from './core/panelDelivery.ts';
import { firstLine, formatClock, formatDuration, truncate } from './core/util.ts';
import { WindowAgent } from './core/windowAgent.ts';
import { loadExtraWorkspaces } from './core/workspaces.ts';

const SECRET_KEY = 'agentFeishuBridge.appSecret';

let bridge: Bridge | DaemonClient | undefined;
let daemonClient: DaemonClient | undefined;
let daemonRestarting = false;
let daemonPendingRestart = false;
let outputChannel: vscode.OutputChannel | undefined;
let statusBarItem: vscode.StatusBarItem | undefined;
let treeProvider: TasksTreeProvider | undefined;
let refreshTimer: NodeJS.Timeout | undefined;
let takeoverTimer: NodeJS.Timeout | undefined;
let handoffTimer: NodeJS.Timeout | undefined;
let lockGuardTimer: NodeJS.Timeout | undefined;
let prefWaitTimer: NodeJS.Timeout | undefined;
let lockFreeSince: number | undefined;
let bridgeHomeDir = '';
let appSecretValue = '';
let logFn: (line: string) => void = () => undefined;
let isPrimary = false;
let lockPid: number | undefined;
let lockNonce = '';
let stopping = false;
let credChangeTimer: NodeJS.Timeout | undefined;
let windowAgent: WindowAgent | undefined;
let localWindowId = '';
let daemonScriptWatcherPath = '';

interface CredentialsFile {
  appId?: string;
  appSecret?: string;
  allowedOpenIds?: string[];
}

/** Optional local credentials file (`~/.feishu-vscode-bridge/credentials.json`, chmod 600). */
function readCredentialsFile(): CredentialsFile {
  try {
    const raw = fs.readFileSync(path.join(bridgeHomeDir, 'credentials.json'), 'utf8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    return {
      appId: typeof data.appId === 'string' ? data.appId.trim() : undefined,
      appSecret: typeof data.appSecret === 'string' ? data.appSecret.trim() : undefined,
      allowedOpenIds: Array.isArray(data.allowedOpenIds)
        ? data.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean)
        : undefined,
    };
  } catch {
    return {};
  }
}

interface NodeInfo {
  id: string;
  label: string;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  icon?: vscode.ThemeIcon;
  contextValue?: string;
  command?: vscode.Command;
  children?: NodeInfo[];
  expanded?: boolean;
  taskId?: number;
}

function getWorkspaces(): WorkspaceInfo[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: f.name, path: f.uri.fsPath }));
}

/** Workspace to attribute a manual VS Code notification to (active editor's folder → first folder). */
function activeWorkspacePath(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const uri = vscode.window.activeTextEditor?.document.uri;
  const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
  return (folder ?? folders[0])?.uri.fsPath;
}

function isPathWithin(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Live terminal CLI sessions for a session id (exclude the VS Code chat extension process). */
function terminalCliRecords(sessionId: string, workspace: string): ClaudeSessionRecord[] {
  return listClaudeSessionRecords(sessionId, workspace).filter(
    (record) => (record.entrypoint || 'cli') !== 'claude-vscode',
  );
}

/** Find the VS Code integrated terminal that is running this live Claude Code session. */
async function findLiveClaudeTerminal(sessionId: string, workspace: string): Promise<vscode.Terminal | undefined> {
  // Only type into an idle session: a modal prompt / permission dialog / trust dialog
  // could interpret the text and Enter as a menu selection.
  const records = terminalCliRecords(sessionId, workspace).filter(
    (record) => !record.status || record.status === 'idle',
  );
  if (!records.length) return undefined;
  const terminals = vscode.window.terminals;
  if (!terminals.length) return undefined;
  const pids: Array<number | undefined> = [];
  for (const terminal of terminals) {
    try {
      pids.push(await terminal.processId);
    } catch {
      pids.push(undefined);
    }
  }
  const parents = readProcessParents();
  for (const record of records) {
    const idx = matchTerminalIndex(pids, record.pid, parents);
    if (idx >= 0) return terminals[idx];
  }
  return undefined;
}

/**
 * Find the live Claude Code chat CLI process spawned by this VS Code extension
 * host for a session (entrypoint claude-vscode). Terminal CLI processes for the
 * same session are not children of this extension host and are excluded.
 */
function findLiveClaudePanelChild(sessionId: string, workspace: string): ActiveChildLike | undefined {
  const records = listClaudeSessionRecords(sessionId, workspace);
  const handles = (process as any)._getActiveHandles?.();
  const list = Array.isArray(handles) ? (handles as ActiveChildLike[]) : [];
  return pickClaudePanelChild(list, records);
}

/**
 * Deliver a prompt into the live VS Code Claude chat (sidebar/panel) by writing
 * the same stream-json user frame the extension itself sends to its CLI child.
 * The CLI runs with --replay-user-messages, so the chat UI renders and executes it.
 */
async function deliverClaudePanelMessage(
  sessionId: string,
  workspace: string,
  prompt: string,
): Promise<QuotedDeliveryResult> {
  let child = findLiveClaudePanelChild(sessionId, workspace);
  let opened = false;
  if (!child) {
    try {
      // No live chat process for this session yet: open/focus it in the Claude UI.
      await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
      opened = true;
    } catch {
      /* fall through to the clear error below */
    }
    const deadline = Date.now() + 5000;
    while (!child && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      child = findLiveClaudePanelChild(sessionId, workspace);
    }
  }
  if (!child) {
    return {
      ok: false,
      error: `找不到 VS Code Claude 聊天进程（会话 ${sessionId.slice(0, 8)}… 可能未在 Claude 聊天窗口打开，或 Claude Code 扩展未启动）`,
    };
  }
  try {
    const stdin = child.stdin;
    if (!stdin || typeof stdin.write !== 'function') throw new Error('Claude 聊天进程 stdin 不可写');
    if (stdin.destroyed || stdin.writableEnded) throw new Error('Claude 聊天进程已关闭');
    stdin.write(buildClaudePanelInputLine(prompt), 'utf8');
    return { ok: true, mode: opened ? 'panel-opened' : 'panel-input' };
  } catch (error) {
    return { ok: false, error: `写入 VS Code Claude 聊天失败：${errorMessage(error)}` };
  }
}

/**
 * Deliver a Feishu quoted follow-up into the corresponding VS Code / terminal session.
 * - VS Code Claude completion cards: write a stream-json user frame into the live
 *   Claude Code chat CLI child (the right sidebar / editor chat panel); the CLI
 *   replays it to stdout so the chat UI shows the message and runs the turn.
 * - VS Code Antigravity completion cards: call the workspace's local Antigravity
 *   hub RPC (`SendUserCascadeMessage`) so the message appears and runs in the
 *   Antigravity chat panel.
 * - Terminal Claude cards: if that exact session is idle in one of this window's
 *   integrated terminals, type the prompt straight into that terminal; otherwise open
 *   a terminal that resumes the session with `claude --resume <id> <prompt>`.
 * - Terminal Codex cards: open a terminal running `codex resume <threadId> <prompt>`.
 */
async function deliverClaudeChatInThisWindow(request: QuotedDeliveryRequest): Promise<QuotedDeliveryResult> {
  const target = path.resolve(request.workspace);
  const agent = String(request.agent || 'claude').trim().toLowerCase();
  const source = String(request.source || 'vscode').trim().toLowerCase();

  if (source === 'terminal') {
    if (agent !== 'claude' && agent !== 'codex') {
      return { ok: false, error: `不支持的终端 Agent：${agent}` };
    }
    if (!String(request.prompt ?? '').trim()) return { ok: false, error: '消息为空' };
    if (agent === 'claude') {
      // 1) Claude CLI running in this window's integrated terminal (idle): type directly.
      const live = await findLiveClaudeTerminal(request.sessionId, target);
      if (live) {
        try {
          live.sendText(normalizeTerminalPrompt(request.prompt), true);
          return { ok: true, mode: 'terminal-input' };
        } catch {
          /* fall through to the original session's peer channel */
        }
      }
      // 2) Original terminal CLI session (Windows Terminal / Orca / tmux / busy VS Code
      //    terminal): deliver through Claude Code's local cross-session messaging socket,
      //    so the message appears in the original session instead of a new VS Code terminal.
      const record = terminalCliRecords(request.sessionId, target)[0];
      if (!record) {
        return {
          ok: false,
          error: `找不到正在运行的原终端 Claude Code 会话（会话 ${request.sessionId.slice(0, 8)}…）；它可能已关闭`,
        };
      }
      const delivered = await deliverClaudePeerMessage(record, request.prompt, { workspace: target });
      if (delivered.ok) return { ok: true, mode: 'terminal-input' };
      return { ok: false, error: delivered.error || '跨会话消息投递失败' };
    }
    // Codex CLI: queue into the existing terminal session thread.
    const queued = await queueCodexSessionMessage(request.sessionId, request.prompt, { cwd: target });
    if (queued.ok) return { ok: true, mode: 'terminal-input' };
    return { ok: false, error: queued.error || 'Codex 会话投递失败' };
  }

  if (agent !== 'claude' && agent !== 'antigravity') {
    return { ok: false, error: `不支持的 VS Code Agent：${agent}` };
  }
  const owns = getWorkspaces().some((w) => isPathWithin(w.path, target));
  if (!owns) return { ok: false, error: `本窗口没有打开工作区 ${path.basename(request.workspace)}` };
  if (agent === 'antigravity') {
    try {
      const delivered = await deliverAntigravityMessage(target, request.sessionId, request.prompt);
      if (!delivered.ok) return { ok: false, error: delivered.error || 'Antigravity 会话投递失败' };
      return { ok: true, mode: 'panel-input' };
    } catch (error) {
      return { ok: false, error: `投递到 VS Code Antigravity 聊天失败：${errorMessage(error)}` };
    }
  }
  return deliverClaudePanelMessage(request.sessionId, target, request.prompt);
}

/** Virtual workspace `terminal-cli`: configurable dir → latest terminal hook cwd → home. */
function terminalWorkspaceInfo(): WorkspaceInfo {
  let dir = '';
  try {
    const cfg = vscode.workspace.getConfiguration('feishuBridge');
    dir = String(cfg.get<string>('terminalWorkspace', '') ?? '').trim();
  } catch {
    /* ignore */
  }
  if (!dir && bridgeHomeDir) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(bridgeHomeDir, 'data', 'terminal-workspace.json'), 'utf8'));
      if (saved && typeof saved.workspace === 'string' && saved.workspace.trim()) dir = saved.workspace.trim();
    } catch {
      /* no terminal hook yet */
    }
  }
  if (!dir) dir = os.homedir();
  if (dir === '~') dir = os.homedir();
  else if (dir.startsWith('~/')) dir = path.join(os.homedir(), dir.slice(2));
  dir = path.resolve(dir);
  try {
    if (!fs.statSync(dir).isDirectory()) dir = os.homedir();
  } catch {
    dir = os.homedir();
  }
  return { name: TERMINAL_WORKSPACE_NAME, path: dir, virtual: true, virtualKey: TERMINAL_WORKSPACE_KEY };
}

/**
 * Every workspace folder of every VS Code window sharing this bridge home,
 * annotated with the owning window. Local folders come first so duplicate
 * paths resolve to this window. Fixed extra virtual workspaces and the dynamic
 * `terminal-cli` virtual workspace (no windowId, runs locally in the primary
 * host) are appended afterwards.
 */
function getBridgeWorkspaces(): WorkspaceInfo[] {
  const local = getWorkspaces().map((w) => ({ ...w, windowId: localWindowId || undefined }));
  const merged: WorkspaceInfo[] = [...local];
  const seen = new Set(local.map((w) => path.resolve(w.path)));
  if (localWindowId && bridgeHomeDir) {
    for (const reg of listWindows(bridgeHomeDir)) {
      if (reg.windowId === localWindowId) continue;
      for (const w of reg.workspaces ?? []) {
        if (!w?.path) continue;
        const resolved = path.resolve(w.path);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        merged.push({ name: w.name || path.basename(w.path), path: w.path, windowId: reg.windowId });
      }
    }
  }
  for (const w of loadExtraWorkspaces(bridgeHomeDir)) {
    const resolved = path.resolve(w.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    merged.push(w);
  }
  // Virtual terminal workspace appended last; it has no windowId so TaskManager runs it locally.
  if (!merged.some((w) => w.virtual && w.name === TERMINAL_WORKSPACE_NAME)) merged.push(terminalWorkspaceInfo());
  return merged;
}

function safeProfileName(name: unknown): string {
  return String(name ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

/**
 * Which bridge profile this window belongs to. Each profile has its own
 * directory (`~/.feishu-vscode-bridge-<profile>`), Feishu app credentials,
 * task queue and lock, so several VS Code windows can each run their own bot.
 *
 * Order: FEISHU_BRIDGE_PROFILE env → `feishuBridge.profile` setting →
 * `~/.feishu-vscode-bridge/workspace-profiles.json` (workspace path or folder name → profile).
 */
function detectProfile(): string {
  const fromEnv = safeProfileName(process.env.FEISHU_BRIDGE_PROFILE);
  if (fromEnv) return fromEnv;
  try {
    const fromSetting = safeProfileName(vscode.workspace.getConfiguration('feishuBridge').get<string>('profile', ''));
    if (fromSetting) return fromSetting;
  } catch {
    /* ignore */
  }
  try {
    const base = path.join(os.homedir(), '.feishu-vscode-bridge');
    const map = JSON.parse(fs.readFileSync(path.join(base, 'workspace-profiles.json'), 'utf8')) as Record<string, unknown>;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      for (const key of [folder.uri.fsPath, folder.name]) {
        const profile = safeProfileName(map?.[key]);
        if (profile) return profile;
      }
    }
  } catch {
    /* no mapping file */
  }
  return '';
}

function readSettings(appSecret: string): BridgeSettings {
  const cfg = vscode.workspace.getConfiguration('feishuBridge');
  const transport = cfg.get<string>('transport', 'openapi') === 'mock' ? 'mock' : 'openapi';
  const domain = cfg.get<string>('domain', 'feishu') === 'lark' ? 'lark' : 'feishu';
  const agent = cfg.get<string>('agent', 'claude');
  const idType = cfg.get<string>('defaultReceiveIdType', 'open_id');
  const notifyMode = cfg.get<string>('notifyVsCodeTaskEvents', 'failures');
  const cred = readCredentialsFile();
  const settingAppId = String(cfg.get<string>('appId', '') ?? '').trim();
  const allowedIds = [
    ...(cfg.get<string[]>('allowedOpenIds', DEFAULT_SETTINGS.allowedOpenIds) ?? []),
    ...(cred.allowedOpenIds ?? []),
  ]
    .map((s) => String(s).trim())
    .filter(Boolean);
  return {
    transport,
    domain,
    appId: settingAppId || cred.appId || '',
    appSecret: appSecret || cred.appSecret || '',
    allowedOpenIds: [...new Set(allowedIds)],
    defaultReceiveId: String(cfg.get<string>('defaultReceiveId', '') ?? '').trim(),
    defaultReceiveIdType: (['open_id', 'chat_id', 'user_id', 'email'].includes(idType)
      ? idType
      : 'open_id') as BridgeSettings['defaultReceiveIdType'],
    agent: ['claude', 'codex', 'antigravity', 'custom'].includes(agent) ? agent : 'claude',
    customCommand: String(cfg.get<string>('customCommand', DEFAULT_SETTINGS.customCommand) ?? 'claude'),
    customArgs: cfg.get<string[]>('customArgs', DEFAULT_SETTINGS.customArgs) ?? DEFAULT_SETTINGS.customArgs,
    maxConcurrentTasks: Math.max(1, Number(cfg.get<number>('maxConcurrentTasks', 1)) || 1),
    taskTimeoutMinutes: Math.max(1, Number(cfg.get<number>('taskTimeoutMinutes', 60)) || 60),
    progressIntervalSeconds: Math.max(1, Number(cfg.get<number>('progressIntervalSeconds', 5)) || 5),
    maxResultChars: Math.max(200, Number(cfg.get<number>('maxResultChars', 6000)) || 6000),
    allowGroupChats: !!cfg.get<boolean>('allowGroupChats', false),
    apiPort: Math.min(65535, Math.max(1024, Number(cfg.get<number>('apiPort', 17766)) || 17766)),
    notifyVsCodeTaskEvents: (['off', 'failures', 'all'].includes(notifyMode)
      ? notifyMode
      : 'failures') as BridgeSettings['notifyVsCodeTaskEvents'],
    keepSessionHistory: cfg.get<boolean>('keepSessionHistory', true) !== false,
    requireMentionInGroup: cfg.get<boolean>('requireMentionInGroup', true) !== false,
    notifyChatIds: (cfg.get<string[]>('notifyChatIds', []) ?? []).map((s) => String(s).trim()).filter(Boolean),
    notifyFinishMinSeconds: Math.max(
      0,
      Number(cfg.get<number>('notifyFinishMinSeconds', DEFAULT_SETTINGS.notifyFinishMinSeconds)) || 0,
    ),
    deliverQuotedToVsCodeChat: cfg.get<boolean>('deliverQuotedToVsCodeChat', true) !== false,
    transcribeVoice: cfg.get<boolean>('transcribeVoice', true) !== false,
    terminalWorkspace: String(cfg.get<string>('terminalWorkspace', '') ?? '').trim(),
    askUrgentMode: (() => {
      const mode = String(cfg.get<string>('askUrgentMode', DEFAULT_SETTINGS.askUrgentMode) ?? '');
      return (['off', 'app', 'sms', 'phone'].includes(mode) ? mode : DEFAULT_SETTINGS.askUrgentMode) as BridgeSettings['askUrgentMode'];
    })(),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Standalone execution core (daemon / sidecar) support.

function daemonEnabled(): boolean {
  try {
    return vscode.workspace.getConfiguration('feishuBridge').get<boolean>('useDaemon', true) !== false;
  } catch {
    return true;
  }
}

function daemonScriptPath(): string {
  return path.join(__dirname, 'daemon.js');
}

async function probeDaemon(homeDir: string, timeoutMs = 1500): Promise<{ ok: boolean; pid?: number; version?: string }> {
  const runtime = readDaemonRuntime(homeDir);
  if (!isDaemonRuntime(runtime)) return { ok: false };
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/status`, {
      headers: { Authorization: `Bearer ${runtime.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false };
    const data = (await response.json()) as any;
    if (!data?.ok) return { ok: false };
    return { ok: true, pid: runtime.pid, version: runtime.version };
  } catch {
    return { ok: false };
  }
}

function syncDaemonSettingsFile(): BridgeSettings {
  const settings = readSettings(appSecretValue);
  try {
    writeDaemonSettings(bridgeHomeDir, settings);
  } catch (error) {
    logFn(`写入执行核心设置失败：${errorMessage(error)}`);
  }
  return settings;
}

async function applyBridgeSettings(): Promise<void> {
  if (daemonClient) {
    const settings = syncDaemonSettingsFile();
    try {
      await daemonClient.updateSettings(settings);
    } catch (error) {
      logFn(`同步设置到执行核心失败：${errorMessage(error)}`);
    }
    return;
  }
  if (bridge) await (bridge as Bridge).applySettings();
}

async function ensureDaemonRunning(): Promise<boolean> {
  if (!daemonEnabled()) return false;
  const script = daemonScriptPath();
  if (!fs.existsSync(script)) {
    logFn(`未找到执行核心脚本 ${script}，回退内嵌模式`);
    return false;
  }
  const existing = await probeDaemon(bridgeHomeDir);
  if (existing.ok) {
    daemonClient = new DaemonClient(bridgeHomeDir);
    return true;
  }
  // Stale runtime from a dead/hung daemon: clean up before spawning a new one.
  const stale = readDaemonRuntime(bridgeHomeDir);
  if (stale && isDaemonRuntime(stale)) {
    try {
      process.kill(stale.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const lockFile = path.join(bridgeHomeDir, 'daemon.lock');
  const acquireLock = (): boolean => {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') return false;
      try {
        const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (typeof lock?.pid === 'number' && pidAlive(lock.pid) && Date.now() - Number(lock.at ?? 0) < 15_000) {
          return false;
        }
      } catch {
        /* stale/corrupt lock */
      }
      try {
        fs.unlinkSync(lockFile);
        return acquireLockOnce();
      } catch {
        return false;
      }
    }
  };
  const acquireLockOnce = (): boolean => {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };
  let mine = acquireLock();
  if (!mine) {
    // Another VS Code window is starting the daemon right now; wait for it.
    logFn('另一个窗口正在启动执行核心，等待其就绪…');
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      if ((await probeDaemon(bridgeHomeDir)).ok) {
        daemonClient = new DaemonClient(bridgeHomeDir);
        return true;
      }
      if (i % 4 === 3) {
        mine = acquireLock();
        if (mine) break;
      }
    }
    if (!mine) {
      logFn('等待执行核心启动超时');
      return false;
    }
  }
  try {
    syncDaemonSettingsFile();
    const child = spawnDaemonProcess({ homeDir: bridgeHomeDir, scriptPath: script });
    logFn(`正在启动执行核心（daemon）v${BRIDGE_VERSION} · PID ${child.pid ?? '?'} …`);
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 350));
      const runtime = readDaemonRuntime(bridgeHomeDir);
      if (!runtime || !isDaemonRuntime(runtime)) continue;
      if (child.pid && runtime.pid !== child.pid) continue;
      const probe = await probeDaemon(bridgeHomeDir);
      if (probe.ok) {
        daemonClient = new DaemonClient(bridgeHomeDir);
        logFn(`执行核心已就绪：PID ${runtime.pid} · v${runtime.version}`);
        return true;
      }
    }
    logFn('执行核心启动超时（15s），回退内嵌模式');
    return false;
  } catch (error) {
    logFn(`启动执行核心失败：${errorMessage(error)}，回退内嵌模式`);
    return false;
  } finally {
    if (mine) {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        /* ignore */
      }
    }
  }
}

async function restartDaemonProcess(reason: string): Promise<boolean> {
  if (!daemonClient || daemonRestarting) return false;
  daemonRestarting = true;
  daemonPendingRestart = false;
  try {
    logFn(`正在重启执行核心（${reason}）…`);
    const oldRuntime = readDaemonRuntime(bridgeHomeDir);
    syncDaemonSettingsFile();
    if (oldRuntime && isDaemonRuntime(oldRuntime)) {
      try {
        process.kill(oldRuntime.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 200));
        if (!pidAlive(oldRuntime.pid)) break;
      }
      if (pidAlive(oldRuntime.pid)) {
        try {
          process.kill(oldRuntime.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    daemonClient.stopPolling();
    const ok = await ensureDaemonRunning();
    if (!ok || !daemonClient) {
      logFn('执行核心重启失败');
      return false;
    }
    const dc = daemonClient;
    bridge = dc;
    dc.startPolling(handleDaemonUpdate, 1500);
    const settings = readSettings(appSecretValue);
    try {
      await dc.updateSettings(settings);
    } catch (error) {
      logFn(`重启后同步设置失败：${errorMessage(error)}`);
    }
    await dc.refreshNow();
    logFn(`执行核心已重启：PID ${dc.daemonPid ?? '?'} · v${dc.version || BRIDGE_VERSION}`);
    scheduleRefresh();
    return true;
  } finally {
    daemonRestarting = false;
  }
}

function handleDaemonUpdate(): void {
  scheduleRefresh();
  if (daemonPendingRestart && daemonClient && !daemonRestarting) {
    const counts = daemonClient.tasks.counts();
    if (counts.running === 0 && counts.queued === 0 && counts.pending === 0) {
      void restartDaemonProcess('检测到新版本且任务已空闲');
    }
  }
}

function watchDaemonScript(): void {
  if (!daemonClient) return;
  const script = daemonScriptPath();
  if (daemonScriptWatcherPath) fs.unwatchFile(daemonScriptWatcherPath);
  daemonScriptWatcherPath = script;
  fs.watchFile(script, { interval: 2000 }, (curr, prev) => {
    if (!daemonClient || curr.mtimeMs === prev.mtimeMs) return;
    const runtime = readDaemonRuntime(bridgeHomeDir);
    const startedAt = Number(runtime?.startedAt || 0);
    if (curr.mtimeMs <= startedAt) return; // already running this build
    daemonPendingRestart = true;
    const counts = daemonClient.tasks.counts();
    if (counts.running === 0 && counts.queued === 0 && counts.pending === 0) {
      void restartDaemonProcess('检测到执行核心新版本');
    } else {
      logFn('检测到执行核心新版本；当前有任务运行，等待空闲后热重启执行核心');
    }
  });
}

// ---------------------------------------------------------------------------
// Single-primary lock: several VS Code windows share one bridge home and one
// Feishu long connection, so only the first window (the primary) runs the
// bridge. When it closes, another window takes over automatically.

function lockFile(): string {
  return path.join(bridgeHomeDir, 'bridge.lock');
}

/** Standby windows write this to ask the current primary to release the Feishu connection. */
function handoffFile(): string {
  return path.join(bridgeHomeDir, 'handoff.request');
}

function startTakeoverPolling(): void {
  if (takeoverTimer) return;
  takeoverTimer = setInterval(() => {
    if (stopping || isPrimary) return;
    // Don't race with a window that explicitly asked to take over.
    try {
      const req = JSON.parse(fs.readFileSync(handoffFile(), 'utf8'));
      if (
        req &&
        typeof req.requesterPid === 'number' &&
        req.requesterPid !== process.pid &&
        pidAlive(req.requesterPid) &&
        Date.now() - Number(req.at ?? 0) < 60_000
      ) {
        return;
      }
    } catch {
      /* no handoff request */
    }
    const lock = readLock();
    if (lock && lock.pid !== process.pid && lockHolderAlive(lock)) {
      lockPid = lock.pid;
      lockFreeSince = undefined;
      return;
    }
    lockPid = undefined;
    void becomePrimary().then(() => scheduleRefresh());
  }, 4000);
  takeoverTimer.unref?.();
}

async function handleHandoffRequest(): Promise<void> {
  if (stopping) return;
  let req: { requesterPid?: number; at?: number } | null = null;
  try {
    req = JSON.parse(fs.readFileSync(handoffFile(), 'utf8'));
  } catch {
    return;
  }
  if (!req || typeof req.requesterPid !== 'number') return;
  if (Date.now() - Number(req.at ?? 0) > 60_000 || !pidAlive(req.requesterPid)) {
    try {
      fs.unlinkSync(handoffFile());
    } catch {
      /* ignore */
    }
    return;
  }
  if (req.requesterPid === process.pid) return;
  if (isPrimary || bridge) {
    logFn(`收到另一窗口（PID ${req.requesterPid}）的接管请求，释放飞书长连接…`);
    await stepDown();
    logFn('已释放主窗口，转为执行窗口');
    startTakeoverPolling();
    scheduleRefresh();
  }
}

interface LockInfo {
  pid?: number;
  nonce?: string;
  startedAt?: number;
  workspace?: string;
}

function readLock(): LockInfo | null {
  try {
    const data = JSON.parse(fs.readFileSync(lockFile(), 'utf8')) as LockInfo;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

/**
 * A lock is only considered live when its owner PID is alive AND that window's
 * heartbeat registration is fresh. A reloaded/stopped extension host can leave
 * a PID alive while its bridge is gone, which used to block every other window
 * from becoming primary.
 */
function lockHolderAlive(lock: LockInfo | null): boolean {
  if (!lock || typeof lock.pid !== 'number' || !pidAlive(lock.pid)) return false;
  if (typeof lock.startedAt === 'number' && Date.now() - lock.startedAt < 8000) return true;
  try {
    const regs = listWindows(bridgeHomeDir, { maxAgeMs: 12_000 });
    if (regs.some((r) => r.pid === lock.pid)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

interface PrimaryPref {
  workspaces?: string[];
  pid?: number;
  windowId?: string;
  at?: number;
}

/** If the lock is free, remember which workspace's window was primary last so reloads keep it. */
const PRIMARY_PREF_GRACE_MS = 6000;

function primaryPrefFile(): string {
  return path.join(bridgeHomeDir, 'primary-pref.json');
}

function readPrimaryPref(): PrimaryPref | null {
  try {
    const data = JSON.parse(fs.readFileSync(primaryPrefFile(), 'utf8')) as PrimaryPref;
    if (data && Array.isArray(data.workspaces)) {
      return { ...data, workspaces: data.workspaces.filter((w): w is string => typeof w === 'string' && !!w) };
    }
  } catch {
    /* no preference yet */
  }
  return null;
}

function writePrimaryPref(): void {
  try {
    fs.writeFileSync(
      primaryPrefFile(),
      JSON.stringify({
        workspaces: getWorkspaces().map((w) => w.path),
        pid: process.pid,
        windowId: localWindowId,
        at: Date.now(),
      }),
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

function isPreferredWindow(pref: PrimaryPref | null): boolean {
  if (!pref || !pref.workspaces?.length) return true;
  const mine = new Set(getWorkspaces().map((w) => path.resolve(w.path)));
  return pref.workspaces.some((w) => mine.has(path.resolve(w)));
}

/** Human-readable name of the window currently holding the Feishu connection. */
function primaryWindowLabel(pid: number | undefined): string {
  if (!pid) return '另一个 VS Code 窗口';
  try {
    const reg = listWindows(bridgeHomeDir).find((r) => r.pid === pid);
    const wsName = reg?.workspaces?.[0]?.name;
    if (wsName) return `${wsName} 窗口`;
    const lock = readLock();
    const first = String(lock?.workspace ?? '').split(',')[0]?.trim();
    if (first) return `${path.basename(first)} 窗口`;
  } catch {
    /* ignore */
  }
  return `另一个窗口（PID ${pid}）`;
}

/** True when the primary window has queued/running tasks (don't steal the connection mid-task). */
function primaryHasActiveTasks(): boolean {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(bridgeHomeDir, 'data', 'tasks.json'), 'utf8'));
    const tasks = Array.isArray(data) ? data : Array.isArray(data?.tasks) ? data.tasks : [];
    return tasks.some((t: any) => t && (t.status === 'running' || t.status === 'queued'));
  } catch {
    return false;
  }
}

function tryAcquireLock(): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile(), 'wx');
      try {
        fs.writeSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            nonce: lockNonce,
            startedAt: Date.now(),
            workspace: getWorkspaces().map((w) => w.path).join(', '),
          }),
        );
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') return false;
      const existing = readLock();
      if (existing && existing.pid === process.pid) {
        // Left over from an earlier activation in this same extension host process.
        try {
          fs.writeFileSync(
            lockFile(),
            JSON.stringify({
              pid: process.pid,
              nonce: lockNonce,
              startedAt: Date.now(),
              workspace: getWorkspaces().map((w) => w.path).join(', '),
            }),
          );
          return true;
        } catch {
          return false;
        }
      }
      if (existing && lockHolderAlive(existing)) {
        lockPid = existing.pid;
        return false;
      }
      // Stale lock: remove and retry once.
      try {
        fs.unlinkSync(lockFile());
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseLock(): void {
  try {
    const existing = readLock();
    if (existing && existing.pid === process.pid && existing.nonce === lockNonce) {
      fs.unlinkSync(lockFile());
    }
  } catch {
    /* ignore */
  }
}

async function becomePrimary(): Promise<void> {
  if (isPrimary || stopping) return;
  const existing = readLock();
  if (existing && existing.pid !== process.pid && lockHolderAlive(existing)) {
    lockPid = existing.pid;
    lockFreeSince = undefined;
    logFn(`另一个 VS Code 窗口（PID ${lockPid}）正在运行飞书桥，本窗口待命`);
    return;
  }
  // Let the window that was primary last time grab a free/stale lock first (e.g. right after reloading both windows).
  if (!isPreferredWindow(readPrimaryPref())) {
    if (lockFreeSince === undefined) lockFreeSince = Date.now();
    const remaining = PRIMARY_PREF_GRACE_MS - (Date.now() - lockFreeSince);
    if (remaining > 0) {
      if (!prefWaitTimer) {
        prefWaitTimer = setTimeout(() => {
          prefWaitTimer = undefined;
          if (!stopping && !isPrimary) void becomePrimary().then(() => scheduleRefresh());
        }, remaining + 50);
        prefWaitTimer.unref?.();
      }
      return;
    }
  } else {
    lockFreeSince = undefined;
  }
  if (!tryAcquireLock()) {
    if (lockPid) logFn(`另一个 VS Code 窗口（PID ${lockPid}）正在运行飞书桥，本窗口待命`);
    return;
  }
  lockFreeSince = undefined;
  if (prefWaitTimer) {
    clearTimeout(prefWaitTimer);
    prefWaitTimer = undefined;
  }
  isPrimary = true;
  lockPid = undefined;
  writePrimaryPref();
  let embedded = bridge instanceof Bridge ? bridge : undefined;
  if (!embedded) {
    embedded = new Bridge({
      homeDir: bridgeHomeDir,
      getSettings: () => readSettings(appSecretValue),
      getWorkspaces: getBridgeWorkspaces,
      log: (line) => logFn(line),
      onUpdate: () => scheduleRefresh(),
      localWindowId,
      execRemote: (targetWindowId, request) => {
        const reg = listWindows(bridgeHomeDir).find((r) => r.windowId === targetWindowId);
        if (!reg) {
          request.onError(`执行该工作区的 VS Code 窗口已关闭或不可达`);
          return { kill: () => undefined };
        }
        return execOnWindow(reg, request);
      },
      deliverClaudeChat: async (request) => {
        const target = path.resolve(request.workspace);
        const local = getWorkspaces().some((w) => isPathWithin(w.path, target));
        if (local) return deliverClaudeChatInThisWindow(request);
        const reg = [...listWindows(bridgeHomeDir)]
          .reverse()
          .find((r) => (r.workspaces || []).some((w) => isPathWithin(w.path, target)));
        if (reg) return invokeClaudeChatOnWindow(reg, request);
        // Terminal sessions may live in a directory that is not an open workspace
        // (e.g. terminal-cli): let the primary window open/attach the terminal with its cwd.
        if (request.source === 'terminal') return deliverClaudeChatInThisWindow(request);
        return { ok: false, error: `找不到打开工作区 ${path.basename(target)} 的 VS Code 窗口` };
      },
    });
    bridge = embedded;
  }
  try {
    await embedded.start();
  } catch (error) {
    logFn(`飞书桥启动失败：${errorMessage(error)}`);
    vscode.window.showErrorMessage(`Agent 飞书桥启动失败：${errorMessage(error)}`);
  }
  try {
    const req = JSON.parse(fs.readFileSync(handoffFile(), 'utf8'));
    if (req?.requesterPid === process.pid) fs.unlinkSync(handoffFile());
  } catch {
    /* no handoff request */
  }
  if (lockGuardTimer) clearInterval(lockGuardTimer);
  lockGuardTimer = setInterval(() => {
    if (!isPrimary || stopping) return;
    const lock = readLock();
    if (lock && typeof lock.pid === 'number' && lock.pid !== process.pid) {
      logFn(`主窗口锁已被另一窗口（PID ${lock.pid}）接管，本窗口释放飞书连接并转为执行窗口`);
      void stepDown().then(() => {
        startTakeoverPolling();
        scheduleRefresh();
      });
    }
  }, 5000);
  lockGuardTimer.unref?.();
  scheduleRefresh();
}

async function stepDown(): Promise<void> {
  isPrimary = false;
  lockFreeSince = undefined;
  if (lockGuardTimer) clearInterval(lockGuardTimer);
  lockGuardTimer = undefined;
  if (prefWaitTimer) clearTimeout(prefWaitTimer);
  prefWaitTimer = undefined;
  const b = bridge;
  bridge = undefined;
  // Release the lock BEFORE disposing: a slow/hung WebSocket close must never
  // block another VS Code window (or a reloaded window) from taking over.
  releaseLock();
  if (b instanceof Bridge) {
    try {
      await Promise.race([b.dispose(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    } catch {
      /* ignore */
    }
  }
}

/** Returns the running bridge if this window is primary; otherwise shows a hint and returns undefined. */
async function needBridge(): Promise<Bridge | DaemonClient | undefined> {
  if (bridge) return bridge;
  const lock = readLock();
  const pid = lockPid ?? lock?.pid;
  const owner = primaryWindowLabel(pid);
  vscode.window.showWarningMessage(
    `飞书连接目前由 ${owner} 持有${pid ? `（PID ${pid}）` : ''}。` +
      '点状态栏或侧边栏的「把飞书连接切到本窗口」即可切过来。',
  );
  return undefined;
}

// ---------------------------------------------------------------------------
// UI helpers

function scheduleRefresh(): void {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    treeProvider?.refresh();
    updateStatusBar();
  }, 120);
}

function updateStatusBar(): void {
  if (!statusBarItem) return;
  if (!bridge) {
    const lock = readLock();
    const pid = lockPid ?? lock?.pid;
    const owner = primaryWindowLabel(pid);
    statusBarItem.text = '$(radio-tower) 飞书桥: 已连接';
    statusBarItem.tooltip = `飞书桥已连接 —— 长连接目前由 ${owner} 持有，本窗口共享同一个连接：\n派发到本窗口工作区的任务照常执行并推送飞书。\n👉 点击这里可把飞书连接切到本窗口（再点另一个窗口的状态栏可切回去）。`;
    statusBarItem.backgroundColor = undefined;
    statusBarItem.show();
    return;
  }
  const state = bridge.connState;
  const map: Record<string, string> = {
    connected: '$(radio-tower) 飞书桥: 已连接',
    mock: '$(beaker) 飞书桥: 模拟模式',
    connecting: '$(sync~spin) 飞书桥: 连接中',
    error: '$(warning) 飞书桥: 连接异常',
    unconfigured: '$(plug) 飞书桥: 未配置',
    stopped: '$(debug-stop) 飞书桥: 已停止',
  };
  statusBarItem.text = map[state] ?? `$(radio-tower) 飞书桥: ${state}`;
  const detail = bridge.connError || bridge.connDetail || '';
  const counts = bridge.tasks.counts();
  statusBarItem.tooltip =
    `Agent 飞书桥 · ${stateLabel(state)}${detail ? `（${detail}）` : ''}\n` +
    `${daemonClient ? `执行核心：daemon PID ${daemonClient.daemonPid ?? '?'}（可热更新）\n` : ''}` +
    `运行中 ${counts.running} · 排队 ${counts.queued}\n点击查看状态与操作`;
  statusBarItem.backgroundColor =
    state === 'error' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusBarItem.show();
}

function describeTask(t: Task, expanded = false): string {
  const meta = statusMeta(t.status);
  const dur = t.startedAt ? formatDuration((t.endedAt ?? Date.now()) - t.startedAt) : '-';
  return `#${t.id} ${meta.emoji} ${meta.label} · ${t.agent} · ${t.workspaceName} · ${dur}${expanded ? ` · ${firstLine(t.prompt, 60)}` : ''}`;
}

class TasksTreeProvider implements vscode.TreeDataProvider<NodeInfo> {
  private emitter = new vscode.EventEmitter<NodeInfo | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(node: NodeInfo): vscode.TreeItem {
    const state = node.children?.length
      ? node.expanded === false
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded
      : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(node.label, state);
    item.id = node.id;
    item.description = node.description;
    item.tooltip = node.tooltip;
    item.iconPath = node.icon;
    item.contextValue = node.contextValue;
    item.command = node.command;
    return item;
  }

  getChildren(node?: NodeInfo): NodeInfo[] {
    return node ? node.children ?? [] : this.buildRoot();
  }

  private taskNode(t: Task): NodeInfo {
    const meta = statusMeta(t.status);
    let icon: vscode.ThemeIcon;
    if (t.status === 'running') icon = new vscode.ThemeIcon('sync~spin');
    else if (t.status === 'queued') icon = new vscode.ThemeIcon('clock');
    else if (t.status === 'succeeded') icon = new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
    else if (t.status === 'failed') icon = new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    else icon = new vscode.ThemeIcon('debug-stop');

    const dur = t.startedAt ? formatDuration((t.endedAt ?? Date.now()) - t.startedAt) : '';
    const tooltipLines = [
      `#${t.id} ${meta.emoji} ${meta.label}`,
      `工作区：${t.workspaceName}（${t.workspace}）`,
      `Agent：${t.agent} · 来源：${t.source}`,
      `任务：${truncate(t.prompt, 300)}`,
      t.progress ? `进度：${truncate(t.progress, 200)}` : '',
      t.error ? `错误：${truncate(t.error, 300)}` : '',
    ].filter(Boolean);
    return {
      id: `task:${t.id}`,
      label: `#${t.id} ${firstLine(t.prompt, 42)}`,
      description: `${meta.label} · ${t.workspaceName} · ${t.agent}${dur ? ` · ${dur}` : ''}`,
      tooltip: new vscode.MarkdownString(tooltipLines.join('\n\n')),
      icon,
      contextValue: t.status === 'running' || t.status === 'queued' ? 'taskRunning' : 'taskFinished',
      command: { command: 'agentFeishuBridge.task.open', title: '查看任务详情', arguments: [t.id] },
      taskId: t.id,
    };
  }

  private buildRoot(): NodeInfo[] {
    const workspaces = getWorkspaces();
    if (!bridge) {
      const lock = readLock();
      const pid = lockPid ?? lock?.pid;
      const owner = primaryWindowLabel(pid);
      const children: NodeInfo[] = [
        {
          id: 'standby:takeover',
          label: '把飞书连接切到本窗口',
          description: `当前由 ${owner} 持有（PID ${pid ?? '?'}）· 点击切换`,
          icon: new vscode.ThemeIcon('arrow-swap'),
          command: { command: 'agentFeishuBridge.takeover', title: '把飞书连接切到本窗口' },
        },
        {
          id: 'standby:exec',
          label: '执行服务',
          description: windowAgent?.port
            ? `${localWindowId} · 127.0.0.1:${windowAgent.port}`
            : '未启动',
          icon: new vscode.ThemeIcon('server-process'),
        },
        ...workspaces.map((w) => ({
          id: `ws:${w.path}`,
          label: `工作区 · ${w.name}`,
          description: w.path,
          icon: new vscode.ThemeIcon('folder'),
        })),
      ];
      return [
        {
          id: 'standby',
          label: '飞书桥：已连接',
          description: `共享 ${owner} 的连接 · 本窗口任务照常执行与推送`,
          icon: new vscode.ThemeIcon('radio-tower', new vscode.ThemeColor('testing.iconPassed')),
          expanded: true,
          children,
        },
      ];
    }
    const settings = readSettings(appSecretValue);
    const state = bridge.connState;
    const detail = bridge.connError || bridge.connDetail;
    const counts = bridge.tasks.counts();

    const statusChildren: NodeInfo[] = [
      {
        id: 'info:connection',
        label: '连接详情',
        description: detail || (bridge.transport?.kind ?? '未配置'),
        icon: new vscode.ThemeIcon('comment'),
      },
      {
        id: 'info:api',
        label: '本地 CLI API',
        description: bridge.apiServer ? `http://127.0.0.1:${bridge.apiServer.port}` : '未启动',
        icon: new vscode.ThemeIcon('plug'),
      },
      {
        id: 'info:agent',
        label: '默认 Agent',
        description: `${settings.agent}（claude / codex / antigravity / custom）`,
        icon: new vscode.ThemeIcon('hubot'),
      },
      daemonClient
        ? {
            id: 'info:lock',
            label: '执行核心（daemon）',
            description: `PID ${daemonClient.daemonPid ?? '?'} · 可热更新`,
            icon: new vscode.ThemeIcon('server-process'),
          }
        : {
            id: 'info:lock',
            label: '主窗口',
            description: `PID ${process.pid}`,
            icon: new vscode.ThemeIcon('window'),
          },
      {
        id: 'info:version',
        label: '版本',
        description: `v${daemonClient?.version || BRIDGE_VERSION}`,
        icon: new vscode.ThemeIcon('info'),
      },
    ];
    for (const w of workspaces) {
      statusChildren.push({
        id: `ws:${w.path}`,
        label: `工作区 · ${w.name}`,
        description: w.path,
        icon: new vscode.ThemeIcon('folder'),
      });
    }

    const statusIcon =
      state === 'connected'
        ? new vscode.ThemeIcon('radio-tower', new vscode.ThemeColor('testing.iconPassed'))
        : state === 'mock'
          ? new vscode.ThemeIcon('beaker')
          : state === 'connecting'
            ? new vscode.ThemeIcon('sync~spin')
            : state === 'error'
              ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconFailed'))
              : new vscode.ThemeIcon('plug');

    const root: NodeInfo[] = [
      {
        id: 'status',
        label: `飞书连接：${stateLabel(state)}`,
        description: `${bridge.transport?.kind ?? '未配置'} · 任务 运行中 ${counts.running} / 排队 ${counts.queued}`,
        tooltip: detail || undefined,
        icon: statusIcon,
        expanded: true,
        children: statusChildren,
      },
    ];

    const all = [...bridge.tasks.tasks].sort((a, b) => b.id - a.id);
    const running = all.filter((t) => t.status === 'running');
    const queued = all.filter((t) => t.status === 'queued');
    const finished = all.filter((t) => t.status !== 'running' && t.status !== 'queued').slice(0, 15);

    if (running.length) {
      root.push({
        id: 'group:running',
        label: `运行中 (${running.length})`,
        icon: new vscode.ThemeIcon('play'),
        expanded: true,
        children: running.map((t) => this.taskNode(t)),
      });
    }
    if (queued.length) {
      root.push({
        id: 'group:queued',
        label: `排队中 (${queued.length})`,
        icon: new vscode.ThemeIcon('list-ordered'),
        expanded: true,
        children: queued.map((t) => this.taskNode(t)),
      });
    }
    if (finished.length) {
      root.push({
        id: 'group:finished',
        label: `最近任务 (${finished.length})`,
        icon: new vscode.ThemeIcon('history'),
        expanded: true,
        children: finished.map((t) => this.taskNode(t)),
      });
    }
    if (!all.length) {
      root.push({
        id: 'empty',
        label: '还没有任务',
        description: '在飞书给机器人发一段文字即可派发',
        icon: new vscode.ThemeIcon('lightbulb'),
      });
    }
    return root;
  }
}

function taskIdFromArg(arg: unknown): number | undefined {
  if (typeof arg === 'number' && Number.isInteger(arg)) return arg;
  if (arg && typeof arg === 'object') {
    const obj = arg as { taskId?: unknown; id?: unknown };
    if (typeof obj.taskId === 'number') return obj.taskId;
    if (typeof obj.id === 'string') {
      const m = /^task:(\d+)$/.exec(obj.id);
      if (m) return Number(m[1]);
    }
  }
  return undefined;
}

async function pickTask(b: Bridge | DaemonClient, placeHolder: string, filter: (t: Task) => boolean): Promise<Task | undefined> {
  const tasks = [...b.tasks.tasks].filter(filter).sort((a, b) => b.id - a.id).slice(0, 30);
  if (!tasks.length) return undefined;
  if (tasks.length === 1) return tasks[0];
  const picked = await vscode.window.showQuickPick(
    tasks.map((t) => ({ label: describeTask(t, true), description: t.status, task: t })),
    { title: placeHolder, ignoreFocusOut: true },
  );
  return picked?.task;
}

async function openTaskDetail(b: Bridge | DaemonClient, id: number): Promise<void> {
  let t = b.tasks.getTask(id);
  let log = '';
  if (daemonClient) {
    const detail = await daemonClient.getTaskDetail(id);
    if (detail) {
      t = detail.task;
      log = detail.log;
    }
  } else if (t) {
    log = b.tasks.getLog(t);
  }
  if (!t) {
    vscode.window.showWarningMessage(`找不到任务 #${id}`);
    return;
  }
  const meta = statusMeta(t.status);
  const lines: string[] = [
    `# 任务 #${t.id} · ${meta.emoji} ${meta.label}`,
    '',
    `- **工作区**：${t.workspaceName}（\`${t.workspace}\`）`,
    `- **Agent**：\`${t.agent}\``,
    `- **来源**：${t.source === 'feishu' ? '飞书' : t.source === 'cli' ? '命令行' : 'VS Code'}`,
    `- **创建时间**：${formatClock(t.createdAt)}`,
    `- **开始时间**：${t.startedAt ? formatClock(t.startedAt) : '-'}`,
    `- **结束时间**：${t.endedAt ? formatClock(t.endedAt) : '-'}`,
    ...(t.startedAt ? [`- **耗时**：${formatDuration((t.endedAt ?? Date.now()) - t.startedAt)}`] : []),
    ...(t.exitCode !== undefined && t.exitCode !== null ? [`- **退出码**：${t.exitCode}`] : []),
    ...(t.chatId ? [`- **飞书会话**：\`${t.chatId}\``] : []),
    ...(t.cardMessageId ? [`- **飞书卡片**：\`${t.cardMessageId}\``] : []),
    '',
    '## 任务内容',
    '',
    t.prompt,
    '',
  ];
  if (t.status === 'running' && t.progress) lines.push('## 当前进度', '', t.progress, '');
  if (t.error) lines.push('## 错误', '', '```text', t.error, '```', '');
  if (t.result && t.status !== 'failed') lines.push('## 结果', '', t.result, '');
  lines.push('## 日志', '', '```text', log, '```', '');
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: lines.join('\n') });
  await vscode.window.showTextDocument(doc, { preview: true });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (process.env.FEISHU_BRIDGE_HOME) {
    bridgeHomeDir = process.env.FEISHU_BRIDGE_HOME;
  } else {
    const profile = detectProfile();
    bridgeHomeDir = profile
      ? path.join(os.homedir(), `.feishu-vscode-bridge-${profile}`)
      : path.join(os.homedir(), '.feishu-vscode-bridge');
  }
  try {
    fs.mkdirSync(bridgeHomeDir, { recursive: true });
  } catch {
    /* ignore */
  }
  const logFile = path.join(bridgeHomeDir, 'bridge.log');
  outputChannel = vscode.window.createOutputChannel('Agent 飞书桥');
  logFn = (line: string): void => {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const text = `[${stamp}] ${line}`;
    outputChannel?.appendLine(text);
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 3_000_000) fs.writeFileSync(logFile, '', 'utf8');
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  };
  const log = logFn;

  lockNonce = crypto.randomBytes(8).toString('hex');
  appSecretValue = (await context.secrets.get(SECRET_KEY)) ?? '';

  // Every window registers its workspaces and can execute tasks for the primary window.
  localWindowId = `w-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    windowAgent = new WindowAgent({
      homeDir: bridgeHomeDir,
      windowId: localWindowId,
      getWorkspaces,
      log: (line) => logFn(line),
      deliverClaudeChat: deliverClaudeChatInThisWindow,
    });
    await windowAgent.start();
  } catch (error) {
    logFn(`窗口执行服务启动失败：${errorMessage(error)}`);
    windowAgent = undefined;
  }

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusBarItem.command = 'agentFeishuBridge.showStatus';
  context.subscriptions.push(statusBarItem, outputChannel);

  treeProvider = new TasksTreeProvider();
  context.subscriptions.push(vscode.window.registerTreeDataProvider('agentFeishuBridge.tasks', treeProvider));

  const refreshAll = (): void => {
    treeProvider?.refresh();
    updateStatusBar();
  };

  const cmd = (id: string, handler: (...args: any[]) => any): vscode.Disposable =>
    vscode.commands.registerCommand(id, handler);

  /** One-click switch: make this VS Code window hold the Feishu connection. */
  const takeoverPrimary = async (): Promise<void> => {
    if (daemonClient) {
      vscode.window.showInformationMessage('当前由独立执行核心（daemon）托管飞书连接，无需切换主窗口；如需更新核心请用「重启执行核心」。');
      return;
    }
    if (isPrimary && bridge) {
      vscode.window.showInformationMessage('本窗口已经是持有飞书连接的主窗口。');
      return;
    }
    log('请求接管为主窗口…');
    try {
      writePrimaryPref();
      fs.writeFileSync(
        handoffFile(),
        JSON.stringify({ requesterPid: process.pid, windowId: localWindowId, at: Date.now() }),
        'utf8',
      );
    } catch (error) {
      vscode.window.showErrorMessage(`写入接管请求失败：${errorMessage(error)}`);
      return;
    }
    for (let i = 0; i < 24 && !isPrimary; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const lock = readLock();
      if (!lock || !pidAlive(lock.pid) || lock.pid === process.pid) {
        await becomePrimary();
      }
    }
    if (isPrimary) {
      try {
        fs.unlinkSync(handoffFile());
      } catch {
        /* ignore */
      }
      vscode.window.showInformationMessage('✅ 本窗口已接管为主窗口（飞书连接已连到本窗口）。');
    } else {
      vscode.window.showWarningMessage('接管超时：另一个窗口没有响应，可尝试关闭它或在那边重载窗口。');
    }
    refreshAll();
  };

  context.subscriptions.push(
    cmd('agentFeishuBridge.refresh', () => {
      refreshAll();
      log('已刷新任务视图');
    }),

    cmd('agentFeishuBridge.showLog', () => {
      try {
        if (fs.existsSync(logFile)) {
          const stat = fs.statSync(logFile);
          const size = Math.min(stat.size, 200_000);
          const fd = fs.openSync(logFile, 'r');
          const buf = Buffer.alloc(size);
          try {
            fs.readSync(fd, buf, 0, size, stat.size - size);
          } finally {
            fs.closeSync(fd);
          }
          const text = buf.toString('utf8');
          const lines = text.split(/\r?\n/);
          if (size < stat.size) lines.shift();
          outputChannel?.clear();
          outputChannel?.append(lines.join('\n'));
        }
      } catch {
        /* fall back to existing output */
      }
      outputChannel?.show(true);
    }),

    cmd('agentFeishuBridge.restartDaemon', async () => {
      if (!daemonClient) {
        vscode.window.showInformationMessage('当前使用内嵌执行核心，不需要重启执行核心；修改扩展代码需重载窗口。');
        return;
      }
      const counts = daemonClient.tasks.counts();
      if (counts.running > 0 || counts.queued > 0) {
        const picked = await vscode.window.showWarningMessage(
          `当前有 ${counts.running} 个运行中 / ${counts.queued} 个排队任务，重启执行核心会中断它们。`,
          { modal: true },
          '仍要重启',
        );
        if (picked !== '仍要重启') return;
      }
      const ok = await restartDaemonProcess('手动重启');
      if (ok) vscode.window.showInformationMessage('执行核心已热重启（未重载 VS Code）。');
      else vscode.window.showErrorMessage('执行核心重启失败，请查看日志。');
    }),

    cmd('agentFeishuBridge.takeover', () => takeoverPrimary()),

    cmd('agentFeishuBridge.setupQr', async () => {
      if (!bridge || !isPrimary) {
        const b = await needBridge();
        if (!b) return;
      }
      const controller = new AbortController();
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: '飞书桥 · 扫码创建飞书应用',
          cancellable: true,
        },
        async (progress, token) => {
          token.onCancellationRequested(() => controller.abort());
          progress.report({ message: '正在生成确认链接…' });
          return setupAppViaQr({
            homeDir: bridgeHomeDir,
            brand: 'feishu',
            signal: controller.signal,
            log: (line) => log(line),
            onQRCodeReady: (info) => {
              log(`扫码创建应用确认链接（${Math.round(info.expireIn / 60)} 分钟内有效）：${info.url}`);
              progress.report({ message: '已打开飞书确认页面，请在浏览器/飞书里确认创建应用…' });
              void vscode.env.openExternal(vscode.Uri.parse(info.url));
            },
            onStatusChange: (info) => {
              if (info.status === 'domain_switched') progress.report({ message: '识别到国际版租户，已切换域名继续…' });
            },
          });
        },
      );
      if (!result.ok) {
        vscode.window.showErrorMessage(`创建应用失败：${result.error ?? '未知错误'}`);
        return;
      }
      // Keep settings / SecretStorage in sync so they don't shadow the new credentials.
      const cfg = vscode.workspace.getConfiguration('feishuBridge');
      await cfg.update('appId', result.appId, vscode.ConfigurationTarget.Global);
      if (result.appSecret) {
        await context.secrets.store(SECRET_KEY, result.appSecret);
        appSecretValue = result.appSecret;
      }
      await applyBridgeSettings();
      refreshAll();
      const warnings = result.warnings?.length ? `\n注意：${result.warnings.join('；')}` : '';
      vscode.window.showInformationMessage(
        `✅ 飞书应用已创建并保存${result.botName ? `：${result.botName}` : ''}（App ID: ${result.appId}）。` +
          `现在去飞书搜索「${result.botName || '新机器人'}」给它发消息即可。${warnings}`,
      );
    }),

    cmd('agentFeishuBridge.configure', async () => {
      const cfg = vscode.workspace.getConfiguration('feishuBridge');
      const cur = readSettings(appSecretValue);
      const appId = await vscode.window.showInputBox({
        title: '飞书桥 · 1/3：App ID',
        prompt: '飞书开放平台 → 你的应用 → 凭证与基础信息 → App ID（cli_ 开头）',
        value: cur.appId,
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim() ? undefined : 'App ID 不能为空'),
      });
      if (appId === undefined) return;
      const secretInput = await vscode.window.showInputBox({
        title: '飞书桥 · 2/3：App Secret',
        prompt: cur.appSecret ? 'App Secret 已保存，留空表示保持不变' : '飞书开放平台 → 凭证与基础信息 → App Secret',
        password: true,
        ignoreFocusOut: true,
      });
      if (secretInput === undefined) return;
      const secret = secretInput.trim() || cur.appSecret;
      if (!secret) {
        vscode.window.showErrorMessage('需要填写 App Secret');
        return;
      }
      const idsInput = await vscode.window.showInputBox({
        title: '飞书桥 · 3/3：允许的用户 open_id（逗号分隔）',
        prompt: '只填你自己的 open_id；留空的话，给机器人发消息时它会回复你的 open_id',
        value: cur.allowedOpenIds.join(', '),
        ignoreFocusOut: true,
      });
      if (idsInput === undefined) return;
      const ids = idsInput
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      await context.secrets.store(SECRET_KEY, secret);
      appSecretValue = secret;
      const target = vscode.ConfigurationTarget.Global;
      await cfg.update('appId', appId.trim(), target);
      await cfg.update('allowedOpenIds', ids, target);

      if (cur.transport === 'mock') {
        vscode.window.showInformationMessage(
          '配置已保存。注意：当前 feishuBridge.transport 为 mock（模拟模式），要真正连接飞书请把它改成 openapi。',
        );
      }
      const verify = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '正在验证飞书应用凭证…' },
        () => verifyCredentials({ appId: appId.trim(), appSecret: secret, domain: cur.domain }),
      );
      if (verify.ok) {
        vscode.window.showInformationMessage(
          `✅ 飞书应用凭证有效${verify.botName ? `（机器人：${verify.botName}）` : ''}。` +
            `${ids.length ? '' : '现在去飞书给机器人发一条消息（例如 /help），它会回复你的 open_id，再填回设置即可。'}请确认飞书后台已开启长连接事件订阅。`,
        );
      } else {
        vscode.window.showWarningMessage(`⚠️ 凭证验证失败：${verify.error}。设置已保存，修正后可运行「飞书桥: 测试连接」。`);
      }
      await applyBridgeSettings();
      refreshAll();
    }),

    cmd('agentFeishuBridge.testConnection', async () => {
      const b = await needBridge();
      if (!b) return;
      const settings = readSettings(appSecretValue);
      if (settings.transport === 'mock') {
        try {
          const r = await b.notify({
            title: '连接测试（模拟模式）',
            body: '这是一条测试消息，已写入本地 mock-outbox.jsonl。',
            level: 'success',
            workspace: activeWorkspacePath(),
          });
          vscode.window.showInformationMessage(`🧪 模拟模式正常，已记录（${r.messageId ?? 'ok'}）。`);
        } catch (error) {
          vscode.window.showErrorMessage(`测试失败：${errorMessage(error)}`);
        }
        return;
      }
      if (!settings.appId || !settings.appSecret) {
        vscode.window.showWarningMessage('还没有配置 App ID / App Secret，请先运行「飞书桥: 配置飞书应用」。');
        return;
      }
      const verify = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '正在验证飞书应用凭证…' },
        () => verifyCredentials({ appId: settings.appId, appSecret: settings.appSecret, domain: settings.domain }),
      );
      if (!verify.ok) {
        vscode.window.showErrorMessage(`❌ 凭证验证失败：${verify.error}`);
        return;
      }
      try {
        await b.notify({
          title: '飞书桥连接测试',
          body: `VS Code 已连通飞书 ✅\n机器人：${verify.botName || '(未知)'}\n时间：${formatClock(Date.now())}`,
          level: 'success',
          workspace: activeWorkspacePath(),
        });
        vscode.window.showInformationMessage(
          `✅ 验证通过${verify.botName ? `（机器人：${verify.botName}）` : ''}，并已发送测试消息到飞书。`,
        );
      } catch (error) {
        vscode.window.showWarningMessage(
          `凭证有效，但发送消息失败：${errorMessage(error)}\n请检查 allowedOpenIds / defaultReceiveId，以及应用是否已开通机器人发消息权限并发布版本。`,
        );
      }
    }),

    cmd('agentFeishuBridge.sendMessage', async () => {
      const b = await needBridge();
      if (!b) return;
      const title = await vscode.window.showInputBox({
        title: '发送到飞书 · 标题',
        value: '来自 VS Code 的消息',
        ignoreFocusOut: true,
      });
      if (title === undefined) return;
      const body = await vscode.window.showInputBox({
        title: '发送到飞书 · 内容',
        prompt: '支持简单 Markdown',
        ignoreFocusOut: true,
      });
      if (body === undefined || !body.trim()) return;
      try {
        const r = await b.notify({
          title: title.trim() || '来自 VS Code 的消息',
          body: body.trim(),
          level: 'info',
          workspace: activeWorkspacePath(),
        });
        vscode.window.showInformationMessage(`已发送到飞书${r.messageId ? `（${r.messageId}）` : ''}`);
      } catch (error) {
        vscode.window.showErrorMessage(`发送失败：${errorMessage(error)}`);
      }
    }),

    cmd('agentFeishuBridge.newTask', async () => {
      const b = await needBridge();
      if (!b) return;
      const workspaces = getWorkspaces();
      if (!workspaces.length) {
        vscode.window.showWarningMessage('请先在 VS Code 中打开一个项目文件夹。');
        return;
      }
      let workspacePath: string | undefined;
      if (workspaces.length > 1) {
        const picked = await vscode.window.showQuickPick(
          workspaces.map((w) => ({ label: w.name, description: w.path, path: w.path })),
          { title: '选择工作区', ignoreFocusOut: true },
        );
        if (!picked) return;
        workspacePath = picked.path;
      } else {
        workspacePath = workspaces[0].path;
      }
      const settings = readSettings(appSecretValue);
      const agentPick = await vscode.window.showQuickPick(
        ['claude', 'codex', 'antigravity', 'custom'].map((a) => ({ label: a, description: a === settings.agent ? '默认' : '' })),
        { title: '选择 Agent', ignoreFocusOut: true },
      );
      if (!agentPick) return;
      const prompt = await vscode.window.showInputBox({
        title: '新建 Agent 任务',
        prompt: '描述要交给 Agent 完成的任务',
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim() ? undefined : '任务内容不能为空'),
      });
      if (!prompt || !prompt.trim()) return;
      try {
        const task = await b.dispatchLocalTask(prompt.trim(), {
          workspace: workspacePath,
          agent: agentPick.label,
          source: 'vscode',
        });
        vscode.window.showInformationMessage(
          `已提交任务 #${task.id}（${task.workspaceName} · ${task.agent}）。${b.canNotify() ? '状态会推送到飞书。' : '当前未连接飞书，仅在本地运行。'}`,
        );
      } catch (error) {
        vscode.window.showErrorMessage(`提交失败：${errorMessage(error)}`);
      }
    }),

    cmd('agentFeishuBridge.restart', async () => {
      const b = await needBridge();
      if (!b) return;
      log('手动重启飞书连接…');
      await b.restartTransport();
      refreshAll();
      vscode.window.showInformationMessage(`已重启连接：${stateLabel(b.connState)}`);
    }),

    cmd('agentFeishuBridge.simulateMessage', async () => {
      const b = await needBridge();
      if (!b) return;
      const settings = readSettings(appSecretValue);
      if (settings.transport !== 'mock') {
        vscode.window.showWarningMessage('只有模拟模式（feishuBridge.transport = "mock"）才能模拟收到消息。');
        return;
      }
      const text = await vscode.window.showInputBox({
        title: '模拟收到飞书消息',
        prompt: '输入用户发给机器人的文字（例如 /help 或 一个任务）',
        value: '/status',
        ignoreFocusOut: true,
      });
      if (text === undefined) return;
      await b.handleIncomingMessage({
        messageId: `mock-vscode-${Date.now()}`,
        chatId: 'mock-chat',
        chatType: 'p2p',
        senderOpenId: settings.allowedOpenIds[0] ?? 'ou_mock_user',
        text: text.trim(),
        mentionedBot: true,
      });
      vscode.window.showInformationMessage('已模拟收到一条飞书消息，发出的卡片记录在日志和 mock-outbox.jsonl 中。');
    }),

    cmd('agentFeishuBridge.showStatus', async () => {
      const b = bridge;
      if (!b) {
        // Single click on an execution window's status bar switches the Feishu connection here.
        await takeoverPrimary();
        return;
      }
      const s = (await b.getStatus()) as any;
      const summary = [
        `连接：${stateLabel(b.connState)}（${s.connection?.transport}）${s.connection?.error ? ` · ${s.connection.error}` : s.connection?.detail ? ` · ${s.connection.detail}` : ''}`,
        `本地 CLI API：${b.apiServer ? `http://127.0.0.1:${b.apiServer.port}` : '未启动'}`,
        `默认 Agent：${s.agent}`,
        `工作区：${s.workspaces?.length ? s.workspaces.map((w: WorkspaceInfo) => `${w.name} (${w.path})`).join('；') : '（未打开）'}`,
        `任务：运行中 ${s.counts?.running ?? 0} · 排队 ${s.counts?.queued ?? 0}`,
      ].join('\n');
      type PickItem = vscode.QuickPickItem & { command?: string; copy?: string };
      const items: PickItem[] = [
        { label: '$(gear) 配置飞书应用', command: 'agentFeishuBridge.configure' },
        { label: '$(plug) 测试连接', command: 'agentFeishuBridge.testConnection' },
        { label: '$(debug-restart) 重启连接', command: 'agentFeishuBridge.restart' },
        ...(daemonClient
          ? [{ label: '$(sync) 重启执行核心（热更新）', command: 'agentFeishuBridge.restartDaemon' }]
          : []),
        { label: '$(add) 新建 Agent 任务', command: 'agentFeishuBridge.newTask' },
        { label: '$(send) 发送消息到飞书', command: 'agentFeishuBridge.sendMessage' },
        { label: '$(output) 打开日志', command: 'agentFeishuBridge.showLog' },
        { label: '$(copy) 复制状态摘要', copy: summary },
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: 'Agent 飞书桥',
        placeHolder: `${stateLabel(b.connState)} · 工作区 ${s.workspaces?.length ?? 0} · 运行中 ${s.counts?.running ?? 0} · 排队 ${s.counts?.queued ?? 0}`,
        ignoreFocusOut: true,
      });
      if (!picked) return;
      if (picked.copy) {
        await vscode.env.clipboard.writeText(picked.copy);
        vscode.window.showInformationMessage('已复制状态摘要');
      } else if (picked.command) {
        await vscode.commands.executeCommand(picked.command);
      }
    }),

    cmd('agentFeishuBridge.task.open', async (arg?: unknown) => {
      const b = await needBridge();
      if (!b) return;
      let id = taskIdFromArg(arg);
      if (id === undefined) {
        const t = await pickTask(b, '选择要查看的任务', () => true);
        id = t?.id;
      }
      if (id === undefined) return;
      await openTaskDetail(b, id);
    }),

    cmd('agentFeishuBridge.task.stop', async (arg?: unknown) => {
      const b = await needBridge();
      if (!b) return;
      let id = taskIdFromArg(arg);
      if (id === undefined) {
        const t = await pickTask(b, '选择要停止的任务', (t) => t.status === 'running' || t.status === 'queued');
        id = t?.id;
      }
      if (id === undefined) {
        vscode.window.showInformationMessage('当前没有运行中或排队中的任务。');
        return;
      }
      const r = await b.stopTask(id);
      if (r.ok) vscode.window.showInformationMessage(r.message);
      else vscode.window.showWarningMessage(r.message);
    }),

    cmd('agentFeishuBridge.task.retry', async (arg?: unknown) => {
      const b = await needBridge();
      if (!b) return;
      let id = taskIdFromArg(arg);
      if (id === undefined) {
        const t = await pickTask(b, '选择要重试的任务', (t) => t.status !== 'running' && t.status !== 'queued');
        id = t?.id;
      }
      if (id === undefined) return;
      try {
        const newTask = await b.retryTaskById(id);
        if (!newTask) {
          vscode.window.showWarningMessage(`找不到任务 #${id}`);
          return;
        }
        vscode.window.showInformationMessage(`已重新提交为任务 #${newTask.id}`);
      } catch (error) {
        vscode.window.showErrorMessage(`重试失败：${errorMessage(error)}`);
      }
    }),
  );

  // React to configuration / workspace changes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('feishuBridge')) return;
      log('检测到配置变更，正在应用…');
      void applyBridgeSettings().then(() => refreshAll());
      refreshAll();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      log(`工作区变更：${getWorkspaces().map((w) => w.path).join(', ') || '(无)'}`);
      windowAgent?.updateWorkspaces();
      refreshAll();
    }),
  );

  // Notify about VS Code's own tasks (tasks.json / terminal tasks).
  const notifyTaskProcess = async (
    kind: 'start' | 'end',
    e: vscode.TaskProcessEndEvent | vscode.TaskProcessStartEvent,
  ): Promise<void> => {
    const b = bridge;
    if (!b) return;
    const mode = readSettings(appSecretValue).notifyVsCodeTaskEvents;
    if (mode === 'off') return;
    if (!b.canNotify()) return;
    const taskName = e.execution.task.name;
    const source = e.execution.task.source;
    const scope: any = (e.execution.task as any).scope;
    const workspacePath =
      scope && typeof scope === 'object' && scope.uri && typeof scope.uri.fsPath === 'string'
        ? String(scope.uri.fsPath)
        : activeWorkspacePath();
    if (kind === 'start') {
      if (mode !== 'all') return;
      const startEvent = e as vscode.TaskProcessStartEvent;
      try {
        await b.notify({
          title: `VS Code 任务开始：${taskName}`,
          body: `来源：${source}${startEvent.processId ? ` · PID ${startEvent.processId}` : ''}`,
          level: 'info',
          workspace: workspacePath,
          taskSummary: taskName,
        });
      } catch (error) {
        log(`通知 VS Code 任务开始失败：${errorMessage(error)}`);
      }
      return;
    }
    const endEvent = e as vscode.TaskProcessEndEvent;
    const exitCode = endEvent.exitCode;
    const failed = typeof exitCode === 'number' && exitCode !== 0;
    if (mode === 'failures' && !failed) return;
    try {
      await b.notify({
        title: failed ? `VS Code 任务失败：${taskName}` : `VS Code 任务完成：${taskName}`,
        body: `来源：${source}\n退出码：${exitCode ?? '未知'}`,
        level: failed ? 'error' : 'success',
        workspace: workspacePath,
        taskSummary: taskName,
      });
    } catch (error) {
      log(`通知 VS Code 任务结束失败：${errorMessage(error)}`);
    }
  };
  context.subscriptions.push(
    vscode.tasks.onDidStartTaskProcess((e) => void notifyTaskProcess('start', e)),
    vscode.tasks.onDidEndTaskProcess((e) => void notifyTaskProcess('end', e)),
  );

  // Reload credentials / allowlist when `credentials.json` changes on disk.
  const credentialsPath = path.join(bridgeHomeDir, 'credentials.json');
  fs.watchFile(credentialsPath, { interval: 1500 }, (curr, prev) => {
    if (curr.mtimeMs === prev.mtimeMs) return;
    if (credChangeTimer) clearTimeout(credChangeTimer);
    credChangeTimer = setTimeout(() => {
      credChangeTimer = undefined;
      logFn('credentials.json 已变化，重新加载飞书凭证 / 白名单');
      void applyBridgeSettings().then(() => refreshAll());
    }, 400);
  });
  context.subscriptions.push({
    dispose: () => {
      fs.unwatchFile(credentialsPath);
      if (credChangeTimer) clearTimeout(credChangeTimer);
      credChangeTimer = undefined;
    },
  });

  // Prefer the standalone execution core (daemon/sidecar): it can be restarted
  // independently for hot updates without reloading any VS Code window.
  let daemonMode = false;
  if (daemonEnabled()) {
    daemonMode = await ensureDaemonRunning();
    if (daemonMode && daemonClient) {
      bridge = daemonClient;
      isPrimary = true;
      daemonClient.startPolling(handleDaemonUpdate, 1500);
      watchDaemonScript();
      try {
        const settings = syncDaemonSettingsFile();
        await daemonClient.updateSettings(settings);
      } catch (error) {
        log(`同步设置到执行核心失败：${errorMessage(error)}`);
      }
    } else {
      log('执行核心不可用，回退到内嵌模式');
    }
  }
  if (!daemonMode) {
    // Embedded mode: become primary or wait for the primary window to go away.
    await becomePrimary();
    if (!isPrimary) startTakeoverPolling();
    handoffTimer = setInterval(() => void handleHandoffRequest(), 2000);
    handoffTimer.unref?.();
    log(
      `Agent 飞书桥 v${BRIDGE_VERSION} 已${isPrimary ? '启动（主窗口）' : '待命（另一个窗口正在运行）'} · home=${bridgeHomeDir} · 工作区=${getWorkspaces().map((w) => w.name).join(', ') || '(无)'}`,
    );
    refreshAll();
    // A freshly loaded window takes over the shared Feishu connection automatically when the
    // current holder is idle, so the window you just reloaded/opened is the one holding it.
    if (!isPrimary) {
      if (primaryHasActiveTasks()) {
        log('主窗口当前有任务运行中，本窗口保持共享连接（需要时可点「把飞书连接切到本窗口」手动切换）');
      } else if (getWorkspaces().length) {
        log('本窗口已激活且当前没有运行中的任务，自动把飞书连接切到本窗口…');
        void takeoverPrimary();
      }
    }
  } else {
    try {
      await daemonClient?.refreshNow();
    } catch {
      /* polling will retry */
    }
    log(
      `Agent 飞书桥 v${BRIDGE_VERSION} 已连接执行核心（daemon PID ${daemonClient?.daemonPid ?? '?'}） · home=${bridgeHomeDir} · 工作区=${getWorkspaces().map((w) => w.name).join(', ') || '(无)'}`,
    );
    refreshAll();
  }

  context.subscriptions.push({
    dispose: () => {
      stopping = true;
      if (takeoverTimer) clearInterval(takeoverTimer);
      if (handoffTimer) clearInterval(handoffTimer);
      if (lockGuardTimer) clearInterval(lockGuardTimer);
      if (prefWaitTimer) clearTimeout(prefWaitTimer);
    },
  });
}

export async function deactivate(): Promise<void> {
  stopping = true;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = undefined;
  if (takeoverTimer) clearInterval(takeoverTimer);
  takeoverTimer = undefined;
  if (handoffTimer) clearInterval(handoffTimer);
  handoffTimer = undefined;
  if (lockGuardTimer) clearInterval(lockGuardTimer);
  lockGuardTimer = undefined;
  if (prefWaitTimer) clearTimeout(prefWaitTimer);
  prefWaitTimer = undefined;
  if (daemonClient) {
    // The daemon keeps running across VS Code window reloads; just detach this UI client.
    daemonClient.stopPolling();
    daemonClient = undefined;
    bridge = undefined;
    isPrimary = false;
    if (daemonScriptWatcherPath) {
      fs.unwatchFile(daemonScriptWatcherPath);
      daemonScriptWatcherPath = '';
    }
  } else if (bridge) {
    await stepDown();
  } else if (isPrimary) {
    isPrimary = false;
    releaseLock();
  }
  if (windowAgent) {
    try {
      await windowAgent.stop();
    } catch {
      /* ignore */
    }
    windowAgent = undefined;
  }
}
