import type { ClaudeSessionRecord } from './terminalDelivery.ts';

export interface ActiveChildLike {
  pid?: number;
  stdin?: {
    write(chunk: string | Uint8Array, encoding?: BufferEncoding): boolean;
    destroyed?: boolean;
    writableEnded?: boolean;
  };
}

/**
 * stdin frame used by the Claude Code VS Code extension when the user submits a
 * chat message (`--input-format stream-json --replay-user-messages`). The CLI
 * echoes it back on stdout, so the live chat webview renders and runs it.
 */
export function buildClaudePanelInputLine(prompt: string): string {
  return (
    JSON.stringify({
      type: 'user',
      session_id: '',
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
      parent_tool_use_id: null,
    }) + '\n'
  );
}

/**
 * Pick the child process spawned by this VS Code extension host that is hosting
 * the live Claude Code chat session (entrypoint claude-vscode). Other processes
 * for the same session (e.g. a CLI/terminal `claude --resume`) are not children
 * of this extension host and must not receive stdin input.
 */
export function pickClaudePanelChild<T extends ActiveChildLike>(
  handles: T[],
  records: ClaudeSessionRecord[],
): T | undefined {
  const candidates = records.filter((r) => !r.entrypoint || r.entrypoint === 'claude-vscode');
  if (!candidates.length) return undefined;
  for (const handle of handles) {
    if (!handle || typeof handle !== 'object') continue;
    const pid = Number(handle.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!candidates.some((r) => r.pid === pid)) continue;
    const stdin = handle.stdin;
    if (!stdin || typeof stdin.write !== 'function') continue;
    if (stdin.destroyed || stdin.writableEnded) continue;
    return handle;
  }
  return undefined;
}
