import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, type AppDeps } from './http.js';
import type { SettingsPatch } from './config.js';
import { LocalSession } from './auth/local.js';
import type { AgentRuntime } from './agent/backend.js';
import { ReviewStore } from './store.js';
import { parseUnifiedDiff } from './diff.js';

const DIFF = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
 one
-two
+TWO
`;

function setup(saveSettings?: AppDeps['saveSettings'], extra: Partial<AppDeps> = {}) {
  const target = { base: 'origin/main', baseSha: 'b', head: 'HEAD', headSha: 'h', mergeBaseSha: 'm', uncommitted: false, branch: 'feat', repoRoot: '/r', repoName: 'r' };
  const store = new ReviewStore(target, parseUnifiedDiff(DIFF), null);
  const session = new LocalSession(1200);
  const app = createApp({ store, session, agent: null, github: null, authMode: 'claude-code', webRoot: '/nonexistent', ...(saveSettings ? { saveSettings } : {}), ...extra });
  return { app, store, session };
}

const host = { Host: 'localhost:1200' };

test('rejects foreign Host headers (DNS rebinding)', async () => {
  const { app } = setup();
  const res = await app.request('/api/state', { headers: { Host: 'evil.example:1200' } });
  assert.equal(res.status, 421);
});

test('requires the session token for the API', async () => {
  const { app, session } = setup();
  assert.equal((await app.request('/api/state', { headers: host })).status, 401);
  const ok = await app.request('/api/state', { headers: { ...host, Authorization: `Bearer ${session.token}` } });
  assert.equal(ok.status, 200);
});

test('exchanges ?token= for an HttpOnly cookie', async () => {
  const { app, session } = setup();
  const res = await app.request(`/?token=${session.token}`, { headers: host });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('set-cookie') ?? '', /bd_session=.*HttpOnly.*SameSite=Strict/i);
  assert.equal((await app.request('/?token=wrong', { headers: host })).status, 401);
});

test('mutations need a same-origin Origin and JSON', async () => {
  const { app, session, store } = setup();
  const auth = { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' };
  const body = JSON.stringify({ path: 'a.ts', line: 2, body: 'hi' });
  assert.equal((await app.request('/api/pending', { method: 'POST', headers: auth, body })).status, 403);
  assert.equal((await app.request('/api/pending', { method: 'POST', headers: { ...auth, Origin: 'http://evil.example' }, body })).status, 403);
  const ok = await app.request('/api/pending', { method: 'POST', headers: { ...auth, Origin: 'http://localhost:1200' }, body });
  assert.equal(ok.status, 200);
  assert.equal(store.pending.length, 1);
  const bad = await app.request('/api/pending', { method: 'POST', headers: { ...auth, Origin: 'http://localhost:1200' }, body: JSON.stringify({ path: 'a.ts', line: 50, body: 'x' }) });
  assert.equal(bad.status, 400);
});

/** An authenticated same-origin JSON request. */
function send({ app, session }: ReturnType<typeof setup>, method: string, path: string, body: unknown) {
  return app.request(path, {
    method,
    headers: { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', Origin: 'http://localhost:1200' },
    body: JSON.stringify(body),
  });
}

test('submit without a PR is refused', async () => {
  const res = await send(setup(), 'POST', '/api/submit', { event: 'COMMENT', body: 'x' });
  assert.equal(res.status, 409);
});

test('switching the model validates the body and needs a running agent', async () => {
  const put = (body: unknown) => send(setup(), 'PUT', '/api/agent/model', body);
  assert.equal((await put({ model: '' })).status, 400);
  assert.equal((await put({ model: 'sonnet' })).status, 409);
});

test('a switched model is saved for the running backend only', async () => {
  const switched: string[] = [];
  const agent = { running: true, setModel: async (m: string) => void switched.push(m) } as unknown as AgentRuntime;
  for (const [agentBackend, model, patch] of [
    [undefined, 'sonnet', { agent: { models: { claude: 'sonnet' } } }],
    ['claude', 'opus', { agent: { models: { claude: 'opus' } } }],
    ['opencode', 'opencode/free', { agent: { models: { opencode: 'opencode/free' } } }],
    ['pi', 'anthropic/claude-sonnet-5-5', { agent: { models: { pi: 'anthropic/claude-sonnet-5-5' } } }],
  ] as const) {
    const saved: SettingsPatch[] = [];
    const ctx = setup(async (p) => void saved.push(p), { agent, ...(agentBackend ? { agentBackend } : {}) });
    assert.equal((await send(ctx, 'PUT', '/api/agent/model', { model })).status, 200);
    assert.deepEqual(saved, [patch]);
  }
  assert.deepEqual(switched, ['sonnet', 'opus', 'opencode/free', 'anthropic/claude-sonnet-5-5']);
});

test('switching the effort validates the level and needs a running agent', async () => {
  const put = (body: unknown) => send(setup(), 'PUT', '/api/agent/effort', body);
  assert.equal((await put({ effort: 'turbo' })).status, 400);
  assert.equal((await put({ effort: 'high' })).status, 409);
  assert.equal((await put({ effort: null })).status, 409);
});

test('switching the language applies it, even without an agent, and saves it', async () => {
  const saved: SettingsPatch[] = [];
  const ctx = setup(async (p) => void saved.push(p));
  const put = (body: unknown) => send(ctx, 'PUT', '/api/language', body);
  assert.equal((await put({ conversation: 'not a tag!', review: null })).status, 400);
  assert.equal((await put({ conversation: 'zh-hans', review: null })).status, 200);
  assert.deepEqual(ctx.store.language.conversation, { tag: 'zh-Hans', name: 'Simplified Chinese', source: 'ui' });
  assert.equal(ctx.store.language.review?.source, 'chat');
  // One side at a time: the other keeps its value; only the sent side is saved.
  assert.equal((await put({ review: 'en' })).status, 200);
  assert.equal((await put({ review: 'ja' })).status, 200);
  assert.equal(ctx.store.language.conversation?.tag, 'zh-Hans');
  assert.equal(ctx.store.language.review?.tag, 'ja');
  assert.deepEqual(saved, [{ language: { conversation: 'zh-Hans', review: null } }, { language: { review: 'en' } }, { language: { review: 'ja' } }]);
  // The agent gets one note with the latest settings, not one per switch.
  const notes = ctx.store.drainActivity().filter((l) => l.startsWith('language settings changed'));
  assert.equal(notes.length, 1);
  assert.match(notes[0] ?? '', /review ja/);
});

test('a failed settings save is reported in the chat, not as an error', async () => {
  const ctx = setup(() => Promise.reject(new Error('disk full')));
  assert.equal((await send(ctx, 'PUT', '/api/language', { conversation: null, review: 'en' })).status, 200);
  assert.equal(ctx.store.language.review?.tag, 'en');
  assert.match(ctx.store.chat.at(-1)?.text ?? '', /disk full/);
});

test('switching the review mode applies it, even without an agent, and saves it', async () => {
  const saved: unknown[] = [];
  const ctx = setup((p) => {
    saved.push(p);
    return Promise.resolve();
  });
  assert.equal((await send(ctx, 'PUT', '/api/review-mode', { mode: 'invalid' })).status, 400);
  assert.equal((await send(ctx, 'PUT', '/api/review-mode', { mode: 'teacher' })).status, 200);
  assert.equal(ctx.store.reviewMode, 'teacher');
  assert.deepEqual(saved, [{ reviewMode: 'teacher' }]);
});

test('submit posts one review to the PR and clears pending', async () => {
  const { createServer } = await import('node:http');
  let received: { url?: string; body?: Record<string, unknown> } = {};
  const gh = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      received = { url: req.url!, body: JSON.parse(data) as Record<string, unknown> };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#pullrequestreview-1' }));
    });
  });
  await new Promise<void>((r) => gh.listen(0, '127.0.0.1', () => r()));
  const port = (gh.address() as { port: number }).port;
  const { store, session } = setup();
  store.pr = { number: 7, url: 'u', title: 't', body: '', baseRef: 'main', headRef: 'feat', headSha: 'h', author: 'x', draft: false };
  store.github = { auth: { ready: true, host: 'github.com' }, owner: 'o', repo: 'r' };
  store.addPending({ path: 'a.ts', line: 2, body: 'agent says', author: 'agent' });
  store.setRecommendation({ event: 'REQUEST_CHANGES', body: 'please fix' });
  const app = createApp({ store, session, agent: null, github: { token: 't0k', apiBase: `http://127.0.0.1:${port}`, summary: { ready: true, host: 'github.com' } }, authMode: 'claude-code', webRoot: '/x' });
  const res = await app.request('/api/submit', {
    method: 'POST',
    headers: { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', Origin: 'http://localhost:1200' },
    body: JSON.stringify({ event: 'REQUEST_CHANGES', body: 'please fix' }),
  });
  gh.close();
  assert.equal(res.status, 200);
  assert.equal(received.url, '/repos/o/r/pulls/7/reviews');
  assert.equal(received.body?.['event'], 'REQUEST_CHANGES');
  assert.equal(received.body?.['commit_id'], 'h');
  assert.equal((received.body?.['comments'] as unknown[]).length, 1);
  assert.equal(store.pending.length, 0);
  assert.equal(store.phase, 'idle');
  assert.equal(store.lastSubmission?.count, 1);
  assert.equal(store.recommendation, null);
});

test('the agent recommendation is part of the snapshot and must have a body', () => {
  const { store } = setup();
  assert.equal(store.snapshot().recommendation, null);
  assert.throws(() => store.setRecommendation({ event: 'APPROVE', body: '  ' }), /empty/);
  store.setRecommendation({ event: 'APPROVE', body: ' LGTM \n' });
  assert.deepEqual(store.snapshot().recommendation, { event: 'APPROVE', body: 'LGTM' });
});

test('change proposals are shown, never applied, and can be staged as a suggestion', async () => {
  const { app, store, session } = setup();
  const headers = { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', Origin: 'http://localhost:1200' };
  assert.throws(() => store.addProposal({ path: 'a.ts', startLine: 5, replacement: 'x', note: '' }), /inside the same diff hunk/);
  const p = store.addProposal({ path: 'a.ts', startLine: 1, endLine: 2, replacement: 'ONE\nTWO', note: 'Uppercase both.' });
  assert.deepEqual(p.original, ['one', 'TWO']);
  assert.deepEqual(store.snapshot().proposals.map((x) => x.id), [p.id]);

  const res = await app.request(`/api/proposals/${p.id}/stage`, { method: 'POST', headers, body: '{}' });
  assert.equal(res.status, 200);
  assert.equal(store.proposals.length, 0);
  assert.equal(store.pending[0]?.startLine, 1);
  assert.equal(store.pending[0]?.line, 2);
  assert.equal(store.pending[0]?.body, 'Uppercase both.\n\n```suggestion\nONE\nTWO\n```');

  const q = store.addProposal({ path: 'a.ts', startLine: 2, replacement: '', note: 'drop it' });
  assert.equal((await app.request(`/api/proposals/${q.id}`, { method: 'DELETE', headers })).status, 200);
  assert.equal(store.proposals.length, 0);
  assert.equal((await app.request(`/api/proposals/${q.id}`, { method: 'DELETE', headers })).status, 400);
});

test('serves the new-side lines of a changed file for expanding context', async () => {
  const target = { base: 'origin/main', baseSha: 'b', head: 'HEAD', headSha: 'h', mergeBaseSha: 'm', uncommitted: false, branch: 'feat', repoRoot: '/r', repoName: 'r' };
  const store = new ReviewStore(target, parseUnifiedDiff(DIFF), null);
  const session = new LocalSession(1200);
  const app = createApp({ store, session, agent: null, github: null, authMode: 'claude-code', webRoot: '/x', readFileLines: async (p) => [`${p}:1`, 'TWO'] });
  const auth = { ...host, Authorization: `Bearer ${session.token}` };
  const ok = await app.request('/api/file?path=a.ts', { headers: auth });
  assert.deepEqual(await ok.json(), { lines: ['a.ts:1', 'TWO'] });
  assert.equal((await app.request('/api/file?path=..%2Fetc%2Fpasswd', { headers: auth })).status, 404);
});

test('the human can add, edit, resolve and delete notes, and the agent hears about it', async () => {
  const { app, session, store } = setup();
  const headers = { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', Origin: 'http://localhost:1200' };
  const created = await app.request('/api/notes', { method: 'POST', headers, body: JSON.stringify({ text: 'X is intentional' }) });
  assert.equal(created.status, 200);
  const { id } = (await created.json()) as { id: string };
  assert.equal(store.notes[0]?.author, 'human');
  assert.equal((await app.request(`/api/notes/${id}`, { method: 'PATCH', headers, body: JSON.stringify({ resolved: true }) })).status, 200);
  assert.equal(store.notes[0]?.resolved, true);
  assert.equal((await app.request(`/api/notes/${id}`, { method: 'PATCH', headers, body: JSON.stringify({ text: '' }) })).status, 400);
  assert.equal((await app.request(`/api/notes/${id}`, { method: 'DELETE', headers })).status, 200);
  assert.equal(store.notes.length, 0);
  assert.deepEqual(store.drainActivity(), [`added note ${id}: "X is intentional"`, `resolved note ${id}`, `deleted note ${id}: "X is intentional"`]);
});

test('the MCP endpoint is only open to OpenCode / pi and requires the session token', async () => {
  const target = { base: 'origin/main', baseSha: 'b', head: 'HEAD', headSha: 'h', mergeBaseSha: 'm', uncommitted: false, branch: 'feat', repoRoot: '/r', repoName: 'r' };
  const store = new ReviewStore(target, parseUnifiedDiff(DIFF), null);
  const session = new LocalSession(1200);
  const claude = createApp({ store, session, agent: null, github: null, authMode: 'claude-code', webRoot: '/x' });
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  };
  const headers = { ...host, Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  assert.equal((await claude.request('/mcp', { method: 'POST', headers, body: JSON.stringify(init) })).status, 404);

  const app = createApp({ store, session, agent: null, github: null, authMode: 'claude-code', agentBackend: 'opencode', webRoot: '/x' });
  assert.equal((await app.request('/mcp', { method: 'POST', headers: { ...host, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(init) })).status, 401);
  const ready = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify(init) });
  assert.equal(ready.status, 200);
  assert.equal(((await ready.json()) as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo?.name, 'duo');

  const list = await app.request('/mcp', { method: 'POST', headers: { ...headers, 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
  assert.equal(list.status, 200);
  const names = (((await list.json()) as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []).map((t) => t.name);
  assert.ok(names.includes('get_review_context'));
  assert.ok(names.includes('add_pending_comment'));

  const pi = createApp({ store, session, agent: null, github: null, authMode: 'claude-code', agentBackend: 'pi', webRoot: '/x' });
  assert.equal((await pi.request('/mcp', { method: 'POST', headers, body: JSON.stringify(init) })).status, 200);
});
