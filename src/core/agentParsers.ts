export interface ParsedAgentLine {
  kind: 'progress' | 'result' | 'error' | 'text' | 'log' | 'hook_stop' | 'context_overflow';
  text?: string;
  /** True for the "会话已启动" init event (not a real assistant answer). */
  init?: boolean;
  isError?: boolean;
  /** A candidate final message that may be overwritten by later lines. */
  finalText?: string;
  /** Agent session/thread id reported in init/start events (Claude session_id, Codex thread_id). */
  sessionId?: string;
  /** Context token count parsed from a context-overflow hook block message. */
  contextTokens?: number;
}

function contextOverflowTokens(text: string): number | undefined {
  if (!text) return undefined;
  const m = /(?:上下文|context)[^\d]{0,8}(\d{3,})\s*tokens/i.exec(text);
  return m ? Number(m[1]) : undefined;
}

function isContextOverflowMessage(text: string): boolean {
  if (!text) return false;
  if (contextOverflowTokens(text) !== undefined) return true;
  return (
    /上下文.{0,20}(?:超过|超限|超出|过长|阈值)/.test(text) ||
    /(?:已超过阈值|自动切换到新会话|切换到新会话)/.test(text) ||
    /context.{0,16}(?:limit|window|exceeded|overflow)/i.test(text)
  );
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function toolSummary(name: unknown, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  if (name === 'Bash' && typeof obj.command === 'string') {
    return `：${obj.command.replace(/\s+/g, ' ').slice(0, 90)}`;
  }
  if (typeof obj.file_path === 'string') return `：${basename(obj.file_path)}`;
  if (typeof obj.path === 'string') return `：${basename(obj.path)}`;
  if (typeof obj.pattern === 'string') return `：${obj.pattern}`;
  if (typeof obj.query === 'string') return `：${obj.query}`;
  return '';
}

/** Claude Code `-p --output-format stream-json --verbose` line parser. */
export function parseClaudeLine(line: string): ParsedAgentLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'log' };
  let o: any;
  try {
    o = JSON.parse(trimmed);
  } catch {
    return { kind: 'text', text: trimmed };
  }
  if (!o || typeof o !== 'object') return { kind: 'log' };

  if (o.type === 'assistant') {
    const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
    const parts: string[] = [];
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        parts.push(b.text.trim());
      } else if (b?.type === 'tool_use') {
        parts.push(`🔧 ${b.name ?? 'tool'}${toolSummary(b.name, b.input)}`);
      }
    }
    if (parts.length) return { kind: 'progress', text: parts.join('\n') };
    return { kind: 'log' };
  }
  if (o.type === 'system' && o.subtype === 'informational') {
    const content = typeof o.content === 'string' ? o.content : '';
    const outcome = o.prompt_submit_outcome;
    const blockedByHook =
      (outcome && typeof outcome === 'object' && outcome.kind === 'blocked_by_hook') ||
      /^UserPromptSubmit operation blocked by hook[:：]/i.test(content.trim());
    if (blockedByHook && isContextOverflowMessage(content)) {
      const out: ParsedAgentLine = { kind: 'context_overflow', text: content };
      const tokens = contextOverflowTokens(content);
      if (tokens !== undefined) out.contextTokens = tokens;
      if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
      return out;
    }
    const stoppedByHook =
      (outcome && typeof outcome === 'object' && outcome.kind === 'stopped_by_hook') ||
      /^Operation stopped by hook[:：]/i.test(content.trim());
    if (stoppedByHook) {
      const out: ParsedAgentLine = { kind: 'hook_stop', text: content };
      if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
      return out;
    }
  }
  if (o.type === 'result') {
    const text = typeof o.result === 'string' ? o.result : '';
    const ending = o.prompt_ending;
    const blockedByHook =
      (ending && typeof ending === 'object' && ending.kind === 'blocked_by_hook') ||
      /^UserPromptSubmit operation blocked by hook[:：]/i.test(text.trim());
    if (blockedByHook && isContextOverflowMessage(text)) {
      const out: ParsedAgentLine = { kind: 'context_overflow', text };
      const tokens = contextOverflowTokens(text);
      if (tokens !== undefined) out.contextTokens = tokens;
      if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
      return out;
    }
    const stoppedByHook =
      (ending && typeof ending === 'object' && ending.kind === 'stopped_by_hook') ||
      /^Operation stopped by hook[:：]/i.test(text.trim());
    if (stoppedByHook) {
      const out: ParsedAgentLine = { kind: 'hook_stop', text };
      if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
      return out;
    }
    const out: ParsedAgentLine = { kind: 'result', text, isError: !!o.is_error };
    if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
    return out;
  }
  if (o.type === 'system' && o.subtype === 'init') {
    const out: ParsedAgentLine = {
      kind: 'progress',
      init: true,
      text: `会话已启动${o.model ? `（${o.model}）` : ''}`,
    };
    if (typeof o.session_id === 'string' && o.session_id) out.sessionId = o.session_id;
    return out;
  }
  if (o.type === 'error') {
    const text = typeof o.message === 'string' ? o.message : typeof o.error === 'string' ? o.error : trimmed;
    return { kind: 'error', text };
  }
  return { kind: 'log' };
}

/** Codex CLI `codex exec --json` line parser. */
export function parseCodexLine(line: string): ParsedAgentLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'log' };
  let o: any;
  try {
    o = JSON.parse(trimmed);
  } catch {
    return { kind: 'text', text: trimmed };
  }
  if (!o || typeof o !== 'object') return { kind: 'log' };

  if (o.type === 'thread.started') {
    const out: ParsedAgentLine = { kind: 'progress', init: true, text: '会话已启动' };
    if (typeof o.thread_id === 'string' && o.thread_id) out.sessionId = o.thread_id;
    return out;
  }
  if (o.type === 'turn.started') return { kind: 'log' };
  if (o.type === 'item.started' || o.type === 'item.updated' || o.type === 'item.completed') {
    const item = o.item ?? {};
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      return { kind: 'progress', text: item.text.trim(), finalText: item.text.trim() };
    }
    if (item.type === 'command_execution' && o.type === 'item.started' && typeof item.command === 'string') {
      return { kind: 'progress', text: `🔧 ${String(item.command).replace(/\s+/g, ' ').slice(0, 100)}` };
    }
    if (item.type === 'reasoning') return { kind: 'log' };
    return { kind: 'log' };
  }
  if (o.type === 'turn.completed') return { kind: 'log' };
  if (o.type === 'turn.failed' || o.type === 'error') {
    const msg = o.message ?? o.error?.message ?? o.error ?? trimmed;
    return { kind: 'error', text: typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 500) };
  }
  return { kind: 'log' };
}

/** Antigravity CLI `agy --output-format stream-json -p=...` line parser. */
export function parseAntigravityLine(line: string): ParsedAgentLine {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'log' };
  let o: any;
  try {
    o = JSON.parse(trimmed);
  } catch {
    return { kind: 'text', text: trimmed };
  }
  if (!o || typeof o !== 'object') return { kind: 'log' };
  if (o.event === 'init') {
    const out: ParsedAgentLine = { kind: 'progress', init: true, text: '会话已启动' };
    const id = o.conversation_id ?? o.init?.conversation_id;
    if (typeof id === 'string' && id) out.sessionId = id;
    return out;
  }
  if (o.event === 'step_update') {
    const step = o.step_update ?? {};
    if (step.step_type === 'agent_response' && step.state === 'ACTIVE') {
      const delta = typeof step.text_delta === 'string' ? step.text_delta.trim() : '';
      if (delta) return { kind: 'progress', text: delta };
    }
    return { kind: 'log' };
  }
  if (o.event === 'result') {
    const res = o.result ?? {};
    const ok = String(res.status ?? '').toUpperCase() === 'SUCCESS';
    const text = typeof res.response === 'string' ? res.response : '';
    let errorText = typeof res.error === 'string' ? res.error : '';
    if (!errorText && typeof res.error === 'object' && res.error) {
      errorText = typeof res.error.message === 'string' ? res.error.message : JSON.stringify(res.error);
    }
    const out: ParsedAgentLine = ok
      ? { kind: 'result', text, isError: false }
      : { kind: 'error', text: errorText || text || `Antigravity 执行失败（${res.status ?? 'unknown'}）` };
    if (typeof res.conversation_id === 'string' && res.conversation_id) out.sessionId = res.conversation_id;
    return out;
  }
  if (o.event === 'error' || o.error) {
    const msg = o.message ?? o.error?.message ?? o.error ?? trimmed;
    return { kind: 'error', text: typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 500) };
  }
  return { kind: 'log' };
}

export function parseAgentLine(agent: string, line: string): ParsedAgentLine {
  if (agent === 'claude') return parseClaudeLine(line);
  if (agent === 'codex') return parseCodexLine(line);
  if (agent === 'antigravity') return parseAntigravityLine(line);
  // Custom agents: accept either Claude/Codex style JSON or plain text.
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'log' };
  if (trimmed.startsWith('{')) {
    const parsed = parseClaudeLine(trimmed);
    if (parsed.kind !== 'text' && parsed.kind !== 'log') return parsed;
    const codex = parseCodexLine(trimmed);
    if (codex.kind !== 'log' && codex.kind !== 'text') return codex;
    return { kind: 'text', text: trimmed };
  }
  return { kind: 'text', text: trimmed };
}
