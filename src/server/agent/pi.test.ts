import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSplitter, parsePiModelList, piArgs, piEffortLevels, piExtensionSource, PiSession, splitPiModel, toPiModelOption } from './pi.js';
import { ReviewStore } from '../store.js';
import { parseUnifiedDiff } from '../diff.js';
import { describeTool } from './toolSummary.js';

test('piArgs: RPC mode, read-only tools + duo MCP tools, untrusted project config off, separate session store', () => {
  const args = piArgs({ promptFile: '/t/p.md', extensionFile: '/t/duo.mjs', sessionDir: '/s', model: 'anthropic/claude-sonnet-5-5', thinking: 'high', resume: 'abc' });
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual(args.slice(0, 2), ['--mode', 'rpc']);
  for (const flag of ['--no-approve', '--no-context-files', '--no-skills', '--no-prompt-templates']) assert.ok(args.includes(flag), flag);
  assert.equal(value('--tools'), 'read,grep,find,ls,mcp__duo__*');
  for (const denied of ['bash', 'edit', 'write', 'codemode']) assert.ok(value('--exclude-tools')?.split(',').includes(denied), denied);
  assert.equal(value('--append-system-prompt'), '/t/p.md');
  assert.equal(value('--extension'), '/t/duo.mjs');
  assert.equal(value('--session-dir'), '/s');
  assert.equal(value('--model'), 'anthropic/claude-sonnet-5-5');
  assert.equal(value('--thinking'), 'high');
  assert.equal(value('--session'), 'abc');

  const bare = piArgs({ promptFile: 'p', extensionFile: 'e', sessionDir: 's' });
  for (const flag of ['--model', '--thinking', '--session']) assert.ok(!bare.includes(flag), flag);
});

test('piExtensionSource registers the duo server with direct exposure and the bearer token', () => {
  const src = piExtensionSource({ mcpUrl: 'http://127.0.0.1:1200/mcp', token: 'tok"en' });
  const calls: Array<[string, Record<string, any>]> = [];
  // Evaluate the generated module body against a fake ExtensionAPI.
  const body = src.replace('export default function', 'return function');
  new Function(body)()({ registerMcpServer: (name: string, config: Record<string, any>) => calls.push([name, config]) });
  assert.equal(calls.length, 1);
  const [name, config] = calls[0]!;
  assert.equal(name, 'duo');
  assert.equal(config['url'], 'http://127.0.0.1:1200/mcp');
  assert.equal(config['exposure'], 'direct');
  assert.equal(config['headers']['Authorization'], 'Bearer tok"en');
});

test('piEffortLevels follows pi thinkingLevelMap (null hides; xhigh / max only when mapped)', () => {
  assert.deepEqual(piEffortLevels({ id: 'a', provider: 'p', reasoning: false }), []);
  assert.deepEqual(piEffortLevels({ id: 'a', provider: 'p', reasoning: true }), ['low', 'medium', 'high']);
  assert.deepEqual(piEffortLevels({ id: 'a', provider: 'p', reasoning: true, thinkingLevelMap: { low: null, xhigh: 'xhigh', max: null } }), ['medium', 'high', 'xhigh']);
  const option = toPiModelOption({ id: 'claude-x', name: 'Claude X', provider: 'anthropic', reasoning: true, contextWindow: 200_000 });
  assert.equal(option.value, 'anthropic/claude-x');
  assert.equal(option.displayName, 'Claude X');
  assert.match(option.description, /anthropic/);
  assert.equal(toPiModelOption({ id: 'm', provider: 'p' }).supportedEffortLevels, undefined);
});

test('parsePiModelList reads the --list-models table; no table = no models', () => {
  const table = 'provider   model             context  max-out  thinking  images\nanthropic  claude-haiku-4-5  200K     64K      yes       yes\nopenai     gpt-6             1M       128K     yes       no\nopenai     gpt-6             1M       128K     yes       no\n';
  assert.deepEqual(
    parsePiModelList(table).map((m) => m.value),
    ['anthropic/claude-haiku-4-5', 'openai/gpt-6'],
  );
  assert.deepEqual(parsePiModelList('No models available. Use /login to log into a provider\n'), []);
});

test('splitPiModel splits at the first slash only', () => {
  assert.deepEqual(splitPiModel('openrouter/meta/llama'), { provider: 'openrouter', modelId: 'meta/llama' });
  assert.equal(splitPiModel('sonnet'), null);
  assert.equal(splitPiModel('/x'), null);
});

test('JsonlSplitter splits on LF only, across chunks, keeping U+2028 inside records', () => {
  const s = new JsonlSplitter();
  assert.deepEqual(s.push('{"a":"x\u2028y"}\r\n{"b"'), ['{"a":"x\u2028y"}']);
  assert.deepEqual(s.push(Buffer.from(':1}\n\n')), ['{"b":1}']);
  // A multi-byte character split between chunks.
  const bytes = Buffer.from('{"c":"é"}\n');
  assert.deepEqual(s.push(bytes.subarray(0, 7)), []);
  assert.deepEqual(s.push(bytes.subarray(7)), ['{"c":"é"}']);
});

test('describeTool summarises pi built-ins', () => {
  assert.equal(describeTool('read', { path: 'src/a.ts' }, '/r').summary, '📖 Read src/a.ts');
  assert.equal(describeTool('find', { pattern: '*.ts', path: 'src' }, '/r').summary, '🔎 Find *.ts in src');
  assert.equal(describeTool('ls', {}, '/r').summary, '📂 ls .');
  assert.equal(describeTool('ls', { path: 'src' }, '/r').ref, undefined);
  assert.equal(describeTool('mcp__duo__focus', { path: 'a.ts', startLine: 2 }, '/r').summary, '📍 focus @a.ts#L2');
});

// ------------------------------------------------------------------ PiSession against a fake `pi --mode rpc`

const FAKE_PI = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(args) + '\\n');
const i = args.indexOf('--session');
if (i !== -1 && args[i + 1] === 'gone') {
  process.stderr.write("No session found matching 'gone'\\n");
  process.exit(1);
}
const out = (r) => process.stdout.write(JSON.stringify(r) + '\\n');
const model = { id: 'm1', name: 'Model One', provider: 'prov', reasoning: true, contextWindow: 100000 };
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const c = JSON.parse(line);
    fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(c) + '\\n');
    const ok = (data) => out({ id: c.id, type: 'response', command: c.type, success: true, ...(data ? { data } : {}) });
    switch (c.type) {
      case 'get_state': ok({ model, thinkingLevel: 'medium', sessionId: 'sess-1', isStreaming: false }); break;
      case 'get_available_models': ok({ models: [model] }); break;
      case 'get_session_stats': ok({ sessionId: 'sess-1', cost: 0.25, contextUsage: { tokens: 1234, contextWindow: 100000, percent: 1 } }); break;
      case 'prompt':
        ok({ disposition: 'started' });
        out({ type: 'agent_start' });
        out({ type: 'message_start', message: { role: 'assistant', content: [] } });
        out({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
        out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello ' } });
        out({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Hello from pi \\u2028 @a.ts#L1' } });
        out({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'toolUse', usage: { input: 900, cacheRead: 100, cacheWrite: 0, output: 5 } } });
        out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'mcp__duo__focus', args: { path: 'a.ts', startLine: 1 } });
        out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'mcp__duo__focus', result: {}, isError: true });
        out({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'ok?' });
        out({ type: 'agent_settled', aborted: false });
        break;
      default: ok();
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const DIFF = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-one
+ONE
`;

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(cond(), `timed out waiting for ${what}`);
}

async function withFakePi(fn: (ctx: { dir: string; log: () => Promise<any[]>; store: ReviewStore; session: PiSession }) => Promise<void>, prepare?: (store: ReviewStore) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'bd-pi-test-'));
  const bin = join(dir, 'pi');
  await writeFile(bin, FAKE_PI);
  await chmod(bin, 0o755);
  const logFile = join(dir, 'log.jsonl');
  const env = { BACKCOURT_DUO_PI_PATH: process.env['BACKCOURT_DUO_PI_PATH'], FAKE_PI_LOG: process.env['FAKE_PI_LOG'] };
  process.env['BACKCOURT_DUO_PI_PATH'] = bin;
  process.env['FAKE_PI_LOG'] = logFile;
  const target = { base: 'main', baseSha: 'b', head: 'HEAD', headSha: 'h', mergeBaseSha: 'm', uncommitted: false, branch: 'feat', repoRoot: dir, repoName: 'r' };
  const store = new ReviewStore(target, parseUnifiedDiff(DIFF), null);
  prepare?.(store);
  const session = new PiSession(store, { mcpUrl: 'http://127.0.0.1:1200/mcp', token: 'secret-token', sessionDir: join(dir, 'sessions'), effort: 'high' });
  const log = async () => (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  try {
    await fn({ dir, log, store, session });
  } finally {
    await session.stop();
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test('PiSession: kickoff streams text and tool rows, then saves the session id and usage', async () => {
  await withFakePi(async ({ log, store, session }) => {
    await session.start();
    await until(() => store.agentSessionId === 'sess-1' && store.agent.status === 'waiting', 'the kickoff turn');
    assert.equal(store.agent.backend, 'pi');
    assert.equal(store.agent.auth?.ready, true);
    assert.equal(store.agent.model, 'prov/m1');
    assert.deepEqual(store.agent.models?.map((m) => m.value), ['prov/m1']);
    assert.equal(store.agent.effort, 'high');
    assert.deepEqual(store.agent.usage.context, { used: 1234, max: 100000 });
    assert.equal(store.agent.usage.costUSD, 0.25);
    assert.equal(store.resumeIdFor('pi'), 'sess-1');

    const rows = store.chat.filter((m) => m.role === 'agent');
    assert.equal(rows.at(-1)?.text, 'Hello from pi \u2028 @a.ts#L1');
    assert.equal(rows.at(-1)?.streaming, false);
    const tool = store.chat.find((m) => m.role === 'tool');
    assert.equal(tool?.tool?.summary, '📍 focus @a.ts#L1');
    assert.equal(tool?.tool?.isError, true);

    const records = await log();
    const args = records[0] as string[];
    assert.equal(args[args.indexOf('--thinking') + 1], 'high');
    assert.ok(!args.includes('--session'));
    // The token goes into the 0600 extension file, never onto the command line.
    assert.ok(!args.join(' ').includes('secret-token'));
    const prompt = records.find((r) => r.type === 'prompt');
    assert.match(prompt.message, /review/i);
    // Extension dialogs are answered (cancelled) so pi never blocks on them.
    assert.ok(records.some((r) => r.type === 'extension_ui_response' && r.id === 'ui-1' && r.cancelled === true));

    // Human message and model / effort switches go over RPC.
    session.sendHuman('why?');
    await until(() => store.agent.status === 'waiting' && store.chat.filter((m) => m.role === 'agent').length >= 2, 'the human turn');
    await session.setModel('prov/m1');
    await session.setEffort(null);
    const after = await log();
    assert.ok(after.some((r) => r.type === 'prompt' && /why\?/.test(r.message)));
    assert.ok(after.some((r) => r.type === 'set_model' && r.provider === 'prov' && r.modelId === 'm1'));
    assert.ok(after.some((r) => r.type === 'set_thinking_level' && r.level === 'medium'));
    assert.equal(store.agent.effort, undefined);
  });
});

test('PiSession: resumes a saved conversation without a kickoff, and starts fresh when it is gone', async () => {
  await withFakePi(async ({ log, store, session }) => {
    store.setAgentSessionId('sess-0', 'pi');
    await session.start();
    await until(() => store.agent.status === 'waiting', 'resume');
    let records = await log();
    const args = records[0] as string[];
    assert.equal(args[args.indexOf('--session') + 1], 'sess-0');
    assert.ok(!records.some((r) => r.type === 'prompt'));
    await session.stop();

    store.setAgentSessionId('gone', 'pi');
    await session.start();
    await until(() => store.agentSessionId === 'sess-1' && store.agent.status === 'waiting', 'a fresh conversation');
    records = await log();
    assert.ok(records.some((r) => r.type === 'prompt'));
    assert.ok(store.chat.some((m) => m.role === 'system' && /previous pi conversation is gone/.test(m.text)));
  });
});
