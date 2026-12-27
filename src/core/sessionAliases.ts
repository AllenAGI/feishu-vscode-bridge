import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeProjectDir } from './localSessions.ts';

/**
 * Session switch aliases.
 *
 * When an agent session hits its context limit, `brain switch` starts a fresh
 * session in the same terminal / workspace and writes a switch prompt that points
 * back at the old transcript. The bridge sees the old session id on old
 * notification cards, so quoting those cards after a switch used to resume the
 * dead/blocked old session. We detect the successor session from:
 *   1. the switch prompt at the top of the new session transcript (references the
 *      old session id / transcript path), and
 *   2. `~/.local/state/agent-brain/switch.json` for the switch timestamp.
 */

export interface SessionAliasOptions {
  sessionId: string;
  workspace?: string;
  agent?: string;
  homeDir?: string;
  /** Optional lower bound hint for choosing a successor transcript. */
  since?: number;
  /** Test overrides. */
  claudeProjectsRoot?: string;
  codexSessionsRoot?: string;
  antigravityBrainRoot?: string;
  brainStateDir?: string;
}

export interface SessionAlias {
  /** Original stale session id. */
  from: string;
  /** Latest live successor session id. */
  to: string;
  agent: string;
  workspace?: string;
  detectedBy: string;
  switchedAt?: number;
  /** Full redirect chain, oldest first. */
  chain: string[];
}

interface SwitchRecord {
  switchedAt?: number;
  project?: string;
  mode?: string;
}

interface Candidate {
  sessionId: string;
  at?: number;
}

const HEAD_BYTES = 512 * 1024;
const MAX_CHAIN = 6;
const SWITCH_TIME_SLACK_MS = 2 * 60_000;
const SWITCH_TIME_WINDOW_MS = 30 * 60_000;
const SWITCH_PROMPT_RE = /接手|旧会话|会话切换|上下文过长|上下文.{0,12}(?:超出|超过|自动切换|切换)/;

function readHead(file: string, bytes = HEAD_BYTES): string {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return '';
    const size = Math.min(stat.size, bytes);
    const buf = Buffer.alloc(size);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, size, 0);
    return buf.toString('utf8');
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

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
    const num = Number(text);
    if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
  }
  return undefined;
}

function readSwitchRecord(stateDir: string, sessionId: string, workspace?: string): SwitchRecord | undefined {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'switch.json'), 'utf8'));
  } catch {
    return undefined;
  }
  const switched = raw?.auto_switched;
  if (!switched || typeof switched !== 'object') return undefined;
  let best: SwitchRecord | undefined;
  const targetWs = workspace ? path.resolve(workspace) : '';
  for (const value of Object.values(switched)) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    if (String(entry.session_id ?? '') !== sessionId) continue;
    const project = typeof entry.project === 'string' && entry.project ? entry.project : undefined;
    if (targetWs && project && path.resolve(project) !== targetWs) continue;
    const switchedAt = parseTimestamp(entry.at);
    if (!best || (switchedAt !== undefined && (best.switchedAt === undefined || switchedAt > best.switchedAt))) {
      best = {
        switchedAt,
        project,
        mode: typeof entry.launch === 'object' && entry.launch
          ? String((entry.launch as Record<string, unknown>).mode ?? '')
          : undefined,
      };
    }
  }
  return best;
}

function chooseCandidate(candidates: Candidate[], oldId: string, switchedAt?: number): Candidate | undefined {
  const valid = candidates.filter((c) => c.sessionId && c.sessionId !== oldId);
  if (!valid.length) return undefined;
  const byTime = (a: Candidate, b: Candidate) => {
    const at = a.at ?? Number.POSITIVE_INFINITY;
    const bt = b.at ?? Number.POSITIVE_INFINITY;
    if (at !== bt) return at - bt;
    return a.sessionId.localeCompare(b.sessionId);
  };
  if (switchedAt !== undefined && Number.isFinite(switchedAt)) {
    const lo = switchedAt - SWITCH_TIME_SLACK_MS;
    const hi = switchedAt + SWITCH_TIME_WINDOW_MS;
    const inWindow = valid
      .filter((c) => c.at !== undefined && c.at >= lo && c.at <= hi)
      .sort(byTime);
    if (inWindow.length) return inWindow[0];
    const after = valid.filter((c) => c.at !== undefined && c.at >= lo).sort(byTime);
    if (after.length) return after[0];
  }
  const timed = valid.filter((c) => c.at !== undefined).sort(byTime);
  return timed[0] ?? valid[0];
}

function claudePromptText(message: any): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function findClaudeSuccessor(
  oldId: string,
  workspace: string | undefined,
  projectsRoot: string,
  switchedAt?: number,
): Candidate | undefined {
  const dirs: string[] = [];
  if (workspace) {
    dirs.push(claudeProjectDir(workspace, projectsRoot));
  } else {
    try {
      for (const name of fs.readdirSync(projectsRoot)) {
        const dir = path.join(projectsRoot, name);
        try {
          if (fs.statSync(dir).isDirectory()) dirs.push(dir);
        } catch {
          /* skip */
        }
      }
    } catch {
      return undefined;
    }
  }
  const targetWs = workspace ? path.resolve(workspace) : '';
  const candidates: Candidate[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && !n.startsWith('agent-'));
    } catch {
      continue;
    }
    for (const name of names) {
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (!sessionId || sessionId === oldId) continue;
      const file = path.join(dir, name);
      const head = readHead(file);
      if (!head) continue;
      let cwd = '';
      let firstTs: number | undefined;
      let matchedTs: number | undefined;
      let matched = false;
      let userTexts = 0;
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        let record: any;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (!cwd && typeof record.cwd === 'string' && record.cwd) cwd = record.cwd;
        if (record.type !== 'user' || !record.message) continue;
        const text = claudePromptText(record.message).trim();
        if (!text) continue;
        userTexts += 1;
        const ts = parseTimestamp(record.timestamp);
        if (firstTs === undefined) firstTs = ts;
        if (text.includes(oldId) && SWITCH_PROMPT_RE.test(text)) {
          matched = true;
          matchedTs = ts;
          break;
        }
        if (userTexts >= 8) break;
      }
      if (!matched) continue;
      if (targetWs && cwd && path.resolve(cwd) !== targetWs) continue;
      const at = matchedTs ?? firstTs;
      candidates.push({ sessionId, at });
    }
  }
  return chooseCandidate(candidates, oldId, switchedAt);
}

function collectFilesRecursive(root: string, maxDepth: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) walk(full, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  };
  walk(root, maxDepth);
  return out;
}

function filterFilesByTime(files: string[], lowerBound?: number): string[] {
  const rows: Array<{ file: string; mtimeMs: number }> = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (lowerBound !== undefined && stat.mtimeMs < lowerBound) continue;
      rows.push({ file, mtimeMs: stat.mtimeMs });
    } catch {
      /* skip */
    }
  }
  // Keep the search bounded when no tight lower bound is available.
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, 200).map((r) => r.file);
}

function findCodexSuccessor(
  oldId: string,
  workspace: string | undefined,
  root: string,
  switchedAt?: number,
  since?: number,
): Candidate | undefined {
  const lowerBound = switchedAt !== undefined ? switchedAt - SWITCH_TIME_SLACK_MS : since !== undefined ? since - SWITCH_TIME_SLACK_MS : undefined;
  const files = filterFilesByTime(collectFilesRecursive(root, 3), lowerBound);
  const targetWs = workspace ? path.resolve(workspace) : '';
  const candidates: Candidate[] = [];
  for (const file of files) {
    const head = readHead(file);
    if (!head) continue;
    let sessionId = '';
    let cwd = '';
    let metaTs: number | undefined;
    let firstUserTs: number | undefined;
    let matchedTs: number | undefined;
    let matched = false;
    let userTexts = 0;
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      let record: any;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === 'session_meta' && record.payload && typeof record.payload === 'object') {
        const payload = record.payload;
        if (!sessionId && typeof payload.session_id === 'string') sessionId = payload.session_id;
        if (!cwd && typeof payload.cwd === 'string') cwd = payload.cwd;
        if (metaTs === undefined) metaTs = parseTimestamp(payload.timestamp) ?? parseTimestamp(record.timestamp);
        continue;
      }
      if (record.type !== 'response_item' || !record.payload) continue;
      const payload = record.payload;
      if (payload.type !== 'message' || payload.role !== 'user') continue;
      const parts: string[] = [];
      if (Array.isArray(payload.content)) {
        for (const item of payload.content) {
          if (item && (item.type === 'input_text' || item.type === 'text') && typeof item.text === 'string') {
            parts.push(item.text);
          }
        }
      }
      const text = parts.join('\n').trim();
      if (!text) continue;
      userTexts += 1;
      const ts = parseTimestamp(record.timestamp) ?? parseTimestamp(payload.timestamp);
      if (firstUserTs === undefined) firstUserTs = ts;
      if (text.includes(oldId) && SWITCH_PROMPT_RE.test(text)) {
        matched = true;
        matchedTs = ts;
        break;
      }
      if (userTexts >= 8) break;
    }
    if (!matched) continue;
    if (!sessionId) {
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path.basename(file));
      if (m) sessionId = m[1];
    }
    if (!sessionId || sessionId === oldId) continue;
    if (targetWs && cwd && path.resolve(cwd) !== targetWs) continue;
    candidates.push({ sessionId, at: matchedTs ?? firstUserTs ?? metaTs });
  }
  return chooseCandidate(candidates, oldId, switchedAt);
}

function findAntigravitySuccessor(
  oldId: string,
  root: string,
  switchedAt?: number,
  since?: number,
): Candidate | undefined {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root).filter((name) => !name.startsWith('.') && name !== 'tempmediaStorage');
  } catch {
    return undefined;
  }
  const files: Array<{ sessionId: string; file: string }> = [];
  for (const sessionId of dirs) {
    if (sessionId === oldId) continue;
    const file = path.join(root, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
    try {
      if (fs.statSync(file).isFile()) files.push({ sessionId, file });
    } catch {
      /* no transcript */
    }
  }
  const lowerBound = switchedAt !== undefined ? switchedAt - SWITCH_TIME_SLACK_MS : since !== undefined ? since - SWITCH_TIME_SLACK_MS : undefined;
  const allowed = new Set(filterFilesByTime(files.map((f) => f.file), lowerBound));
  const candidates: Candidate[] = [];
  for (const { sessionId, file } of files) {
    if (!allowed.has(file)) continue;
    const head = readHead(file);
    if (!head) continue;
    let matched = false;
    let matchedTs: number | undefined;
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      let record: any;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type !== 'USER_INPUT' && record.source !== 'USER_EXPLICIT') continue;
      const content = typeof record.content === 'string' ? record.content : '';
      if (!content.includes(oldId) || !SWITCH_PROMPT_RE.test(content)) continue;
      matched = true;
      matchedTs = parseTimestamp(record.created_at) ?? parseTimestamp(record.timestamp);
      break;
    }
    if (!matched) continue;
    candidates.push({ sessionId, at: matchedTs });
  }
  return chooseCandidate(candidates, oldId, switchedAt);
}

function findDirectSuccessor(
  sessionId: string,
  opts: SessionAliasOptions,
  home: string,
  workspace?: string,
): { candidate: Candidate; switchedAt?: number } | undefined {
  const agent = String(opts.agent ?? '').trim().toLowerCase();
  const stateDir = opts.brainStateDir ?? path.join(home, '.local', 'state', 'agent-brain');
  const switchRecord = readSwitchRecord(stateDir, sessionId, workspace);
  let candidate: Candidate | undefined;
  if (agent.startsWith('claude')) {
    const root = opts.claudeProjectsRoot ?? path.join(home, '.claude', 'projects');
    candidate = findClaudeSuccessor(sessionId, workspace, root, switchRecord?.switchedAt);
  } else if (agent.startsWith('codex')) {
    const root = opts.codexSessionsRoot ?? path.join(home, '.codex', 'sessions');
    candidate = findCodexSuccessor(sessionId, workspace, root, switchRecord?.switchedAt, opts.since);
  } else if (agent.startsWith('antigravity')) {
    const root = opts.antigravityBrainRoot ?? path.join(home, '.gemini', 'antigravity', 'brain');
    candidate = findAntigravitySuccessor(sessionId, root, switchRecord?.switchedAt, opts.since);
  }
  if (!candidate) return undefined;
  return { candidate, switchedAt: switchRecord?.switchedAt };
}

/**
 * Resolve a stale session id to the latest successor session created by an
 * automatic/manual context switch (follows chained switches).
 */
export function resolveSessionAlias(opts: SessionAliasOptions): SessionAlias | undefined {
  const original = String(opts.sessionId ?? '').trim();
  if (!original) return undefined;
  const home = opts.homeDir ?? os.homedir();
  const workspace = opts.workspace ? path.resolve(opts.workspace) : undefined;
  const agent = String(opts.agent ?? '').trim().toLowerCase();
  if (!agent) return undefined;
  const chain = [original];
  let current = original;
  let result: SessionAlias | undefined;
  let firstSwitchedAt: number | undefined;
  let sawSwitchState = false;
  let firstDetectedBy: string | undefined;
  for (let depth = 0; depth < MAX_CHAIN; depth++) {
    const step = findDirectSuccessor(current, opts, home, workspace);
    if (!step?.candidate.sessionId) break;
    const next = step.candidate.sessionId;
    if (chain.includes(next)) break;
    chain.push(next);
    if (!firstDetectedBy) {
      sawSwitchState = step.switchedAt !== undefined;
      firstDetectedBy = sawSwitchState ? 'switch-state+transcript' : 'transcript';
      firstSwitchedAt = step.switchedAt ?? step.candidate.at;
    }
    result = {
      from: original,
      to: next,
      agent,
      workspace,
      detectedBy: sawSwitchState ? 'switch-state+transcript' : 'transcript',
      switchedAt: firstSwitchedAt ?? step.switchedAt ?? step.candidate.at,
      chain: [...chain],
    };
    current = next;
  }
  return result;
}
