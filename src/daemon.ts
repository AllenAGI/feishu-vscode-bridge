import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BRIDGE_VERSION } from './core/bridge.ts';
import { DaemonHost } from './core/daemonHost.ts';

function argValue(name: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === name) return argv[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

const homeDir = path.resolve(
  argValue('--home') || process.env.FEISHU_BRIDGE_HOME || path.join(os.homedir(), '.feishu-vscode-bridge'),
);
fs.mkdirSync(homeDir, { recursive: true });
const logFile = path.join(homeDir, 'bridge.log');

function log(line: string): void {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 3_000_000) fs.writeFileSync(logFile, '', 'utf8');
    fs.appendFileSync(logFile, text, 'utf8');
  } catch {
    /* ignore file logging failure */
  }
  try {
    process.stdout.write(text);
  } catch {
    /* ignore */
  }
}

const host = new DaemonHost({
  homeDir,
  log,
  orphanExitMs: Number(process.env.FEISHU_BRIDGE_DAEMON_IDLE_MS || 60_000),
  onIdleExit: () => {
    void shutdown(0);
  },
});

let stopping = false;
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await host.dispose();
  } catch {
    /* ignore */
  }
  process.exit(code);
}

process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
process.on('uncaughtException', (error) => {
  log(`执行核心未捕获异常：${error instanceof Error ? error.stack || error.message : String(error)}`);
});
process.on('unhandledRejection', (error) => {
  log(`执行核心未处理 Promise 拒绝：${error instanceof Error ? error.stack || error.message : String(error)}`);
});

host
  .start()
  .then(() => {
    log(`飞书桥执行核心（daemon）v${BRIDGE_VERSION} 已启动 · home=${homeDir} · pid=${process.pid}`);
  })
  .catch((error) => {
    log(`执行核心启动失败：${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exit(1);
  });
