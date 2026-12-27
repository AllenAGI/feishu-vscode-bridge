import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TERMINAL_WORKSPACE_KEY, TERMINAL_WORKSPACE_NAME, type WorkspaceInfo } from './types.ts';

/**
 * Stable binding key for a workspace. `terminal-cli` uses `@terminal-cli` so its binding
 * follows the latest terminal cwd without colliding with real workspaces sharing that path.
 */
export function workspaceBindingKey(ws: WorkspaceInfo): string {
  if (ws.virtualKey) return ws.virtualKey;
  if (ws.virtual && ws.name === TERMINAL_WORKSPACE_NAME) return TERMINAL_WORKSPACE_KEY;
  return ws.path;
}

/** Path of the user-editable extra virtual workspace list under a bridge home. */
export function extraWorkspacesFile(homeDir: string): string {
  return path.join(homeDir, 'data', 'extra-workspaces.json');
}

/**
 * Load fixed-directory virtual workspaces from `<home>/data/extra-workspaces.json`:
 * either `["/path", ...]` or `[{"name": "...", "path": "..."}, ...]` (supports `~`).
 * They run locally in the primary host like `terminal-cli`, but keep a fixed
 * directory (no VS Code window needed). Missing/non-directory/duplicate entries
 * and `terminal-cli` (reserved dynamic workspace) are skipped.
 */
export function loadExtraWorkspaces(homeDir: string): WorkspaceInfo[] {
  if (!homeDir) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(extraWorkspacesFile(homeDir), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let name = '';
    let dirRaw = '';
    if (typeof item === 'string') {
      dirRaw = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as { name?: unknown; path?: unknown };
      name = typeof obj.name === 'string' ? obj.name.trim() : '';
      dirRaw = typeof obj.path === 'string' ? obj.path.trim() : '';
    }
    if (!dirRaw) continue;
    let dir = dirRaw;
    if (dir === '~') dir = os.homedir();
    else if (dir.startsWith('~/')) dir = path.join(os.homedir(), dir.slice(2));
    dir = path.resolve(dir);
    if (seen.has(dir)) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const finalName = (name || path.basename(dir)).trim();
    if (!finalName || finalName === TERMINAL_WORKSPACE_NAME) continue;
    seen.add(dir);
    out.push({ name: finalName, path: dir, virtual: true });
  }
  return out;
}
