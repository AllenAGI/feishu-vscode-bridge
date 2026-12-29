import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface LocalSessionInfo {
  sessionId: string;
  title: string;
  /** Where the session came from: claude-vscode, cli, sdk-cli, codex-vscode, codex-cli, other. */
  source: string;
  mtime: number;
  cwd: string;
  sizeBytes: number;
}

/** Claude Code stores each project's transcripts under ~/.claude/projects/<slugified cwd>/. */
export function claudeProjectDir(workspacePath: string, projectsRoot?: string): string {
  const slug = path.resolve(workspacePath).replace(/[^A-Za-z0-9]/g, '-');
  const root = projectsRoot ?? path.join(os.homedir(), '.claude', 'projects');
  return path.join(root, slug);
}

function stripInjectedTags(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, ' ')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/g, ' ')
    .replace(/<local-command-[^>]*>[\s\S]*?<\/local-command-[^>]*>/g, ' ')
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, ' ')
    .trim();
}

/** First real user prompt in a transcript message, skipping IDE / system-injected blocks. */
function extractUserText(message: any): string {
  if (!message) return '';
  const content = message.content;
  const candidates: string[] = [];
  if (typeof content === 'string') candidates.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string') candidates.push(b.text);
    }
  }
  for (const raw of candidates) {
    const text = stripInjectedTags(raw).replace(/\s+/g, ' ').trim();
    if (!text || text.startsWith('<')) continue;
    // Context-switch bootstrap prompt, not a meaningful chat title.
    if (/^你是接手\s+.+?\s+工作的\s+.+?\s*会话[。.：:]/.test(text)) continue;
    return text.slice(0, 90);
  }
  return '';
}

export interface ListSessionsOptions {
  limit?: number;
  exclude?: string[];
  /** Override ~/.claude/projects (tests). */
  projectsRoot?: string;
}

/** List recent Claude Code sessions for a workspace, newest first. */
export function listClaudeSessions(workspacePath: string, opts: ListSessionsOptions = {}): LocalSessionInfo[] {
  const dir = claudeProjectDir(workspacePath, opts.projectsRoot);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const exclude = new Set(opts.exclude ?? []);
  const resolvedWs = path.resolve(workspacePath);
  const out: LocalSessionInfo[] = [];
  for (const name of names) {
    const sessionId = name.slice(0, -'.jsonl'.length);
    if (!sessionId || exclude.has(sessionId)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0) continue;
      const headBytes = Math.min(stat.size, 256 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(headBytes);
      try {
        fs.readSync(fd, buf, 0, headBytes, 0);
      } finally {
        fs.closeSync(fd);
      }
      let title = '';
      let source = 'unknown';
      let cwd = '';
      for (const line of buf.toString('utf8', 0, headBytes).split('\n')) {
        if (!line.trim()) continue;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (!cwd && typeof o.cwd === 'string' && o.cwd) cwd = o.cwd;
        if ((!source || source === 'unknown') && typeof o.entrypoint === 'string' && o.entrypoint) source = o.entrypoint;
        if (!title && o.type === 'user' && o.message) {
          const text = extractUserText(o.message).replace(/\s+/g, ' ');
          if (text && !text.startsWith('<')) title = text.slice(0, 90);
        }
        if (title && cwd && source !== 'unknown') break;
      }
      // Clamp third-party/unknown entrypoints to a generic label.
      if (source !== 'unknown' && !['claude-vscode', 'cli', 'sdk-cli', 'sdk-ts'].includes(source)) {
        source = 'other';
      }
      // The slug can collide between names differing only by `-`/`_`; trust cwd when present.
      if (cwd && path.resolve(cwd) !== resolvedWs) continue;
      out.push({
        sessionId,
        title: title || '(无标题会话)',
        source,
        mtime: stat.mtimeMs,
        cwd: cwd || workspacePath,
        sizeBytes: stat.size,
      });
    } catch {
      /* skip unreadable session */
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, Math.max(1, opts.limit ?? 8));
}

export function findClaudeSession(workspacePath: string, query: string, projectsRoot?: string): LocalSessionInfo | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const all = listClaudeSessions(workspacePath, { limit: 500, projectsRoot });
  return all.find((s) => s.sessionId === q) ?? all.find((s) => s.sessionId.startsWith(q));
}


// ---------------------------------------------------------------------------
// Codex CLI sessions (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
// ---------------------------------------------------------------------------

export interface CodexListOptions {
  limit?: number;
  exclude?: string[];
  /** Override ~/.codex (tests). */
  codexRoot?: string;
}

function loadCodexThreadNames(root: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const text = fs.readFileSync(path.join(root, 'session_index.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (typeof item?.id === 'string' && typeof item?.thread_name === 'string' && item.thread_name.trim()) {
          names.set(item.id, item.thread_name.trim());
        }
      } catch {
        /* skip bad line */
      }
    }
  } catch {
    /* no index */
  }
  return names;
}

function extractCodexUserText(payload: any): string {
  if (!payload || payload.type !== 'message' || payload.role !== 'user') return '';
  const content = Array.isArray(payload.content) ? payload.content : [];
  for (const item of content) {
    if (!item || (item.type !== 'input_text' && item.type !== 'text') || typeof item.text !== 'string') continue;
    const cleaned = item.text
      .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, ' ')
      .replace(/<[a-zA-Z_][\w-]*>[\s\S]*?<\/[a-zA-Z_][\w-]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned && !cleaned.startsWith('<')) return cleaned.slice(0, 90);
  }
  return '';
}

/** List recent Codex CLI sessions for a workspace, newest first. */
export function listCodexSessions(workspacePath: string, opts: CodexListOptions = {}): LocalSessionInfo[] {
  const root = opts.codexRoot ?? path.join(os.homedir(), '.codex');
  const sessionsRoot = path.join(root, 'sessions');
  let files: Array<{ file: string; mtime: number }> = [];
  try {
    const rels = (fs.readdirSync(sessionsRoot, { recursive: true } as any) as string[])
      .map((x) => String(x))
      .filter((n) => n.endsWith('.jsonl'));
    for (const rel of rels) {
      const file = path.join(sessionsRoot, rel);
      try {
        const stat = fs.statSync(file);
        if (stat.isFile()) files.push({ file, mtime: stat.mtimeMs });
      } catch {
        /* skip */
      }
    }
  } catch {
    return [];
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const exclude = new Set(opts.exclude ?? []);
  const names = loadCodexThreadNames(root);
  const resolvedWs = path.resolve(workspacePath);
  const limit = Math.max(1, opts.limit ?? 8);
  const out: LocalSessionInfo[] = [];
  for (const { file, mtime } of files.slice(0, 400)) {
    try {
      const base = path.basename(file, '.jsonl');
      const fromName = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)?.[1] ?? '';
      const sizeBytes = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const length = Math.min(sizeBytes, 96 * 1024);
      const buf = Buffer.alloc(length);
      try {
        fs.readSync(fd, buf, 0, length, 0);
      } finally {
        fs.closeSync(fd);
      }
      let sessionId = fromName;
      let cwd = '';
      let source = 'codex';
      let title = '';
      let sawMeta = false;
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o?.type === 'session_meta' && o.payload) {
          sawMeta = true;
          if (typeof o.payload.id === 'string' && o.payload.id) sessionId = o.payload.id;
          if (typeof o.payload.cwd === 'string' && o.payload.cwd) cwd = o.payload.cwd;
          const origin = String(o.payload.originator ?? '').toLowerCase();
          const src = String(o.payload.source ?? '').toLowerCase();
          source = src === 'vscode' || origin.includes('vscode')
            ? 'codex-vscode'
            : origin.includes('cli') || src === 'cli' || origin === 'exec' || src === 'exec'
              ? 'codex-cli'
              : src || origin || 'codex';
          continue;
        }
        if (!title && o?.type === 'response_item') {
          const text = extractCodexUserText(o.payload);
          if (text) title = text;
        }
        if (title && sawMeta) break;
      }
      if (!sessionId || !sawMeta || exclude.has(sessionId)) continue;
      if (cwd && path.resolve(cwd) !== resolvedWs) continue;
      out.push({
        sessionId,
        title: names.get(sessionId) || title || '(无标题会话)',
        source,
        mtime,
        cwd: cwd || workspacePath,
        sizeBytes,
      });
      if (out.length >= limit) break;
    } catch {
      /* skip unreadable session */
    }
  }
  return out;
}

export function findCodexSession(
  workspacePath: string,
  query: string,
  codexRoot?: string,
): LocalSessionInfo | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const all = listCodexSessions(workspacePath, { limit: 500, codexRoot });
  return all.find((s) => s.sessionId === q) ?? all.find((s) => s.sessionId.startsWith(q));
}

/**
 * Read a Codex session's client origin from its transcript `session_meta`
 * (`originator: codex_vscode / source: vscode` vs `codex-tui / cli`). Used to
 * correct older notifications that were mislabeled as terminal.
 */
export function codexSessionOrigin(
  sessionId: string,
  opts: { homeDir?: string; codexRoot?: string } = {},
): 'vscode' | 'terminal' | undefined {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return undefined;
  const root = opts.codexRoot ?? path.join(opts.homeDir ?? os.homedir(), '.codex');
  const sessionsRoot = path.join(root, 'sessions');
  let files: string[] = [];
  try {
    const rels = (fs.readdirSync(sessionsRoot, { recursive: true } as any) as string[])
      .map((x) => String(x))
      .filter((n) => n.endsWith('.jsonl') && path.basename(n).includes(sid));
    files = rels.map((rel) => path.join(sessionsRoot, rel));
  } catch {
    return undefined;
  }
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0) continue;
      const length = Math.min(stat.size, 128 * 1024);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(length);
      try {
        fs.readSync(fd, buf, 0, length, 0);
      } finally {
        fs.closeSync(fd);
      }
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o?.type !== 'session_meta' || !o.payload) continue;
        const payload = o.payload;
        if (typeof payload.session_id === 'string' && payload.session_id && payload.session_id !== sid) continue;
        if (typeof payload.id === 'string' && payload.id && payload.id !== sid) continue;
        const origin = String(payload.originator ?? '').toLowerCase();
        const src = String(payload.source ?? '').toLowerCase();
        if (src === 'vscode' || origin.includes('vscode')) return 'vscode';
        if (src === 'cli' || src === 'exec' || src === 'terminal' || origin.includes('cli') || origin.includes('tui') || origin.includes('exec')) {
          return 'terminal';
        }
      }
    } catch {
      /* skip unreadable transcript */
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Human-readable main title for an agent session (Claude ai-title / Codex
// thread_name / Antigravity annotation title). Cards use it as the main title so
// messages from several sessions can be told apart at a glance.
// ---------------------------------------------------------------------------

export interface SessionTitleOptions {
  sessionId?: string;
  workspace?: string;
  agent?: string;
  /** Override ~/.claude/projects (tests). */
  projectsRoot?: string;
  /** Override ~/.codex (tests). */
  codexRoot?: string;
  /** Override ~/.gemini/antigravity roots (tests). */
  antigravityRoots?: string[];
  homeDir?: string;
}

const TITLE_TAIL_BYTES = 512 * 1024;
const TITLE_HEAD_BYTES = 256 * 1024;
const TITLE_MAX_CHARS = 120;

function readFileSlice(file: string, start: number, length: number): string {
  if (length <= 0) return '';
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8', 0, read);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function parseClaudeAiTitle(text: string): string | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.includes('"ai-title"')) continue;
    try {
      const item = JSON.parse(line);
      if (item?.type === 'ai-title' && typeof item.aiTitle === 'string') {
        const title = item.aiTitle.replace(/\s+/g, ' ').trim();
        if (title) return title.slice(0, TITLE_MAX_CHARS);
      }
    } catch {
      /* partial line from tail/head slicing */
    }
  }
  return undefined;
}

function latestClaudeAiTitle(file: string): string | undefined {
  let size = 0;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  const tailStart = Math.max(0, size - TITLE_TAIL_BYTES);
  let tail = readFileSlice(file, tailStart, size - tailStart);
  if (tailStart > 0) {
    const nl = tail.indexOf('\n');
    if (nl >= 0) tail = tail.slice(nl + 1);
  }
  const found = parseClaudeAiTitle(tail);
  if (found) return found;
  if (tailStart > 0) {
    const headLen = Math.min(size, TITLE_HEAD_BYTES);
    const fromHead = parseClaudeAiTitle(readFileSlice(file, 0, headLen));
    if (fromHead) return fromHead;
  }
  return undefined;
}

function firstClaudePromptTitle(file: string): string | undefined {
  const head = readFileSlice(file, 0, TITLE_HEAD_BYTES);
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item?.type !== 'user' || item.isMeta || !item.message) continue;
      const text = extractUserText(item.message);
      if (text && !text.startsWith('<')) return text.slice(0, TITLE_MAX_CHARS);
    } catch {
      /* skip */
    }
  }
  return undefined;
}

export function findClaudeTranscript(
  sessionId: string,
  workspace: string | undefined,
  projectsRoot: string,
): string | undefined {
  if (workspace && path.isAbsolute(workspace)) {
    const direct = path.join(claudeProjectDir(workspace, projectsRoot), `${sessionId}.jsonl`);
    if (fs.existsSync(direct)) return direct;
  }
  let dirs: string[] = [];
  try {
    dirs = fs
      .readdirSync(projectsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  // A session's cwd may differ from the workspace path passed in; another project dir may own it.
  for (const dir of dirs) {
    const candidate = path.join(projectsRoot, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function antigravitySessionTitle(sessionId: string, roots: string[]): string | undefined {
  for (const root of roots) {
    const file = path.join(root, 'annotations', `${sessionId}.pbtxt`);
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const match = /\btitle:\s*"((?:\\.|[^"\\])*)"/.exec(text);
    if (!match) continue;
    const title = match[1]
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\s+/g, ' ')
      .trim();
    if (title) return title.slice(0, TITLE_MAX_CHARS);
  }
  return undefined;
}

/** Resolve the agent's own session title (e.g. Claude's ai-title) for display on Feishu cards. */
export function resolveSessionTitle(opts: SessionTitleOptions): string | undefined {
  const sessionId = String(opts.sessionId ?? '').trim();
  if (!sessionId) return undefined;
  const agent = String(opts.agent ?? '').trim().toLowerCase();
  const home = opts.homeDir ?? os.homedir();
  const antigravityRoots =
    opts.antigravityRoots ?? [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')];

  if (agent === 'codex') {
    const title = loadCodexThreadNames(opts.codexRoot ?? path.join(home, '.codex')).get(sessionId);
    return title ? title.slice(0, TITLE_MAX_CHARS) : undefined;
  }
  if (agent === 'antigravity') {
    return antigravitySessionTitle(sessionId, antigravityRoots);
  }

  const projectsRoot = opts.projectsRoot ?? path.join(home, '.claude', 'projects');
  const transcript = findClaudeTranscript(sessionId, opts.workspace, projectsRoot);
  if (transcript) {
    const title = latestClaudeAiTitle(transcript) ?? firstClaudePromptTitle(transcript);
    if (title) return title;
  }
  if (!agent) {
    const codexTitle = loadCodexThreadNames(opts.codexRoot ?? path.join(home, '.codex')).get(sessionId);
    if (codexTitle) return codexTitle.slice(0, TITLE_MAX_CHARS);
    const agTitle = antigravitySessionTitle(sessionId, antigravityRoots);
    if (agTitle) return agTitle;
  }
  return undefined;
}

export function sourceLabel(source: string): string {
  switch (source) {
    case 'claude-vscode':
    case 'codex-vscode':
      return 'VS Code';
    case 'cli':
    case 'codex-cli':
      return '终端';
    case 'other':
      return '其他客户端';
    case 'sdk-cli':
    case 'sdk-ts':
      return 'SDK';
    case 'codex':
      return 'Codex';
    default:
      return source && source !== 'unknown' ? source : '会话';
  }
}
