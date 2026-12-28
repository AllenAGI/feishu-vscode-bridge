import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Spoken / casual commands (Feishu voice messages are transcribed first, but
 * typed chat gets the same treatment) are normalized into bridge slash commands
 * so phrases like "切换Agent到Codex", "切到 sample studio 工作区", "Adopt",
 * "接受历史聊天" work naturally. Anything that isn't clearly a short control
 * phrase is passed through unchanged as a task prompt.
 */
export function normalizeVoiceCommand(raw: string): string {
  const original = String(raw ?? '').trim();
  const t = original.replace(/[。.!！?？,，;；]+$/g, '').trim();
  if (!t) return original;
  if (t.startsWith('/')) return t.replace(/\s+/g, ' ');
  const compact = t
    .toLowerCase()
    .replace(/[\s"'“”`]/g, '')
    .replace(/[。.!！?？,，;；：:]/g, '');

  // Bare English / Chinese command words (also work without the leading slash).
  if (
    /^(adopt|接入|接上|接入会话|接入对话|接入历史会话|接入历史聊天|接受历史聊天|继续会话|继续对话|继续之前的对话|恢复会话|历史会话)$/.test(
      compact,
    ) ||
    /^(?:请|帮我)?(?:接入|接上|接受|继续|恢复)(?:一下)?(?:之前|以前|刚才|本地|本机)?的?(?:历史)?(?:会话|对话|聊天|聊天记录)(?:历史)?$/.test(
      compact,
    )
  ) {
    return '/adopt';
  }
  if (/^(panel|menu|面板|快捷面板|切换面板|控制面板|菜单|切换|打开面板)$/.test(compact)) return '/panel';
  if (/^(help|帮助|怎么用|命令|有什么命令)$/.test(compact)) return '/help';
  if (/^(status|状态|现在什么状态|连接状态)$/.test(compact)) return '/status';
  if (
    /^(quota|额度|剩余额度|查额度|查看额度|看看额度|还有多少额度|额度还有多少|额度查询|余量|各agent额度|agent额度|用量|使用量)$/.test(
      compact,
    )
  ) {
    return '/quota';
  }
  if (
    /^(new|newsession|新会话|新对话|开新会话|开启新会话|新建会话|新建对话|重开会话|重置会话|清除会话|清空会话|清除上下文|重置上下文)$/.test(
      compact,
    ) ||
    /^(?:请|帮我)?(?:新开|开启|新建|开|重开|重置|清除|清空)?(?:一个|一下)?(?:新)?(?:的)?(?:会话|对话|上下文)$/.test(t)
  ) {
    return '/new';
  }
  if (/^(session|会话|当前会话|查看会话|显示会话|查看当前会话)$/.test(compact)) return '/session';
  if (/^(list|列表|任务列表|最近任务|看看任务)$/.test(compact)) return '/list';
  if (/^(stop|停止|停下|停|停止任务|停下任务|停一下|停止全部任务)$/.test(compact)) return '/stop';
  if (/^(retry|重试|重新执行|重试任务|再试一次|再来一次)$/.test(compact)) return '/retry';
  if (/^(log|日志|查看日志|任务日志)$/.test(compact)) return '/log';
  if (/^(notify|通知|通知设置|查看通知|通知列表)$/.test(compact)) return '/notify';
  if (/^(关闭|关掉|关)(本群|群)?通知$/.test(compact)) return '/notify off';
  if (/^(开启|打开|开)(本群|群)?通知$/.test(compact)) return '/notify on';

  // Agent switch: "切换Agent到Codex", "把agent切换到 Claude Code", "Agent切了Codex",
  // "切换到 codex", "换成 claude", "用 codex cli", "切换到 antigravity", or a bare agent name.
  const agentMatch = /^(.*?)(claude(?:code|cli)?|codex(?:cli)?|antigravity(?:-cli)?|custom|克劳德|自定义)$/.exec(compact);
  if (agentMatch) {
    const before = agentMatch[1];
    const targetRaw = agentMatch[2];
    const agent =
      targetRaw === 'custom' || targetRaw === '自定义'
        ? 'custom'
        : targetRaw.startsWith('claude') || targetRaw === '克劳德'
          ? 'claude'
          : targetRaw.startsWith('antigravity')
            ? 'antigravity'
            : 'codex';
    if (
      before.length <= 20 &&
      (before === '' || /(切换|切成|切到|切|换成|换到|换|改成|改到|改|用|使用|设置|设为|变成|变|启用|选择|选)/.test(before))
    ) {
      return `/agent ${agent}`;
    }
  }

  // Workspace switch that mentions 工作区/项目/目录/workspace explicitly:
  // "切换到 sample studio 工作区", "切换工作区到 sample studio", "打开 demo 工作区"
  if (/(工作区|项目|目录|文件夹|workspace)/i.test(compact)) {
    if (
      /(切换|切到|切成|切|换到|换成|换|改到|改成|改|选择|选|打开|进入|用|使用|设置|设)/.test(compact) ||
      /^(工作区|项目|目录|文件夹|workspace|有哪些工作区|工作区列表|项目列表)$/.test(compact)
    ) {
      const target = compact
        .replace(/^(?:请|帮我|麻烦|把|将|当前|我的|一下)+/g, '')
        .replace(
          /(?:工作区|项目|目录|文件夹|workspaces?|切换|切到|切成|切|换到|换成|换|改到|改成|改|选择|选到|选|打开|进入|使用|用|设置|设|到|成|为|一下|这个|那个|的)+/g,
          '',
        )
        .trim();
      if (!target || /^(工作区|项目|目录|文件夹|workspace)$/.test(target)) return '/ws';
      if (target.length <= 40) return `/ws ${target}`;
    }
  }

  // Short "切到 demo" / "换到 xxx" without the word 工作区.
  const m = /^(?:请|帮我|麻烦)?\s*(?:把\s*)?(?:切换|切|换|改)\s*(?:到|成|为)?\s*(.+)$/.exec(t);
  if (m) {
    const target = m[1]
      .trim()
      .replace(/\s*(?:工作区|项目|目录|文件夹|workspace)\s*$/i, '')
      .trim();
    if (!target || /^(?:工作区|项目|目录|文件夹|workspace)$/i.test(target)) return '/ws';
    return `/ws ${target.replace(/\s+/g, '')}`;
  }
  if (/^(?:工作区|项目列表|有哪些工作区|查看工作区)$/i.test(t)) return '/ws';

  return original;
}

function existingFile(p: string): string | undefined {
  try {
    return fs.existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

export interface VoiceLocalConfig {
  python?: string;
  model?: string;
  cudnnLibDir?: string;
  language?: string;
}

/** Optional machine-local paths (kept outside the repository): ~/.feishu-vscode-bridge/voice.json */
export function readVoiceConfig(): VoiceLocalConfig {
  try {
    const data = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.feishu-vscode-bridge', 'voice.json'), 'utf8'),
    ) as VoiceLocalConfig;
    if (data && typeof data === 'object') {
      return {
        python: typeof data.python === 'string' && data.python ? data.python : undefined,
        model: typeof data.model === 'string' && data.model ? data.model : undefined,
        cudnnLibDir: typeof data.cudnnLibDir === 'string' && data.cudnnLibDir ? data.cudnnLibDir : undefined,
        language: typeof data.language === 'string' ? data.language : undefined,
      };
    }
  } catch {
    /* no local config */
  }
  return {};
}

/** Locate the local faster-whisper runtime (Python env + cached CTranslate2 model). */
export function resolveVoiceRuntime(): {
  python?: string;
  model?: string;
  ffmpeg?: string;
  cudnnLibDir?: string;
  language?: string;
} {
  const cfg = readVoiceConfig();
  const candidates = [
    process.env.FEISHU_BRIDGE_WHISPER_PYTHON,
    cfg.python,
    path.join(os.homedir(), '.venvs/faster-whisper/bin/python'),
    path.join(os.homedir(), '.venvs/whisper/bin/python'),
  ].filter((x): x is string => typeof x === 'string' && !!x);
  let python: string | undefined;
  for (const cand of candidates) {
    if (existingFile(cand)) {
      python = cand;
      break;
    }
  }
  if (!python) python = 'python3';

  let model: string | undefined = existingFile(process.env.FEISHU_BRIDGE_WHISPER_MODEL ?? '') ?? undefined;
  if (!model && cfg.model) model = existingFile(cfg.model);
  if (!model) {
    const dirs: string[] = [];
    try {
      const hf = path.join(os.homedir(), '.cache/huggingface/hub');
      for (const entry of fs.readdirSync(hf)) {
        if (!/whisper/i.test(entry) || (!entry.includes('faster-whisper') && !/ct2/i.test(entry))) continue;
        const snaps = path.join(hf, entry, 'snapshots');
        try {
          for (const snap of fs.readdirSync(snaps)) {
            const dir = path.join(snaps, snap);
            if (existingFile(path.join(dir, 'model.bin'))) dirs.push(dir);
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    // Prefer the large-v3-turbo model.
    dirs.sort((a, b) => Number(/turbo/i.test(b)) - Number(/turbo/i.test(a)));
    model = dirs[0];
  }
  const ffmpeg =
    existingFile('/usr/bin/ffmpeg') ??
    existingFile('/usr/local/bin/ffmpeg') ??
    existingFile('/opt/homebrew/bin/ffmpeg');
  const cudnnCandidate = process.env.FEISHU_BRIDGE_CUDNN_LIB || cfg.cudnnLibDir;
  const cudnnLibDir = cudnnCandidate && existingFile(cudnnCandidate) ? cudnnCandidate : undefined;
  const language = process.env.FEISHU_BRIDGE_VOICE_LANG ?? cfg.language ?? '';
  return { python, model, ffmpeg, cudnnLibDir, language };
}

const TRANSCRIBE_SCRIPT = `
import sys
from faster_whisper import WhisperModel

model_dir, audio_path = sys.argv[1], sys.argv[2]
language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None

def run(device, compute_type):
    model = WhisperModel(model_dir, device=device, compute_type=compute_type, cpu_threads=4)
    segments, info = model.transcribe(audio_path, language=language, beam_size=5, vad_filter=True)
    return "".join(seg.text for seg in segments).strip()

try:
    text = run("cuda", "float16")
except Exception:
    text = run("cpu", "int8")
print(text, flush=True)
`;

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(extraEnv ?? {}) },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (d) => out.push(Buffer.from(d)));
    child.stderr?.on('data', (d) => err.push(Buffer.from(d)));
    child.on('error', (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: null, stdout: '', stderr: error.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

/** Transcribe a Feishu voice message (audio buffer, usually opus/ogg) into text. */
export async function transcribeAudioBuffer(buffer: Buffer): Promise<string> {
  if (!buffer || !buffer.length) return '';
  const runtime = resolveVoiceRuntime();
  const tmpDir = os.tmpdir();
  const id = crypto.randomBytes(6).toString('hex');
  const rawFile = path.join(tmpDir, `feishu-voice-${id}.audio`);
  const wavFile = path.join(tmpDir, `feishu-voice-${id}.wav`);
  let inputPath = rawFile;
  try {
    fs.writeFileSync(rawFile, buffer);
    if (runtime.ffmpeg) {
      const conv = await runProcess(
        runtime.ffmpeg,
        ['-y', '-loglevel', 'error', '-i', rawFile, '-ar', '16000', '-ac', '1', wavFile],
        30_000,
      );
      if (conv.code === 0 && fs.existsSync(wavFile) && fs.statSync(wavFile).size > 44) {
        inputPath = wavFile;
      }
    }
    if (!runtime.model) throw new Error('没有找到本地 Whisper 模型（可设置 FEISHU_BRIDGE_WHISPER_MODEL）');
    const language = runtime.language ?? '';
    const cudnnDir = runtime.cudnnLibDir;
    const extraEnv = cudnnDir
      ? {
          LD_LIBRARY_PATH: `${cudnnDir}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`,
        }
      : undefined;
    const result = await runProcess(
      runtime.python ?? 'python3',
      ['-c', TRANSCRIBE_SCRIPT, runtime.model, inputPath, language],
      120_000,
      extraEnv,
    );
    if (result.code !== 0) {
      const reason = (result.stderr || result.stdout || `退出码 ${result.code}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400);
      throw new Error(`语音转写失败：${reason}`);
    }
    return result.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ')
      .trim();
  } finally {
    for (const file of [rawFile, wavFile]) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
  }
}
