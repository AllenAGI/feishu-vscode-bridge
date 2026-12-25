import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/** A live interactive Claude Code session from ~/.claude/sessions/<pid>.json. */
export interface ClaudeSessionRecord {
  pid: number;
  sessionId: string;
  cwd?: string;
  kind?: string;
  /** Interactive session state reported by Claude Code: idle / busy / shell / … */
  status?: string;
  /** Client that owns the interactive process: claude-vscode / cli / … */
  entrypoint?: string;
  /** Local cross-session messaging socket (cc-socks) exposed by Claude Code. */
  messagingSocketPath?: string;
}

/**
 * Find the live interactive Claude Code process for a session id.
 * The session registry is written by Claude Code itself (`~/.claude/sessions/<pid>.json`);
 * matching it lets the extension send keys directly into the terminal that runs that
 * exact conversation instead of starting a second headless resume.
 */
export function findClaudeSessionPid(
  sessionId: string,
  workspace?: string,
  opts: { sessionsDir?: string; procRoot?: string } = {},
): number | undefined {
  return findClaudeSessionRecord(sessionId, workspace, opts)?.pid;
}

/** List all live interactive Claude Code session records for a session id (newest first). */
export function listClaudeSessionRecords(
  sessionId: string,
  workspace?: string,
  opts: { sessionsDir?: string } = {},
): ClaudeSessionRecord[] {
  const id = String(sessionId ?? '').trim();
  if (!id) return [];
  const sessionsDir = opts.sessionsDir ?? path.join(os.homedir(), '.claude', 'sessions');
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(sessionsDir)
      .filter((n) => /^\d+\.json$/.test(n))
      .sort((a, b) => {
        try {
          return fs.statSync(path.join(sessionsDir, b)).mtimeMs - fs.statSync(path.join(sessionsDir, a)).mtimeMs;
        } catch {
          return 0;
        }
      });
  } catch {
    return [];
  }
  const target = workspace ? path.resolve(workspace) : '';
  const out: ClaudeSessionRecord[] = [];
  for (const name of names) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8')) as Partial<ClaudeSessionRecord>;
      if (data?.sessionId !== id) continue;
      const pid = Number(data.pid);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (typeof data.kind === 'string' && data.kind !== 'interactive') continue;
      if (target && typeof data.cwd === 'string' && data.cwd.trim()) {
        const cwd = path.resolve(data.cwd);
        const within = (root: string, p: string) => p === root || p.startsWith(root + path.sep);
        if (!within(target, cwd) && !within(cwd, target)) continue;
      }
      try {
        process.kill(pid, 0);
      } catch (error: any) {
        if (error?.code !== 'EPERM') continue;
      }
      out.push({
        pid,
        sessionId: id,
        cwd: typeof data.cwd === 'string' ? data.cwd : undefined,
        kind: typeof data.kind === 'string' ? data.kind : undefined,
        status: typeof data.status === 'string' ? data.status : undefined,
        entrypoint: typeof data.entrypoint === 'string' ? data.entrypoint : undefined,
        messagingSocketPath:
          typeof (data as { messagingSocketPath?: unknown }).messagingSocketPath === 'string'
            ? String((data as { messagingSocketPath?: unknown }).messagingSocketPath)
            : undefined,
      });
    } catch {
      /* unreadable / stale record */
    }
  }
  return out;
}

/** Find the live interactive Claude Code session record for a session id. */
export function findClaudeSessionRecord(
  sessionId: string,
  workspace?: string,
  opts: { sessionsDir?: string } = {},
): ClaudeSessionRecord | undefined {
  return listClaudeSessionRecords(sessionId, workspace, opts)[0];
}

/** pid → ppid map from /proc (Linux); empty map on platforms without /proc. */
export function readProcessParents(procRoot = '/proc'): Map<number, number> {
  const parents = new Map<number, number>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return parents;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      if (close < 0) continue;
      const rest = stat.slice(close + 2).trim().split(/\s+/);
      const ppid = Number(rest[1]);
      const pid = Number(name);
      if (Number.isInteger(pid) && Number.isInteger(ppid)) parents.set(pid, ppid);
    } catch {
      /* process exited */
    }
  }
  return parents;
}

export function isDescendantPid(targetPid: number, ancestorPid: number, parents: Map<number, number>): boolean {
  let cur = targetPid;
  let guard = 0;
  while (cur > 1 && guard++ < 64) {
    if (cur === ancestorPid) return true;
    const next = parents.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return false;
}

/** Index of the terminal whose process tree contains targetPid, or -1. */
export function matchTerminalIndex(
  terminalPids: Array<number | undefined>,
  targetPid: number,
  parents: Map<number, number>,
): number {
  if (!Number.isInteger(targetPid) || targetPid <= 0) return -1;
  for (let i = 0; i < terminalPids.length; i++) {
    const pid = terminalPids[i];
    if (!pid || !Number.isInteger(pid) || pid <= 0) continue;
    if (isDescendantPid(targetPid, pid, parents)) return i;
  }
  return -1;
}

/** One-line prompt suitable for typing into an interactive terminal TUI (newlines would submit early). */
export function normalizeTerminalPrompt(prompt: string): string {
  return String(prompt ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

export type ShellFlavor = 'posix' | 'powershell' | 'cmd';

export function shellFlavor(shellPath: string): ShellFlavor {
  const base = path
    .basename(String(shellPath ?? ''))
    .toLowerCase()
    .replace(/\.exe$/, '');
  if (base === 'powershell' || base === 'pwsh') return 'powershell';
  if (base === 'cmd') return 'cmd';
  return 'posix';
}

export function quoteShellArg(value: string, flavor: ShellFlavor = 'posix'): string {
  const text = String(value ?? '');
  if (flavor === 'powershell') return `'${text.replace(/'/g, "''")}'`;
  if (flavor === 'cmd') return `"${text.replace(/"/g, '\\"')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Shell command that resumes an interactive agent session with the prompt already submitted. */
export function buildResumeCommand(agent: string, sessionId: string, prompt: string, shellPath = '/bin/bash'): string {
  const flavor = shellFlavor(shellPath);
  const q = (value: string) => quoteShellArg(value, flavor);
  const cleanPrompt = normalizeTerminalPrompt(prompt);
  if (String(agent).toLowerCase() === 'codex') {
    return `codex resume ${q(sessionId)} ${q(cleanPrompt)}`;
  }
  return `claude --resume ${q(sessionId)} ${q(cleanPrompt)}`;
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Peer token stored next to a live interactive Claude Code session (`<pid>.<hash>.key`). */
export function findClaudePeerToken(pid: number, sessionsDir?: string): string | undefined {
  const dir = sessionsDir ?? path.join(os.homedir(), '.claude', 'sessions');
  const prefix = `${pid}.`;
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(prefix) && n.endsWith('.key'))
      .sort((a, b) => {
        try {
          return fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs;
        } catch {
          return 0;
        }
      });
  } catch {
    return undefined;
  }
  for (const name of names) {
    const token = readJsonObject(path.join(dir, name))?.peerToken;
    if (typeof token === 'string' && token.trim()) return token.trim();
  }
  return undefined;
}

export interface CrossSessionStatus {
  accepted: boolean;
  reason?: string;
}

/**
 * Whether a terminal Claude Code session in `workspace` will automatically accept
 * cross-session peer messages. Claude Code defaults to `hold` (needs a manual
 * approval inside the target TUI), and repo settings may tighten it further.
 */
export function claudeCrossSessionInboundStatus(
  workspace: string,
  settingsHomeDir = os.homedir(),
): CrossSessionStatus {
  const ws = path.resolve(workspace || settingsHomeDir);
  for (const file of [
    path.join(ws, '.claude', 'settings.json'),
    path.join(ws, '.claude', 'settings.local.json'),
  ]) {
    const value = readJsonObject(file)?.crossSessionInbound;
    if (typeof value === 'string' && ['hold', 'refuse'].includes(value.trim().toLowerCase())) {
      return { accepted: false, reason: `${file} 设置了 crossSessionInbound=${value.trim()}` };
    }
  }
  const userFile = path.join(settingsHomeDir, '.claude', 'settings.json');
  const userValue = readJsonObject(userFile)?.crossSessionInbound;
  if (typeof userValue === 'string' && userValue.trim().toLowerCase() === 'accept') {
    return { accepted: true };
  }
  return { accepted: false, reason: `${userFile} 未设置 "crossSessionInbound": "accept"` };
}

export const FEISHU_PEER_FROM_NAME = '飞书会话';

/**
 * Wrap a Feishu prompt in Claude Code's cross-session envelope so the receiving
 * TUI renders "Message from @飞书会话: …" instead of the generic "Another Claude
 * session sent a message" header. Any nested envelope tags in the prompt are
 * neutralized so the message cannot break out of the envelope.
 */
export function buildClaudePeerMessageContent(prompt: string, fromName = FEISHU_PEER_FROM_NAME): string {
  const text = String(prompt ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  const safeText = text.replace(/<(\/?cross-session-message)/gi, '‹$1');
  const safeName =
    String(fromName ?? '')
      .replace(/["<>\u0000-\u001f\u007f]/g, '')
      .trim() || FEISHU_PEER_FROM_NAME;
  return (
    `<cross-session-message from="feishu" from-name="${safeName}" from-mode="prompting">\n` +
    `${safeText}\n` +
    '</cross-session-message>'
  );
}

/** Auth + user-turn frames for Claude Code's local cc-socks messaging protocol. */
export function buildClaudePeerFrames(token: string, prompt: string): string {
  return (
    JSON.stringify({ type: 'auth', token }) +
    '\n' +
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: buildClaudePeerMessageContent(prompt) },
    }) +
    '\n'
  );
}

function defaultPeerSocket(pid: number): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${typeof process.getuid === 'function' ? process.getuid() : ''}`;
  return path.join(runtimeDir, 'cc-socks', `${pid}.sock`);
}

export interface ClaudePeerOptions {
  sessionsDir?: string;
  settingsHomeDir?: string;
  socketPath?: string;
  timeoutMs?: number;
  workspace?: string;
}

/**
 * Send a prompt into the original live terminal Claude Code session through its
 * local cc-socks messaging socket. The message appears inside that session's TUI
 * (as "Message from @飞书会话: …") and starts a turn.
 */
export async function deliverClaudePeerMessage(
  record: ClaudeSessionRecord,
  prompt: string,
  opts: ClaudePeerOptions = {},
): Promise<{ ok: boolean; error?: string }> {
  const text = String(prompt ?? '').trim();
  if (!text) return { ok: false, error: '消息为空' };
  const workspace = opts.workspace || record.cwd || opts.settingsHomeDir || os.homedir();
  const inbound = claudeCrossSessionInboundStatus(workspace, opts.settingsHomeDir);
  if (!inbound.accepted) {
    return {
      ok: false,
      error: `目标 Claude 终端会话未允许自动跨会话消息（${inbound.reason}）；请在 ~/.claude/settings.json 中添加 "crossSessionInbound": "accept"`,
    };
  }
  const socketPath = opts.socketPath || record.messagingSocketPath || defaultPeerSocket(record.pid);
  const token = findClaudePeerToken(record.pid, opts.sessionsDir);
  if (!token) {
    return { ok: false, error: `找不到 Claude 会话 ${record.pid} 的跨会话消息令牌` };
  }
  const frames = buildClaudePeerFrames(token, text);
  const timeoutMs = opts.timeoutMs ?? 3000;
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ path: socketPath });
    const finish = (result: { ok: boolean; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: `连接 Claude 跨会话消息通道超时（${socketPath}）` }),
      timeoutMs,
    );
    socket.on('error', (error) => finish({ ok: false, error: `连接 Claude 跨会话消息通道失败：${error.message}` }));
    socket.on('connect', () => {
      socket.end(frames, 'utf8');
      // Give the target CLI a moment to authenticate and ingest the frames.
      setTimeout(() => finish({ ok: true }), Math.min(300, Math.max(50, timeoutMs - 100)));
    });
  });
}

function resolveCodexBin(override?: string): string {
  if (override) return override;
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const candidates = [
    path.join(os.homedir(), '.local', 'nodejs', 'current', 'bin', 'codex'),
    path.join(os.homedir(), '.local', 'bin', 'codex'),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return 'codex';
}

/**
 * Queue a prompt into an existing Codex CLI session (`codex queue`), so the
 * message lands in the original terminal session instead of spawning another CLI.
 */
export function queueCodexSessionMessage(
  threadId: string,
  prompt: string,
  opts: { codexBin?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const id = String(threadId ?? '').trim();
  const text = String(prompt ?? '').trim();
  if (!id) return Promise.resolve({ ok: false, error: '缺少 Codex 会话 ID' });
  if (!text) return Promise.resolve({ ok: false, error: '消息为空' });
  const bin = resolveCodexBin(opts.codexBin);
  return new Promise((resolve) => {
    execFile(
      bin,
      ['queue', '--thread', id, '--message', text],
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 10000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true });
          return;
        }
        const detail =
          String(stderr || '')
            .split('\n')
            .map((line) => line.trim())
            .find(Boolean) ||
          String(stdout || '')
            .split('\n')
            .map((line) => line.trim())
            .find(Boolean) ||
          error.message;
        resolve({ ok: false, error: `Codex 会话投递失败：${detail}` });
      },
    );
  });
}
