import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorkspaceInfo } from './types.ts';
import { writeFileAtomicSync } from './util.ts';

/** What each VS Code window publishes so the primary window can route tasks to it. */
export interface WindowRegistration {
  windowId: string;
  pid: number;
  port: number;
  token: string;
  workspaces: WorkspaceInfo[];
  startedAt: number;
  heartbeatAt: number;
}

export function registryDir(homeDir: string): string {
  return path.join(homeDir, 'windows');
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function registrationFile(homeDir: string, windowId: string): string {
  return path.join(registryDir(homeDir), `${windowId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

export function writeRegistration(homeDir: string, reg: WindowRegistration): void {
  writeFileAtomicSync(registrationFile(homeDir, reg.windowId), JSON.stringify(reg, null, 2));
}

export function removeRegistration(homeDir: string, windowId: string): void {
  try {
    fs.unlinkSync(registrationFile(homeDir, windowId));
  } catch {
    /* already gone */
  }
}

/** Live registrations of VS Code windows sharing this bridge home. Stale entries are cleaned up. */
export function listWindows(homeDir: string, opts: { maxAgeMs?: number } = {}): WindowRegistration[] {
  const dir = registryDir(homeDir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const now = Date.now();
  const maxAge = opts.maxAgeMs ?? 15_000;
  const out: WindowRegistration[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const reg = JSON.parse(fs.readFileSync(file, 'utf8')) as WindowRegistration;
      const fresh =
        typeof reg?.heartbeatAt === 'number' &&
        now - reg.heartbeatAt <= maxAge &&
        pidAlive(Number(reg.pid));
      if (!fresh) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (!reg.windowId || !reg.port || !reg.token) continue;
      if (!Array.isArray(reg.workspaces)) reg.workspaces = [];
      out.push(reg);
    } catch {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
  }
  out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return out;
}
