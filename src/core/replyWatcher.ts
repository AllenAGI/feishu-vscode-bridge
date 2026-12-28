import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeProjectDir } from './localSessions.ts';

export interface AssistantReplyText {
  /** Stable dedup key for this transcript entry. */
  key: string;
  text: string;
}

export interface TranscriptChunk {
  items: any[];
  nextOffset: number;
}

function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

/**
 * Read complete JSONL records appended at byte offset. An incomplete trailing
 * line is left for the next poll so partial JSON is never emitted.
 */
export function readNewTranscriptItems(file: string, offset: number, maxBytes = 4 * 1024 * 1024): TranscriptChunk {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { items: [], nextOffset: offset };
  }
  if (size < offset) {
    // Transcript was rotated/truncated: restart from the beginning.
    offset = 0;
  }
  if (size <= offset) return { items: [], nextOffset: offset };
  const start = offset;
  const length = Math.min(size - start, maxBytes);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, start);
    if (read <= 0) return { items: [], nextOffset: start };
    const lastNl = buf.lastIndexOf(0x0a, read - 1);
    if (lastNl < 0) return { items: [], nextOffset: start };
    const text = buf.subarray(0, lastNl + 1).toString('utf8');
    const items: any[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch {
        /* skip malformed/partial line */
      }
    }
    return { items, nextOffset: start + lastNl + 1 };
  } catch {
    return { items: [], nextOffset: offset };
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

/** Resolve the JSONL transcript for a Claude/Codex session, if present on disk. */
export function findReplyTranscriptPath(
  agent: string,
  sessionId: string,
  workspace: string,
  homeDir = os.homedir(),
): string | undefined {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return undefined;
  const kind = String(agent ?? '').toLowerCase();
  if (kind === 'codex') {
    const root = path.join(homeDir, '.codex', 'sessions');
    try {
      const rels = (fs.readdirSync(root, { recursive: true } as any) as string[])
        .map((x) => String(x))
        .filter((n) => n.endsWith('.jsonl') && path.basename(n).includes(sid));
      const files = rels
        .map((rel) => path.join(root, rel))
        .map((file) => {
          try {
            return { file, mtime: fs.statSync(file).mtimeMs };
          } catch {
            return { file, mtime: 0 };
          }
        })
        .filter((item) => item.mtime > 0)
        .sort((a, b) => b.mtime - a.mtime);
      return files[0]?.file;
    } catch {
      return undefined;
    }
  }
  if (kind === 'claude') {
    const projectsRoot = path.join(homeDir, '.claude', 'projects');
    if (workspace && path.isAbsolute(workspace)) {
      const direct = path.join(claudeProjectDir(workspace, projectsRoot), `${sid}.jsonl`);
      if (fs.existsSync(direct)) return direct;
    }
    try {
      for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(projectsRoot, entry.name, `${sid}.jsonl`);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      /* no projects dir yet */
    }
  }
  return undefined;
}

function timestampMs(item: any): number | undefined {
  const raw = item?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function keepRecent(item: any, minTimestampMs?: number): boolean {
  if (minTimestampMs === undefined) return true;
  const ts = timestampMs(item);
  if (ts === undefined) return true;
  return ts >= minTimestampMs;
}

/** Extract assistant text messages from Claude Code transcript entries. */
export function extractClaudeAssistantTexts(items: any[], minTimestampMs?: number): AssistantReplyText[] {
  const out: AssistantReplyText[] = [];
  for (const item of items) {
    if (!item || item.type !== 'assistant') continue;
    if (!keepRecent(item, minTimestampMs)) continue;
    const message = item.message;
    if (!message || (message.role && message.role !== 'assistant')) continue;
    const content = message.content;
    const parts: string[] = [];
    if (typeof content === 'string') {
      if (content.trim()) parts.push(content.trim());
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push(block.text.trim());
        }
      }
    }
    const text = parts.join('\n').trim();
    if (!text) continue;
    const key =
      typeof item.uuid === 'string' && item.uuid
        ? `c:${item.uuid}`
        : `c:${String(message.id ?? '')}:${hashText(text)}`;
    out.push({ key, text });
  }
  return out;
}

/** Extract assistant text messages from Codex rollout JSONL entries. */
export function extractCodexAssistantTexts(items: any[], minTimestampMs?: number): AssistantReplyText[] {
  const out: AssistantReplyText[] = [];
  for (const record of items) {
    if (!record || record.type !== 'response_item') continue;
    if (!keepRecent(record, minTimestampMs)) continue;
    const payload = record.payload;
    if (!payload || payload.type !== 'message' || payload.role !== 'assistant') continue;
    const content = payload.content;
    const parts: string[] = [];
    if (typeof content === 'string') {
      if (content.trim()) parts.push(content.trim());
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'string' && block.trim()) parts.push(block.trim());
        else if (block && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
      }
    }
    const text = parts.join('\n').trim();
    if (!text) continue;
    out.push({ key: `x:${String(record.timestamp ?? '')}:${hashText(text)}`, text });
  }
  return out;
}

export function extractAssistantTexts(
  agent: string,
  items: any[],
  minTimestampMs?: number,
): AssistantReplyText[] {
  const kind = String(agent ?? '').toLowerCase();
  if (kind === 'codex') return extractCodexAssistantTexts(items, minTimestampMs);
  if (kind === 'claude') return extractClaudeAssistantTexts(items, minTimestampMs);
  return [];
}
