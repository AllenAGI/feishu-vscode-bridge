// A tiny stand-in for Claude Code / Codex CLI used by the tests.
// Prompt keywords select a behavior: OK (default), FAIL, ERROR, LONG, HANG.
// Supports Claude's `--resume <id>` and Codex's `exec resume ... <id> <prompt>`.
const argv = process.argv.slice(2);
const prompt = argv.length ? argv[argv.length - 1] : '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sideQuestion = prompt.includes('【Side question');

let resumedId;
const resumeFlag = argv.indexOf('--resume');
if (resumeFlag >= 0) resumedId = argv[resumeFlag + 1];
if (argv[0] === 'exec' && argv[1] === 'resume') resumedId = argv[argv.length - 2];
const sessionId = resumedId || `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (!sideQuestion && prompt.includes('FAIL')) {
  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: sessionId });
  await sleep(50);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: '尝试执行…' }] } });
  await sleep(50);
  emit({ type: 'result', result: '权限不足，无法执行', is_error: true, session_id: sessionId });
  process.exit(0);
}

if (!sideQuestion && prompt.includes('ERROR')) {
  process.stdout.write('about to fail\n');
  process.stderr.write('boom: something went wrong\n');
  process.exit(3);
}

if (!sideQuestion && prompt.includes('LONG')) {
  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: sessionId });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: '长时间任务开始' }] } });
  const timer = setInterval(() => {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: '还在处理中…' }] } });
  }, 100);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.exit(0);
  });
  await sleep(60000);
  process.exit(0);
}

if (!sideQuestion && prompt.includes('HANG')) {
  emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: sessionId });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: '卡住了' }] } });
  await sleep(60000);
  process.exit(0);
}

emit({ type: 'system', subtype: 'init', model: 'fake-model', session_id: sessionId });
await sleep(80);
emit({ type: 'assistant', message: { content: [{ type: 'text', text: '正在处理任务' }] } });
await sleep(80);
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/demo.txt' } }] } });
await sleep(80);
console.log(`非 JSON 输出行：${prompt}`);
const result = `结果：${prompt} 完成${resumedId ? `（续接 ${resumedId}）` : ''}`;
emit({ type: 'result', result, is_error: false, duration_ms: 240, session_id: sessionId });
process.exit(0);
