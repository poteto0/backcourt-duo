import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveAccountDisplay, resolveBackend, resolveEffort, resolveModel, resolveReviewMode, saveUserConfig } from './config.js';
import { displayAccount, resolveAgentAuth } from './auth/agent.js';

const EMAIL = 'alice@example.com';

test('displayAccount: hide drops the email, mask keeps only the first letter and domain, show keeps it', () => {
  assert.equal(displayAccount(EMAIL, 'hide'), undefined);
  assert.equal(displayAccount(EMAIL, 'mask'), 'a***@example.com');
  assert.equal(displayAccount(EMAIL, 'show'), EMAIL);
  assert.equal(displayAccount('not-an-email', 'mask'), '***');
});

test('resolveAccountDisplay: env > config > hide', () => {
  const mask = { value: { privacy: { account: 'mask' as const } }, warnings: [] };
  assert.deepEqual(resolveAccountDisplay({}, { value: {}, warnings: [] }), { value: 'hide', warnings: [] });
  assert.equal(resolveAccountDisplay({}, mask).value, 'mask');
  assert.equal(resolveAccountDisplay({ BACKCOURT_DUO_ACCOUNT: 'show' }, mask).value, 'show');
  const bogus = resolveAccountDisplay({ BACKCOURT_DUO_ACCOUNT: 'bogus' }, mask);
  assert.equal(bogus.value, 'mask');
  assert.match(bogus.warnings[0] ?? '', /BACKCOURT_DUO_ACCOUNT/);
});

test('resolveBackend: --agent > env > config agent.backend > claude; a bad env value warns', () => {
  const cfg = { value: { agent: { backend: 'opencode' as const } }, warnings: [] };
  assert.deepEqual(resolveBackend(undefined, {}, { value: {}, warnings: [] }), { value: 'claude', warnings: [] });
  assert.equal(resolveBackend(undefined, {}, cfg).value, 'opencode');
  assert.equal(resolveBackend(undefined, { BACKCOURT_DUO_AGENT: 'claude' }, cfg).value, 'claude');
  assert.equal(resolveBackend('opencode', { BACKCOURT_DUO_AGENT: 'claude' }, { value: {}, warnings: [] }).value, 'opencode');
  const bogus = resolveBackend(undefined, { BACKCOURT_DUO_AGENT: 'gpt' }, cfg);
  assert.equal(bogus.value, 'opencode');
  assert.match(bogus.warnings[0] ?? '', /BACKCOURT_DUO_AGENT/);
  assert.equal(resolveBackend(undefined, { BACKCOURT_DUO_AGENT: 'pi' }, cfg).value, 'pi');
  assert.equal(resolveBackend(undefined, {}, { value: { agent: { backend: 'pi' as const } }, warnings: [] }).value, 'pi');
  const broken = resolveBackend(undefined, {}, { value: {}, warnings: ['ignoring config.json: bad json'] });
  assert.deepEqual(broken.warnings, ['ignoring config.json: bad json']);
});

test('resolveModel: --model > env > config agent.models.<backend> > undefined', () => {
  const cfg = { value: { agent: { models: { claude: 'haiku', opencode: 'opencode/free' } } }, warnings: [] };
  assert.equal(resolveModel('claude', undefined, {}, { value: {}, warnings: [] }), undefined);
  assert.equal(resolveModel('claude', undefined, {}, cfg), 'haiku');
  assert.equal(resolveModel('opencode', undefined, {}, cfg), 'opencode/free');
  assert.equal(resolveModel('claude', undefined, { BACKCOURT_DUO_MODEL: 'sonnet' }, cfg), 'sonnet');
  assert.equal(resolveModel('claude', 'opus', { BACKCOURT_DUO_MODEL: 'sonnet' }, cfg), 'opus');
  const claudeOnly = { value: { agent: { models: { claude: 'haiku' } } }, warnings: [] };
  assert.equal(resolveModel('opencode', undefined, {}, claudeOnly), undefined);
  assert.equal(resolveModel('pi', undefined, {}, claudeOnly), undefined);
  assert.equal(resolveModel('pi', undefined, {}, { value: { agent: { models: { pi: 'anthropic/claude-haiku-5-5' } } }, warnings: [] }), 'anthropic/claude-haiku-5-5');
});

test('resolveModel: a legacy shared agent.model only applies to the backend it fits', () => {
  const alias = { value: { agent: { model: 'sonnet' } }, warnings: [] };
  assert.equal(resolveModel('claude', undefined, {}, alias), 'sonnet');
  assert.equal(resolveModel('opencode', undefined, {}, alias), undefined);
  const slash = { value: { agent: { model: 'anthropic/claude-sonnet-4' } }, warnings: [] };
  assert.equal(resolveModel('claude', undefined, {}, slash), undefined);
  assert.equal(resolveModel('opencode', undefined, {}, slash), 'anthropic/claude-sonnet-4');
  assert.equal(resolveModel('pi', undefined, {}, slash), undefined);
  const both = { value: { agent: { model: 'sonnet', models: { claude: 'opus' } } }, warnings: [] };
  assert.equal(resolveModel('claude', undefined, {}, both), 'opus');
});

test('resolveEffort: --effort > env > config agent.effort > undefined; a bad env value warns', () => {
  const cfg = { value: { agent: { effort: 'low' as const } }, warnings: [] };
  assert.deepEqual(resolveEffort(undefined, {}, { value: {}, warnings: [] }), { value: undefined, warnings: [] });
  assert.equal(resolveEffort(undefined, {}, cfg).value, 'low');
  assert.equal(resolveEffort(undefined, { BACKCOURT_DUO_EFFORT: 'xhigh' }, cfg).value, 'xhigh');
  assert.equal(resolveEffort('max', { BACKCOURT_DUO_EFFORT: 'xhigh' }, cfg).value, 'max');
  const bogus = resolveEffort(undefined, { BACKCOURT_DUO_EFFORT: 'turbo' }, cfg);
  assert.equal(bogus.value, 'low');
  assert.match(bogus.warnings[0] ?? '', /BACKCOURT_DUO_EFFORT/);
});

test('loadConfig: missing → empty, broken or invalid → ignored, unknown keys kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcd-config-'));
  assert.deepEqual(loadConfig(join(dir, 'nope.json')), { value: {}, warnings: [] });
  const p = join(dir, 'config.json');
  await writeFile(p, '{ not json');
  assert.deepEqual(loadConfig(p).value, {});
  assert.equal(loadConfig(p).warnings.length, 1);
  await writeFile(p, JSON.stringify({ privacy: { account: 'everyone' } }));
  assert.deepEqual(loadConfig(p).value, {});
  assert.equal(loadConfig(p).warnings.length, 1);
  await writeFile(p, JSON.stringify({ privacy: { account: 'mask' }, language: 'ja' }));
  assert.deepEqual(loadConfig(p), { value: { privacy: { account: 'mask' }, language: { conversation: 'ja', review: 'ja' } }, warnings: [] });
});

test('resolveAgentAuth (claude-code) never puts the raw email in the summary unless show', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcd-claude-'));
  const bin = join(dir, 'claude');
  const status = { loggedIn: true, authMethod: 'claude.ai', email: EMAIL, subscriptionType: 'pro' };
  await writeFile(bin, `#!/bin/sh\necho '${JSON.stringify(status)}'\n`);
  await chmod(bin, 0o755);
  const prev = process.env['BACKCOURT_DUO_CLAUDE_PATH'];
  process.env['BACKCOURT_DUO_CLAUDE_PATH'] = bin;
  try {
    const hidden = (await resolveAgentAuth('claude-code', 'hide')).summary;
    assert.equal(hidden.ready, true);
    assert.equal(hidden.subscription, 'pro');
    assert.ok(!JSON.stringify(hidden).includes(EMAIL));
    assert.equal(hidden.account, undefined);
    assert.equal((await resolveAgentAuth('claude-code', 'mask')).summary.account, 'a***@example.com');
    assert.equal((await resolveAgentAuth('claude-code', 'show')).summary.account, EMAIL);
  } finally {
    if (prev === undefined) delete process.env['BACKCOURT_DUO_CLAUDE_PATH'];
    else process.env['BACKCOURT_DUO_CLAUDE_PATH'] = prev;
  }
});

test('saveUserConfig: creates the file, merges into existing keys, null removes, a string language is split', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bcd-config-'));
  const path = join(dir, 'nested', 'config.json');
  await saveUserConfig({ agent: { models: { claude: 'opus' }, effort: 'high' } }, path);
  assert.deepEqual(loadConfig(path).value, { agent: { models: { claude: 'opus' }, effort: 'high' } });
  await saveUserConfig({ agent: { models: { opencode: 'opencode/free' } } }, path);
  assert.deepEqual(loadConfig(path).value, { agent: { models: { claude: 'opus', opencode: 'opencode/free' }, effort: 'high' } });

  await writeFile(path, JSON.stringify({ privacy: { account: 'mask' }, agent: { models: { claude: 'opus' }, effort: 'high', extra: 1 }, language: 'ja', other: true }));
  await Promise.all([saveUserConfig({ agent: { effort: null } }, path), saveUserConfig({ language: { review: 'en' } }, path)]);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    privacy: { account: 'mask' },
    agent: { models: { claude: 'opus' }, extra: 1 },
    language: { conversation: 'ja', review: 'en' },
    other: true,
  });
});

test('saveUserConfig: saving a model moves a legacy agent.model under the backend it fits', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'bcd-config-')), 'config.json');
  await writeFile(path, JSON.stringify({ agent: { model: 'sonnet', effort: 'high' } }));
  await saveUserConfig({ agent: { effort: 'low' } }, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent: { model: 'sonnet', effort: 'low' } });
  await saveUserConfig({ agent: { models: { opencode: 'opencode/free' } } }, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent: { effort: 'low', models: { claude: 'sonnet', opencode: 'opencode/free' } } });

  // The explicit value wins over the legacy one for the same backend.
  await writeFile(path, JSON.stringify({ agent: { model: 'anthropic/x' } }));
  await saveUserConfig({ agent: { models: { opencode: 'opencode/free' } } }, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { agent: { models: { opencode: 'opencode/free' } } });
});

test('saveUserConfig: leaves a broken file alone', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'bcd-config-')), 'config.json');
  await writeFile(path, '{ nope');
  await assert.rejects(saveUserConfig({ agent: { models: { claude: 'opus' } } }, path), /not saving/);
  assert.equal(await readFile(path, 'utf8'), '{ nope');
});

test('resolveReviewMode: BACKCOURT_DUO_REVIEW_MODE > config reviewMode > copilot; a bad env value warns', () => {
  assert.equal(resolveReviewMode({}, { value: {}, warnings: [] }).value, 'copilot');
  assert.equal(resolveReviewMode({}, { value: { reviewMode: 'teacher' }, warnings: [] }).value, 'teacher');
  assert.equal(resolveReviewMode({ BACKCOURT_DUO_REVIEW_MODE: 'copilot' }, { value: { reviewMode: 'teacher' }, warnings: [] }).value, 'copilot');
  const bad = resolveReviewMode({ BACKCOURT_DUO_REVIEW_MODE: 'tutor' }, { value: { reviewMode: 'teacher' }, warnings: [] });
  assert.equal(bad.value, 'teacher');
  assert.match(bad.warnings[0] ?? '', /BACKCOURT_DUO_REVIEW_MODE/);
});

test('saveUserConfig: persists reviewMode', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'bcd-config-')), 'config.json');
  await saveUserConfig({ reviewMode: 'teacher' }, path);
  assert.equal(loadConfig(path).value.reviewMode, 'teacher');
  await saveUserConfig({ reviewMode: 'copilot' }, path);
  assert.equal(loadConfig(path).value.reviewMode, 'copilot');
});
