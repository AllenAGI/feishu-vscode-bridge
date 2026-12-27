import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Deliver a Feishu quoted follow-up into the Antigravity chat panel running in
 * VS Code. The VS Code Antigravity extension starts a local hub process
 * (`agy --hub --hub-port <port> --app_data_dir=antigravity --add-dir=<ws>`),
 * whose web UI talks to the Go server through Connect-style JSON RPC at
 * `POST /exa.language_server_pb.LanguageServerService/<Method>`. Typing in the
 * VS Code chat panel calls `SendUserCascadeMessage`; we call the same RPC with
 * the conversation's previous model/agent config so the live panel receives
 * and runs the message.
 */

export const ANTIGRAVITY_LS_SERVICE = 'exa.language_server_pb.LanguageServerService';
const ANTIGRAVITY_PROFILE_FLAG = '--app_data_dir=antigravity';
const STEP_BATCH_SIZE = 40;

export interface AntigravityHub {
  pid: number;
  port: number;
  csrfToken: string;
  /** Directories passed to the hub via `--add-dir`. */
  addDirs: string[];
  /** Daemon registry file this entry came from. */
  file: string;
}

export interface AntigravityDeliveryDeps {
  /** Override `~/.gemini` parent; defaults to os.homedir(). */
  homeDir?: string;
  /** Override the daemon registry directory directly (tests). */
  daemonDir?: string;
  /** Return the NUL-separated / space-joined cmdline for a pid, or undefined. */
  readCmdline?: (pid: number) => string | undefined;
  /** Override fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Per-RPC timeout in milliseconds. */
  timeoutMs?: number;
}

export interface AntigravityDeliveryResult {
  ok: boolean;
  error?: string;
}

export class AntigravityRpcError extends Error {
  code?: string;
  status?: number;

  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'AntigravityRpcError';
    this.code = code;
    this.status = status;
  }
}

export function defaultAntigravityDaemonDir(homeDir = os.homedir()): string {
  return path.join(homeDir, '.gemini', 'antigravity', 'daemon');
}

export function readProcCmdline(pid: number): string | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const text = raw.replace(/\0+/g, ' ').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/** Extract repeated `--flag=value` / `--flag value` options from a command line. */
function flagValues(cmdline: string, flag: string): string[] {
  const tokens = cmdline.split(/\s+/).filter(Boolean);
  const values: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === flag && i + 1 < tokens.length) {
      values.push(tokens[i + 1]);
      i += 1;
    } else if (token.startsWith(`${flag}=`)) {
      values.push(token.slice(flag.length + 1));
    }
  }
  return values;
}

function hasExactFlag(cmdline: string, flag: string): boolean {
  return cmdline.split(/\s+/).includes(flag);
}

/**
 * Parse a hub process command line. Returns its `--add-dir` directories when it
 * is a VS Code Antigravity hub (uses app_data_dir=antigravity, not the terminal CLI).
 */
export function parseAntigravityHubCmdline(cmdline: string): string[] | undefined {
  if (!cmdline) return undefined;
  if (!hasExactFlag(cmdline, '--hub')) return undefined;
  const profiles = flagValues(cmdline, '--app_data_dir');
  if (!profiles.includes('antigravity')) return undefined;
  const dirs = flagValues(cmdline, '--add-dir').map((dir) => path.resolve(dir));
  return [...new Set(dirs)];
}

function isPathWithin(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Rank hubs for a workspace: exact `--add-dir` match first, then parent/child matches. */
export function pickAntigravityHubsForWorkspace(hubs: AntigravityHub[], workspace: string): AntigravityHub[] {
  const target = path.resolve(workspace);
  const scored: Array<{ hub: AntigravityHub; score: number }> = [];
  for (const hub of hubs) {
    let best = 0;
    for (const dir of hub.addDirs) {
      const resolved = path.resolve(dir);
      if (resolved === target) best = Math.max(best, 2);
      else if (isPathWithin(resolved, target) || isPathWithin(target, resolved)) best = Math.max(best, 1);
    }
    if (best > 0) scored.push({ hub, score: best });
  }
  scored.sort((a, b) => b.score - a.score || b.hub.pid - a.hub.pid);
  return scored.map((item) => item.hub);
}

/** Read running VS Code Antigravity hub registrations from `~/.gemini/antigravity/daemon`. */
export function listAntigravityHubs(deps: AntigravityDeliveryDeps = {}): AntigravityHub[] {
  const daemonDir = deps.daemonDir ?? defaultAntigravityDaemonDir(deps.homeDir);
  const readCmdline = deps.readCmdline ?? readProcCmdline;
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir);
  } catch {
    return [];
  }
  const hubs: AntigravityHub[] = [];
  const seenPids = new Set<number>();
  for (const name of names) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    const file = path.join(daemonDir, name);
    let raw: any;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const pid = Number(raw?.pid);
    const port = Number(raw?.httpPort);
    const csrfToken = typeof raw?.csrfToken === 'string' ? raw.csrfToken.trim() : '';
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !csrfToken) continue;
    if (seenPids.has(pid)) continue;
    const cmdline = readCmdline(pid);
    if (!cmdline) continue;
    const addDirs = parseAntigravityHubCmdline(cmdline);
    if (!addDirs) continue;
    seenPids.add(pid);
    hubs.push({ pid, port, csrfToken, addDirs, file });
  }
  return hubs;
}

export function findAntigravityHubsForWorkspace(
  workspace: string,
  deps: AntigravityDeliveryDeps = {},
): AntigravityHub[] {
  return pickAntigravityHubsForWorkspace(listAntigravityHubs(deps), workspace);
}

export async function callAntigravityHubRpc<T = any>(
  hub: Pick<AntigravityHub, 'port' | 'csrfToken'>,
  method: string,
  body: Record<string, unknown>,
  deps: AntigravityDeliveryDeps = {},
): Promise<T> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 20000;
  const response = await fetchImpl(`http://127.0.0.1:${hub.port}/${ANTIGRAVITY_LS_SERVICE}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': hub.csrfToken,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text().catch(() => '');
  let data: any;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : undefined;
    const message =
      typeof data?.message === 'string' && data.message
        ? data.message
        : `HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`;
    throw new AntigravityRpcError(message, code, response.status);
  }
  return (data && typeof data === 'object' ? data : {}) as T;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof AntigravityRpcError && error.code === 'not_found';
}

function pickModelFromConfig(config: any): string | undefined {
  const model = config?.modelOrAlias?.model ?? config?.modelId;
  return typeof model === 'string' && model ? model : undefined;
}

async function defaultPlanModel(hub: AntigravityHub, deps: AntigravityDeliveryDeps): Promise<string | undefined> {
  const data = await callAntigravityHubRpc<any>(hub, 'GetCascadeModelConfigData', {}, deps);
  return (
    pickModelFromConfig(data?.defaultOverrideModelConfig) ??
    pickModelFromConfig(Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs[0] : undefined)
  );
}

interface TurnContext {
  userConfig?: Record<string, unknown>;
  userAgentSpec?: Record<string, unknown>;
  lastModel?: string;
}

/**
 * Read the conversation's previous turn config from the hub (FULL verbosity is
 * needed for `userInput.userConfig`; scan backwards in small batches from the
 * end using the lightweight step count so long conversations stay cheap).
 */
async function loadLastTurnContext(
  hub: AntigravityHub,
  cascadeId: string,
  deps: AntigravityDeliveryDeps,
): Promise<TurnContext> {
  const result: TurnContext = {};

  const scan = (steps: any[]): boolean => {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const type = String(step.type ?? '');
      if (!result.lastModel && type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
        const metadata = step.metadata ?? {};
        const model = metadata.generatorModel ?? metadata.modelUsage?.model;
        if (typeof model === 'string' && model) result.lastModel = model;
      }
      if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        const input = step.userInput;
        if (input && typeof input === 'object') {
          const config = input.userConfig;
          if (config && typeof config === 'object' && !Array.isArray(config) && Object.keys(config).length) {
            result.userConfig = config as Record<string, unknown>;
            if (input.userAgentSpec && typeof input.userAgentSpec === 'object') {
              result.userAgentSpec = input.userAgentSpec as Record<string, unknown>;
            }
            return true;
          }
        }
      }
    }
    return Boolean(result.userConfig);
  };

  let numSteps: number | undefined;
  try {
    const meta = await callAntigravityHubRpc<any>(hub, 'GetConversationMetadata', { conversationId: cascadeId }, deps);
    const total = Number(meta?.numSteps);
    if (Number.isInteger(total) && total > 0) numSteps = total;
  } catch (error) {
    if (isNotFound(error)) throw error;
    // Fall through to a full single fetch when the count RPC is unavailable.
  }

  if (numSteps) {
    let end = numSteps;
    while (end > 0) {
      const start = Math.max(0, end - STEP_BATCH_SIZE);
      const response = await callAntigravityHubRpc<any>(
        hub,
        'GetCascadeTrajectorySteps',
        {
          cascadeId,
          trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_FULL',
          stepOffset: start,
        },
        deps,
      );
      const steps = Array.isArray(response?.steps) ? response.steps : [];
      if (!steps.length) break;
      if (scan(steps)) break;
      if (start === 0) break;
      end = start;
    }
  } else {
    const response = await callAntigravityHubRpc<any>(
      hub,
      'GetCascadeTrajectorySteps',
      {
        cascadeId,
        trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_FULL',
        stepOffset: 0,
      },
      deps,
    );
    scan(Array.isArray(response?.steps) ? response.steps : []);
  }
  return result;
}

/** Build the same JSON body the Antigravity web UI posts when the user hits Enter. */
export async function buildAntigravitySendBody(
  hub: AntigravityHub,
  cascadeId: string,
  prompt: string,
  deps: AntigravityDeliveryDeps = {},
): Promise<Record<string, unknown>> {
  const ctx = await loadLastTurnContext(hub, cascadeId, deps);
  let cascadeConfig: Record<string, any> =
    ctx.userConfig && typeof ctx.userConfig === 'object' ? { ...ctx.userConfig } : {};
  const plannerConfig: Record<string, any> = {
    ...(cascadeConfig.plannerConfig && typeof cascadeConfig.plannerConfig === 'object'
      ? cascadeConfig.plannerConfig
      : {}),
  };
  if (!plannerConfig.planModel) {
    const model = ctx.lastModel ?? (await defaultPlanModel(hub, deps));
    if (!model) throw new AntigravityRpcError('Antigravity 会话没有可用的模型配置', 'failed_precondition');
    plannerConfig.planModel = model;
  }
  cascadeConfig = { ...cascadeConfig, plannerConfig };
  const body: Record<string, unknown> = {
    cascadeId,
    items: [{ text: prompt }],
    cascadeConfig,
    clientMessageId: `feishu-bridge-${Date.now()}-${crypto.randomUUID()}`,
  };
  if (ctx.userAgentSpec && Object.keys(ctx.userAgentSpec).length) {
    body.customAgentSpec = ctx.userAgentSpec;
  }
  return body;
}

/**
 * Send a quoted Feishu message into an existing VS Code Antigravity conversation
 * through the live hub so it appears and runs in the VS Code Antigravity panel.
 */
export async function deliverAntigravityMessage(
  workspace: string,
  cascadeId: string,
  prompt: string,
  deps: AntigravityDeliveryDeps = {},
): Promise<AntigravityDeliveryResult> {
  const text = String(prompt ?? '').trim();
  if (!text) return { ok: false, error: '消息为空' };
  if (!String(cascadeId ?? '').trim()) return { ok: false, error: '缺少 Antigravity 会话 ID' };
  const hubs = findAntigravityHubsForWorkspace(workspace, deps);
  if (!hubs.length) {
    return {
      ok: false,
      error: `找不到打开工作区 ${path.basename(path.resolve(workspace))} 的 Antigravity 服务（请确认该 VS Code 窗口的 Antigravity 面板已打开）`,
    };
  }
  let lastError = '';
  for (const hub of hubs) {
    try {
      const body = await buildAntigravitySendBody(hub, cascadeId, text, deps);
      await callAntigravityHubRpc(hub, 'SendUserCascadeMessage', body, deps);
      return { ok: true };
    } catch (error) {
      lastError = errorText(error);
      if (isNotFound(error)) continue;
      if (error instanceof AntigravityRpcError && error.code) {
        return { ok: false, error: lastError };
      }
      // Connection errors: try the next matching hub.
      continue;
    }
  }
  return { ok: false, error: lastError || '没有可用的 Antigravity 服务' };
}
