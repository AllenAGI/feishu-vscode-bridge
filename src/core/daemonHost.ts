import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Bridge } from './bridge.ts';
import { pidAlive, listWindows } from './registry.ts';
import { execOnWindow, invokeClaudeChatOnWindow } from './remoteExec.ts';
import {
  DEFAULT_SETTINGS,
  TERMINAL_WORKSPACE_KEY,
  TERMINAL_WORKSPACE_NAME,
  type BridgeSettings,
  type QuotedDeliveryRequest,
  type QuotedDeliveryResult,
  type WorkspaceInfo,
} from './types.ts';
import { ensureDirSync, sleep, writeFileAtomicSync } from './util.ts';
import { loadExtraWorkspaces } from './workspaces.ts';

export function daemonSettingsFile(homeDir: string): string {
  return path.join(homeDir, 'data', 'daemon-settings.json');
}

export function daemonHandoffFile(homeDir: string): string {
  return path.join(homeDir, 'handoff.request');
}

interface CredentialsFile {
  appId?: unknown;
  appSecret?: unknown;
  allowedOpenIds?: unknown;
}

export function readCredentialsFile(homeDir: string): { appId?: string; appSecret?: string; allowedOpenIds?: string[] } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(homeDir, 'credentials.json'), 'utf8')) as CredentialsFile;
    return {
      appId: typeof raw.appId === 'string' && raw.appId.trim() ? raw.appId.trim() : undefined,
      appSecret: typeof raw.appSecret === 'string' && raw.appSecret.trim() ? raw.appSecret.trim() : undefined,
      allowedOpenIds: Array.isArray(raw.allowedOpenIds)
        ? raw.allowedOpenIds.map((s) => String(s).trim()).filter(Boolean)
        : undefined,
    };
  } catch {
    return {};
  }
}

export function normalizeBridgeSettings(raw: unknown): BridgeSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const num = (value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const strArray = (value: unknown): string[] =>
    Array.isArray(value) ? [...new Set(value.map((x) => String(x).trim()).filter(Boolean))] : [];
  const idType = ['open_id', 'chat_id', 'user_id', 'email'].includes(r.defaultReceiveIdType)
    ? r.defaultReceiveIdType
    : 'open_id';
  const notifyMode = ['off', 'failures', 'all'].includes(r.notifyVsCodeTaskEvents) ? r.notifyVsCodeTaskEvents : 'failures';
  return {
    ...DEFAULT_SETTINGS,
    transport: r.transport === 'mock' ? 'mock' : 'openapi',
    domain: r.domain === 'lark' ? 'lark' : 'feishu',
    appId: String(r.appId ?? '').trim(),
    appSecret: String(r.appSecret ?? '').trim(),
    allowedOpenIds: strArray(r.allowedOpenIds),
    defaultReceiveId: String(r.defaultReceiveId ?? '').trim(),
    defaultReceiveIdType: idType,
    agent: ['claude', 'codex', 'antigravity', 'custom'].includes(r.agent) ? r.agent : 'claude',
    customCommand: String(r.customCommand ?? DEFAULT_SETTINGS.customCommand) || DEFAULT_SETTINGS.customCommand,
    customArgs: Array.isArray(r.customArgs) ? r.customArgs.map(String) : DEFAULT_SETTINGS.customArgs,
    maxConcurrentTasks: Math.round(num(r.maxConcurrentTasks, DEFAULT_SETTINGS.maxConcurrentTasks, 1, 8)),
    taskTimeoutMinutes: Math.round(num(r.taskTimeoutMinutes, DEFAULT_SETTINGS.taskTimeoutMinutes, 1)),
    progressIntervalSeconds: Math.round(num(r.progressIntervalSeconds, DEFAULT_SETTINGS.progressIntervalSeconds, 1)),
    maxResultChars: Math.round(num(r.maxResultChars, DEFAULT_SETTINGS.maxResultChars, 200)),
    allowGroupChats: !!r.allowGroupChats,
    apiPort: Math.round(num(r.apiPort, DEFAULT_SETTINGS.apiPort, 1024, 65535)),
    notifyVsCodeTaskEvents: notifyMode,
    keepSessionHistory: r.keepSessionHistory !== false,
    requireMentionInGroup: r.requireMentionInGroup !== false,
    notifyChatIds: strArray(r.notifyChatIds),
    notifyFinishMinSeconds: num(r.notifyFinishMinSeconds, DEFAULT_SETTINGS.notifyFinishMinSeconds, 0),
    deliverQuotedToVsCodeChat: r.deliverQuotedToVsCodeChat !== false,
    transcribeVoice: r.transcribeVoice !== false,
    terminalWorkspace: String(r.terminalWorkspace ?? '').trim(),
    askUrgentMode: ['off', 'app', 'sms', 'phone'].includes(String(r.askUrgentMode))
      ? (String(r.askUrgentMode) as BridgeSettings['askUrgentMode'])
      : DEFAULT_SETTINGS.askUrgentMode,
  };
}

/** Settings used by a standalone daemon: daemon-settings.json over credentials.json over defaults. */
export function loadDaemonSettings(homeDir: string): BridgeSettings {
  let fileSettings: Record<string, any> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(daemonSettingsFile(homeDir), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) fileSettings = raw;
  } catch {
    /* no daemon-settings.json yet */
  }
  const cred = readCredentialsFile(homeDir);
  const merged: Record<string, any> = { ...fileSettings };
  if (!merged.appId && cred.appId) merged.appId = cred.appId;
  if (!merged.appSecret && cred.appSecret) merged.appSecret = cred.appSecret;
  const ids = [
    ...(Array.isArray(merged.allowedOpenIds) ? merged.allowedOpenIds : []),
    ...(cred.allowedOpenIds ?? []),
  ];
  merged.allowedOpenIds = [...new Set(ids.map((s: unknown) => String(s).trim()).filter(Boolean))];
  return normalizeBridgeSettings(merged);
}

export function writeDaemonSettings(homeDir: string, settings: BridgeSettings): void {
  const normalized = normalizeBridgeSettings(settings);
  const file = daemonSettingsFile(homeDir);
  ensureDirSync(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  fs.renameSync(tmp, file);
}

export function terminalWorkspaceInfo(homeDir: string, settings: BridgeSettings): WorkspaceInfo {
  let dir = String(settings.terminalWorkspace ?? '').trim();
  if (!dir && homeDir) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(homeDir, 'data', 'terminal-workspace.json'), 'utf8'));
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

function isPathWithin(parent: string, target: string): boolean {
  const p = path.resolve(parent);
  const t = path.resolve(target);
  if (p === t) return true;
  const prefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return t.startsWith(prefix);
}

/** All workspaces visible to the daemon: registered VS Code windows → extra virtual → terminal-cli. */
export function buildDaemonWorkspaces(homeDir: string, settings: BridgeSettings): WorkspaceInfo[] {
  const merged: WorkspaceInfo[] = [];
  const seen = new Set<string>();
  for (const reg of listWindows(homeDir)) {
    for (const w of reg.workspaces ?? []) {
      if (!w?.path) continue;
      const resolved = path.resolve(w.path);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      merged.push({ name: w.name || path.basename(w.path), path: w.path, windowId: reg.windowId });
    }
  }
  for (const w of loadExtraWorkspaces(homeDir)) {
    const resolved = path.resolve(w.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    merged.push(w);
  }
  if (!merged.some((w) => w.virtual && w.name === TERMINAL_WORKSPACE_NAME)) {
    merged.push(terminalWorkspaceInfo(homeDir, settings));
  }
  return merged;
}

export interface DaemonHostOptions {
  homeDir: string;
  log: (line: string) => void;
  /** Exit callback invoked after this many ms with no live VS Code window and no active tasks (0/undefined = never). */
  orphanExitMs?: number;
  onIdleExit?: () => void;
}

/**
 * Standalone execution core (sidecar) that hosts the Bridge outside the VS Code
 * extension host. It can be restarted independently (hot reload) without reloading
 * any VS Code window; extensions only provide WindowAgent task execution and UI.
 */
export class DaemonHost {
  readonly homeDir: string;
  settings: BridgeSettings;
  bridge: Bridge | undefined;
  private opts: DaemonHostOptions;
  private orphanTimer: NodeJS.Timeout | undefined;
  private handoffTimer: NodeJS.Timeout | undefined;
  private orphanSince = 0;
  private disposed = false;

  constructor(opts: DaemonHostOptions) {
    this.opts = opts;
    this.homeDir = opts.homeDir;
    this.settings = loadDaemonSettings(opts.homeDir);
  }

  private log(line: string): void {
    this.opts.log(line);
  }

  private writeHandoff(): void {
    try {
      writeFileAtomicSync(
        daemonHandoffFile(this.homeDir),
        JSON.stringify({ requesterPid: process.pid, windowId: 'daemon', at: Date.now() }),
      );
    } catch {
      /* best effort */
    }
  }

  /**
   * If an older embedded extension window still holds bridge.lock, ask it to step down
   * (the legacy extension polls handoff.request) and wait for the lock to clear.
   */
  private async releaseLegacyPrimary(): Promise<void> {
    const lockFile = path.join(this.homeDir, 'bridge.lock');
    const waitActive = (): boolean => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.homeDir, 'data', 'tasks.json'), 'utf8'));
        const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        return tasks.some((t: any) => t && (t.status === 'running' || t.status === 'queued'));
      } catch {
        return false;
      }
    };
    let waited = 0;
    while (waited < 12_000 && !this.disposed) {
      let lockPid: number | undefined;
      try {
        const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (typeof lock?.pid === 'number' && pidAlive(lock.pid)) lockPid = lock.pid;
      } catch {
        /* no live lock */
      }
      if (!lockPid) {
        try {
          if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
        } catch {
          /* ignore */
        }
        break;
      }
      if (lockPid === process.pid) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          /* ignore */
        }
        break;
      }
      if (waitActive() && waited < 8000) {
        if (waited === 0) this.log(`检测到旧版窗口（PID ${lockPid}）仍有运行中的任务，等待其完成后接管飞书连接…`);
        this.writeHandoff();
        await sleep(400);
        waited += 400;
        continue;
      }
      if (waited === 0) this.log(`检测到旧版窗口（PID ${lockPid}）持有飞书连接，请求其释放…`);
      this.writeHandoff();
      await sleep(400);
      waited += 400;
    }
    if (waited >= 12_000 && !this.disposed) this.log('等待旧版窗口释放飞书连接超时，继续启动执行核心');
  }

  private startLegacyHandoffLoop(): void {
    // Keeps legacy standby windows from reclaiming bridge.lock while the daemon is alive.
    this.writeHandoff();
    this.handoffTimer = setInterval(() => this.writeHandoff(), 15_000);
    this.handoffTimer.unref?.();
  }

  async start(): Promise<void> {
    ensureDirSync(path.join(this.homeDir, 'data'));
    this.settings = loadDaemonSettings(this.homeDir);
    await this.releaseLegacyPrimary();
    this.startLegacyHandoffLoop();
    const bridge = new Bridge({
      homeDir: this.homeDir,
      getSettings: () => this.settings,
      getWorkspaces: () => buildDaemonWorkspaces(this.homeDir, this.settings),
      log: (line) => this.log(line),
      daemon: true,
      onSettingsUpdate: async (patch) => this.updateSettings(patch),
      execRemote: (targetWindowId, request) => {
        const reg = listWindows(this.homeDir, { maxAgeMs: 20_000 }).find((r) => r.windowId === targetWindowId);
        if (!reg) {
          request.onError('执行该工作区的 VS Code 窗口已关闭或不可达');
          return { kill: () => undefined };
        }
        return execOnWindow(reg, request);
      },
      deliverClaudeChat: async (request) => this.deliverClaudeChat(request),
    });
    this.bridge = bridge;
    await bridge.start();
    this.startOrphanWatch();
  }

  private async deliverClaudeChat(request: QuotedDeliveryRequest): Promise<QuotedDeliveryResult> {
    const windows = listWindows(this.homeDir, { maxAgeMs: 20_000 });
    const target = path.resolve(request.workspace);
    const matching = windows.filter((r) => (r.workspaces || []).some((w) => w?.path && isPathWithin(w.path, target)));
    const ordered: typeof windows = [...matching];
    if (request.source === 'terminal') {
      for (const reg of [...windows].reverse()) {
        if (!ordered.some((r) => r.windowId === reg.windowId)) ordered.push(reg);
      }
    }
    if (!ordered.length) {
      return { ok: false, error: `找不到打开工作区 ${path.basename(target)} 的 VS Code 窗口` };
    }
    let lastError = '';
    for (const reg of ordered) {
      const res = await invokeClaudeChatOnWindow(reg, request);
      if (res.ok) return res;
      lastError = res.error || lastError;
    }
    return { ok: false, error: lastError || '投递到 VS Code 窗口失败' };
  }

  async updateSettings(patch: unknown): Promise<void> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    const merged = normalizeBridgeSettings({ ...this.settings, ...(patch as Record<string, unknown>) });
    this.settings = merged;
    try {
      writeDaemonSettings(this.homeDir, merged);
    } catch (error) {
      this.log(`保存执行核心设置失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.bridge) await this.bridge.applySettings();
    this.log('执行核心设置已更新');
  }

  private startOrphanWatch(): void {
    const ms = Number(this.opts.orphanExitMs ?? 0);
    if (!ms || !this.opts.onIdleExit) return;
    this.orphanTimer = setInterval(() => {
      if (this.disposed) return;
      const windows = listWindows(this.homeDir, { maxAgeMs: 20_000 });
      const counts = this.bridge?.tasks.counts() ?? { running: 0, queued: 0 };
      const idle = counts.running === 0 && counts.queued === 0;
      if (!windows.length && idle) {
        if (!this.orphanSince) this.orphanSince = Date.now();
        if (Date.now() - this.orphanSince >= ms) {
          this.log('没有 VS Code 窗口连接且无活动任务，执行核心退出');
          this.opts.onIdleExit?.();
        }
      } else {
        this.orphanSince = 0;
      }
    }, 5000);
    this.orphanTimer.unref?.();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.orphanTimer) clearInterval(this.orphanTimer);
    if (this.handoffTimer) clearInterval(this.handoffTimer);
    this.orphanTimer = undefined;
    this.handoffTimer = undefined;
    try {
      const handoff = daemonHandoffFile(this.homeDir);
      const data = JSON.parse(fs.readFileSync(handoff, 'utf8'));
      if (data?.requesterPid === process.pid) fs.unlinkSync(handoff);
    } catch {
      /* ignore */
    }
    const bridge = this.bridge;
    this.bridge = undefined;
    if (bridge) {
      try {
        await bridge.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}
