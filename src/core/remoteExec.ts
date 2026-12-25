import type { WindowRegistration } from './registry.ts';
import type { QuotedDeliveryRequest } from './types.ts';

export type ClaudeChatRequest = QuotedDeliveryRequest;

/** Ask another VS Code window to deliver a prompt into its Claude Code chat UI. */
export async function invokeClaudeChatOnWindow(
  reg: WindowRegistration,
  req: ClaudeChatRequest,
): Promise<{ ok: boolean; error?: string; mode?: import('./types.ts').QuotedDeliveryResult['mode'] }> {
  try {
    const response = await fetch(`http://127.0.0.1:${reg.port}/claude-chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text().catch(() => '');
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      return {
        ok: false,
        error: (typeof data?.error === 'string' && data.error) || `执行窗口返回 HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`,
      };
    }
    if (!data || typeof data !== 'object') return { ok: false, error: '执行窗口返回无效响应' };
    const mode =
      data.mode === 'panel-input' || data.mode === 'panel-opened' || data.mode === 'terminal-input' || data.mode === 'terminal-opened'
        ? data.mode
        : undefined;
    return { ok: !!data.ok, error: typeof data.error === 'string' ? data.error : undefined, mode };
  } catch (error) {
    return {
      ok: false,
      error: `无法连接执行窗口：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export interface RemoteExecRequest {
  taskId: number;
  command: string;
  args: string[];
  cwd: string;
  /** Extra environment variables merged over the worker window's process.env. */
  env: Record<string, string>;
  onStdout(line: string): void;
  onStderr(line: string): void;
  onExit(code: number | null, signal: string | null): void;
  onError(message: string): void;
}

export interface RemoteExecHandle {
  kill(): void;
}

/**
 * Ask another VS Code window's WindowAgent to spawn the agent process in its
 * workspace and stream stdout/stderr back as NDJSON. Exactly one of onExit /
 * onError is called.
 */
export function execOnWindow(reg: WindowRegistration, req: RemoteExecRequest): RemoteExecHandle {
  let done = false;
  const auth = { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' };
  const finishExit = (code: number | null, signal: string | null): void => {
    if (done) return;
    done = true;
    req.onExit(code, signal);
  };
  const fail = (message: string): void => {
    if (done) return;
    done = true;
    req.onError(message);
  };

  void (async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${reg.port}/exec`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          taskId: req.taskId,
          command: req.command,
          args: req.args,
          cwd: req.cwd,
          env: req.env,
        }),
      });
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '');
        fail(`执行窗口返回 HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`);
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawExit = false;
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line) continue;
          let evt: any;
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt?.type === 'line') {
            const text = String(evt.text ?? '');
            if (evt.stream === 'stderr') req.onStderr(text);
            else req.onStdout(text);
          } else if (evt?.type === 'exit') {
            sawExit = true;
            finishExit(typeof evt.code === 'number' ? evt.code : null, typeof evt.signal === 'string' ? evt.signal : null);
          } else if (evt?.type === 'error') {
            sawExit = true;
            fail(String(evt.error ?? '执行窗口返回错误'));
          }
        }
      }
      if (!sawExit) fail('执行任务的 VS Code 窗口已关闭或断开连接');
    } catch (error) {
      if (done) return;
      fail(`无法连接执行任务的 VS Code 窗口：${error instanceof Error ? error.message : String(error)}`);
    }
  })();

  return {
    kill: () => {
      void fetch(`http://127.0.0.1:${reg.port}/kill`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ taskId: req.taskId }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => undefined);
    },
  };
}
