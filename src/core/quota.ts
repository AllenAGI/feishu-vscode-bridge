import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface CapacityResult {
  data?: Record<string, any>;
  error?: string;
  /** Optional clock override for renders/tests; defaults to Date.now(). */
  now?: number;
}

export interface QuotaReport {
  text: string;
  /** True when an active/primary quota window is at or below 5%. */
  hasLow: boolean;
}

const WINDOW_LABELS: Array<[string, string]> = [
  ['five_hour', '5 小时'],
  ['weekly', '每周'],
  ['monthly', '每月'],
  ['daily', '每日'],
];

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  qwen: 'Qwen',
  copilot: 'Copilot',
  cline: 'Cline',
};

/** Locate the ai-capacity helper (override with FEISHU_BRIDGE_CAPACITY_BIN for tests/custom installs). */
export function capacityBinary(): string {
  const override = String(process.env.FEISHU_BRIDGE_CAPACITY_BIN ?? '').trim();
  if (override) return override;
  const local = path.join(os.homedir(), '.local', 'bin', 'ai-capacity');
  try {
    if (fs.existsSync(local)) return local;
  } catch {
    /* ignore */
  }
  return 'ai-capacity';
}

/** Run `ai-capacity --json` and return its parsed object (or a concise error). */
export function fetchCapacity(
  opts: { timeoutMs?: number; binary?: string; args?: string[] } = {},
): Promise<CapacityResult> {
  const binary = opts.binary ?? capacityBinary();
  const args = opts.args ?? ['--json'];
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { timeout: opts.timeoutMs ?? 25_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail =
            String(stderr || '')
              .split('\n')
              .map((line) => line.trim())
              .find(Boolean) ||
            error.message ||
            '未知错误';
          resolve({ error: detail.slice(0, 400) });
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout ?? ''));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            resolve({ error: '额度命令输出不是 JSON 对象' });
            return;
          }
          resolve({ data: parsed as Record<string, any> });
        } catch (parseError) {
          resolve({
            error: `额度命令输出无法解析为 JSON：${parseError instanceof Error ? parseError.message : String(parseError)}`,
          });
        }
      },
    );
  });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function relativeReset(diffMs: number): string {
  if (diffMs <= 0) return '已到重置时间';
  const minutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分钟后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

function formatResetTime(value: unknown, nowMs: number): string {
  const ms = parseEpochMs(value);
  if (ms === undefined) return '—';
  const d = new Date(ms);
  const n = new Date(nowMs);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const resetDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((resetDayStart - dayStart) / 86_400_000);
  let label: string;
  if (dayDiff === 0) label = `今天 ${hm}`;
  else if (dayDiff === 1) label = `明天 ${hm}`;
  else if (dayDiff === -1) label = `昨天 ${hm}`;
  else if (d.getFullYear() === n.getFullYear()) label = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  else label = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${label}（${relativeReset(ms - nowMs)}）`;
}

function formatDateTime(value: unknown, nowMs: number): string {
  const ms = parseEpochMs(value) ?? nowMs;
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

function pctText(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function remainingNumber(window: any): number | undefined {
  if (!window || typeof window !== 'object') return undefined;
  const n = Number(window.remaining_percent);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : undefined;
}

interface RenderContext {
  now: number;
  hasLow: boolean;
  out: string[];
}

function renderWindows(ctx: RenderContext, object: any, indent = '  ', trackLow = true): number {
  if (!object || typeof object !== 'object') return 0;
  let rendered = 0;
  const keys = new Set(WINDOW_LABELS.map(([key]) => key));
  for (const [key, label] of WINDOW_LABELS) {
    const window = object[key];
    if (!window || typeof window !== 'object') continue;
    const rem = remainingNumber(window);
    if (rem === undefined && (window.resets_at === undefined || window.resets_at === null)) continue;
    if (trackLow && rem !== undefined && rem <= 5) ctx.hasLow = true;
    const icon = rem === undefined ? '⚪' : rem <= 5 ? '🔴' : rem <= 20 ? '🟠' : '🟢';
    const parts: string[] = [];
    if (rem !== undefined) parts.push(`剩余 **${pctText(rem)}**`);
    if (window.resets_at !== undefined && window.resets_at !== null) {
      parts.push(`重置 ${formatResetTime(window.resets_at, ctx.now)}`);
    }
    if (!parts.length) continue;
    ctx.out.push(`${indent}- ${icon} ${label}：${parts.join(' · ')}`);
    rendered += 1;
  }
  // Unknown window-like fields (future capacity API additions).
  for (const [key, value] of Object.entries(object)) {
    if (keys.has(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const window = value as any;
    if (window.remaining_percent === undefined && window.resets_at === undefined) continue;
    const rem = remainingNumber(window);
    if (trackLow && rem !== undefined && rem <= 5) ctx.hasLow = true;
    const parts: string[] = [];
    if (rem !== undefined) parts.push(`剩余 **${pctText(rem)}**`);
    if (window.resets_at !== undefined && window.resets_at !== null) {
      parts.push(`重置 ${formatResetTime(window.resets_at, ctx.now)}`);
    }
    if (parts.length) {
      ctx.out.push(`${indent}- ${key}：${parts.join(' · ')}`);
      rendered += 1;
    }
  }
  return rendered;
}

function hasAnyWindow(object: any): boolean {
  if (!object || typeof object !== 'object') return false;
  return WINDOW_LABELS.some(([key]) => object[key] && typeof object[key] === 'object');
}

function renderCodex(ctx: RenderContext, slot: any): void {
  if (!slot) return;
  ctx.out.push('**Codex**');
  const accounts = Array.isArray(slot) ? slot : [slot];
  if (!accounts.length) {
    ctx.out.push('- （无账号数据）');
    ctx.out.push('');
    return;
  }
  const ordered = [...accounts].sort((a, b) => Number(Boolean(b?.active)) - Number(Boolean(a?.active)));
  for (const account of ordered) {
    if (!account || typeof account !== 'object') continue;
    const name = String(account.name || 'account');
    const tags: string[] = [];
    if (account.active) tags.push('✅ 当前');
    if (account.plan) tags.push(String(account.plan));
    if (account.limit_reached) tags.push('❌ 已限额');
    ctx.out.push(`- **${name}**${tags.length ? `（${tags.join(' · ')}）` : ''}`);
    if (account.error) {
      ctx.out.push(`  - ⚠️ ${String(account.error)}`);
      continue;
    }
    const lowBefore = ctx.hasLow;
    const rendered = renderWindows(ctx, account, '  ', Boolean(account.active));
    if (!account.active) ctx.hasLow = lowBefore;
    if (!rendered) ctx.out.push('  - ⚪ 无额度数据');
  }
  ctx.out.push('');
}

function renderCline(ctx: RenderContext, slot: any): void {
  const bits: string[] = [];
  if (slot.balance !== undefined && slot.balance !== null) bits.push(`余额 **${String(slot.balance)}**`);
  const plan = slot.plan && typeof slot.plan === 'object' ? slot.plan : undefined;
  if (plan?.name) bits.push(String(plan.name));
  if (plan?.current_period_end !== undefined && plan?.current_period_end !== null) {
    bits.push(`周期结束 ${formatResetTime(plan.current_period_end, ctx.now)}`);
  }
  if (slot.note) bits.push(String(slot.note));
  ctx.out.push(`**Cline**：${bits.length ? bits.join(' · ') : '⚪ 无额度数据'}`);
  ctx.out.push('');
}

function renderSingle(ctx: RenderContext, key: string, slot: any): void {
  if (!slot || typeof slot !== 'object') return;
  const label =
    (typeof slot.label === 'string' && slot.label.trim()) || PROVIDER_LABELS[key] || key;
  if (key === 'cline' || slot.plan || slot.balance !== undefined) {
    if (key === 'cline' || !hasAnyWindow(slot)) {
      renderCline(ctx, { ...slot, note: slot.note ?? slot.error });
      return;
    }
  }
  if (slot.error) {
    ctx.out.push(`**${label}**：⚠️ ${String(slot.error)}`);
    ctx.out.push('');
    return;
  }
  if (!hasAnyWindow(slot)) {
    if (slot.note) {
      ctx.out.push(`**${label}**：ℹ️ ${String(slot.note)}`);
      ctx.out.push('');
    }
    return;
  }
  ctx.out.push(`**${label}**`);
  renderWindows(ctx, slot);
  if (slot.note) ctx.out.push(`  - ℹ️ ${String(slot.note)}`);
  ctx.out.push('');
}

function renderAntigravity(ctx: RenderContext, slot: any): void {
  if (!slot || typeof slot !== 'object') return;
  const label = (typeof slot.label === 'string' && slot.label.trim()) || 'Antigravity';
  if (slot.error) {
    ctx.out.push(`**${label}**：⚠️ ${String(slot.error)}`);
    ctx.out.push('');
    return;
  }
  const groups = slot.groups && typeof slot.groups === 'object' && !Array.isArray(slot.groups) ? slot.groups : null;
  if (groups && Object.keys(groups).length) {
    ctx.out.push(`**${label}**`);
    for (const [groupKey, group] of Object.entries(groups)) {
      if (!group || typeof group !== 'object') continue;
      const groupLabel = groupKey === 'gemini' ? 'Gemini' : groupKey === 'claude' ? 'Claude' : groupKey;
      const before = ctx.out.length;
      ctx.out.push(`- **${groupLabel}**`);
      const rendered = renderWindows(ctx, group, '  ');
      if (!rendered) ctx.out.splice(before);
    }
    ctx.out.push('');
    return;
  }
  renderSingle(ctx, 'antigravity', slot);
}

/** Format a capacity JSON payload into Feishu card markdown. */
export function buildQuotaReport(data: Record<string, any>, now = Date.now()): QuotaReport {
  const ctx: RenderContext = { now, hasLow: false, out: [] };
  renderCodex(ctx, data?.codex);
  renderSingle(ctx, 'claude', data?.claude);
  renderAntigravity(ctx, data?.antigravity);
  renderSingle(ctx, 'gemini', data?.gemini);
  renderSingle(ctx, 'qwen', data?.qwen);
  renderSingle(ctx, 'copilot', data?.copilot);
  renderSingle(ctx, 'cline', data?.cline);
  const known = new Set([
    'schema',
    'fetched_at',
    'providers',
    'codex',
    'claude',
    'antigravity',
    'gemini',
    'qwen',
    'copilot',
    'cline',
  ]);
  for (const [key, value] of Object.entries(data ?? {})) {
    if (known.has(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    renderSingle(ctx, key, value);
  }
  while (ctx.out.length && ctx.out[ctx.out.length - 1] === '') ctx.out.pop();
  ctx.out.push('', `_数据时间：${formatDateTime(data?.fetched_at, now)} · 来源：ai-capacity --json · 发 \`/quota\` 刷新_`);
  return { text: ctx.out.join('\n'), hasLow: ctx.hasLow };
}
