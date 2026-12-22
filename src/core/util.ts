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
