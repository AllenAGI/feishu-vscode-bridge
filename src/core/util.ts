import * as fs from 'node:fs';
import * as path from 'node:path';

export function truncate(text: string, max: number): string {
  if (!text) return '';
  const str = String(text);
  if (str.length <= max) return str;
  if (max <= 1) return str.slice(0, max);
  return `${str.slice(0, max - 1)}…`;
}

/** Keep the tail of a long string (useful for logs and error output). */
export function tail(text: string, max: number): string {
  if (!text) return '';
  const str = String(text);
  if (str.length <= max) return str;
  if (max <= 1) return str.slice(-max);
  return `…${str.slice(-(max - 1))}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m${sec ? ` ${sec}s` : ''}`;
  const hr = Math.floor(min / 60);
  const rem = min % 60;
  return `${hr}h${rem ? ` ${rem}m` : ''}`;
}

export function formatClock(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function safeJsonParse<T = unknown>(text: unknown): T | null {
  if (typeof text !== 'string' || !text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function ensureDirSync(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeFileAtomicSync(file: string, content: string): void {
  ensureDirSync(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

export function readTailSync(file: string, maxChars: number): string {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= maxChars * 4) {
      const text = fs.readFileSync(file, 'utf8');
      return truncate(text, maxChars) === text ? text : tail(text, maxChars);
    }
    const fd = fs.openSync(file, 'r');
    try {
      const size = Math.min(maxChars * 4, stat.size);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, stat.size - size);
      let text = buf.toString('utf8');
      // Drop a possibly cut first line/character sequence.
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
      return tail(text, maxChars);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function firstLine(text: string, max = 80): string {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return truncate(line ?? '', max);
}

/** One-line task overview shown in Feishu cards / notifications (collapsed whitespace, truncated). */
export function taskOverview(text: string, max = 200): string {
  return truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  if (!Number.isFinite(diff)) return '-';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatClock(ts).slice(0, 10);
}

/** UTF-8 byte length (Feishu card/message limits are byte-based). */
export function byteLength(text: string): number {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * Split text into chunks no larger than maxBytes (UTF-8), preferring line
 * boundaries. Returns [] for empty text. Never drops characters.
 */
export function chunkText(text: string, maxBytes = 12000): string[] {
  const str = String(text ?? '');
  if (!str) return [];
  if (maxBytes < 64) maxBytes = 64;
  if (byteLength(str) <= maxBytes) return [str];
  const chunks: string[] = [];
  const flush = (value: string) => {
    if (value) chunks.push(value);
  };
  const splitOversized = (piece: string): string => {
    // Split a single huge line by byte budget using binary search on code units.
    let rest = piece;
    while (rest && byteLength(rest) > maxBytes) {
      let lo = 1;
      let hi = rest.length;
      let best = 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (byteLength(rest.slice(0, mid)) <= maxBytes) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      // Do not split a UTF-16 surrogate pair.
      if (best > 1 && /[\uD800-\uDBFF]/.test(rest[best - 1])) best -= 1;
      flush(rest.slice(0, best));
      rest = rest.slice(best);
    }
    return rest;
  };
  const lines = str.split('\n');
  let current = '';
  for (let i = 0; i < lines.length; i += 1) {
    const piece = `${lines[i]}${i < lines.length - 1 ? '\n' : ''}`;
    if (byteLength(current) + byteLength(piece) <= maxBytes) {
      current += piece;
      continue;
    }
    flush(current);
    current = '';
    if (byteLength(piece) <= maxBytes) {
      current = piece;
    } else {
      current = splitOversized(piece);
    }
  }
  flush(current);
  return chunks;
}

/** Redact high-confidence secrets from text sent to Feishu (keys, tokens, private keys). */
export function redactSecrets(text: string): string {
  let out = String(text ?? '');
  if (!out) return out;
  out = out.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, '[REDACTED PRIVATE KEY]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, '$1***');
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{16,})/g, 'sk-***');
  out = out.replace(/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, 'ghp_***');
  out = out.replace(/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, 'xox-***');
  out = out.replace(/\b(AKIA[0-9A-Z]{16})\b/g, 'AKIA***');
  out = out.replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, 'AIza***');
  out = out.replace(
    /\b(app[_-]?secret|appSecret|api[_-]?key|apiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|secret|password|passwd)\b(\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{12,})/gi,
    '$1$2***',
  );
  return out;
}
