import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, DEFAULT_METHODS, loadConfig, parseConfig } from '../src/config.ts';
import { ENV, makeConfig, rawConfig } from './helpers.ts';

const parse = (overrides: Record<string, unknown>, env: NodeJS.ProcessEnv = ENV) => parseConfig(rawConfig('http://api.test', overrides), env, '/cfg');

test('parses a valid config', () => {
  const c = makeConfig('http://api.test/v1/');
  assert.equal(c.upstream.baseUrl, 'http://api.test/v1');
  assert.equal(c.spec, '/tmp/spec.json');
  assert.equal(c.keys.length, 3);
  assert.deepEqual(c.keys[0].allow, { branchId: ['3', '7'] });
});

test('DELETE is off by default', () => {
  assert.ok(!makeConfig().methods.includes('DELETE'));
  assert.deepEqual(makeConfig().methods, DEFAULT_METHODS);
});

test('methods.allow can turn DELETE on', () => {
  assert.ok(parse({ methods: { allow: ['get', 'delete'] } }).methods.includes('DELETE'));
});

test('expands ${ENV} in upstream headers and fails if unset', () => {
  assert.equal(makeConfig().upstream.headers['X-Upstream-Auth'], 'upstream-token-xyz');
  const { UPSTREAM_TOKEN, ...noToken } = ENV;
  assert.throws(() => parse({}, noToken), /UPSTREAM_TOKEN is not set/);
});

test('keeps URL specs as URLs', () => {
  assert.equal(parse({ spec: 'https://x.test/openapi.json' }).spec, 'https://x.test/openapi.json');
});

test('rejects a key whose env var is missing', () => {
  const { CLERK_KEY, ...env } = ENV;
  assert.throws(() => parse({}, env), /CLERK_KEY is not set/);
});

test('rejects inline secrets', () => {
  assert.throws(() => parse({ keys: [{ id: 'a', key: 'x'.repeat(20), scopes: ['*'] }] }), /key_env/);
});

test('rejects short keys', () => {
  assert.throws(() => parse({}, { ...ENV, READER_KEY: 'short' }), /shorter than 16/);
});

test('rejects two keys with the same secret', () => {
  assert.throws(() => parse({}, { ...ENV, CLERK_KEY: ENV.READER_KEY }), /same secret/);
});

test('rejects duplicate key ids', () => {
  const keys = [
    { id: 'a', key_env: 'READER_KEY', scopes: ['*'] },
    { id: 'a', key_env: 'CLERK_KEY', scopes: ['*'] },
  ];
  assert.throws(() => parse({ keys }), /duplicate key id/);
});

test('rejects malformed scopes', () => {
  for (const bad of ['books', 'books:admin', ':read', 'a b:read', 7]) {
    assert.throws(() => parse({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: [bad] }] }), /bad scope/, String(bad));
  }
});

test('rejects empty scopes and empty allow-lists', () => {
  assert.throws(() => parse({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: [] }] }), /scopes/);
  assert.throws(() => parse({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], allow: { x: [] } }] }), /allow\.x/);
});

test('rejects bad upstream settings', () => {
  assert.throws(() => parse({ upstream: {} }), /base_url/);
  assert.throws(() => parse({ upstream: { base_url: 'not a url' } }), /not a valid URL/);
  assert.throws(() => parse({ upstream: { base_url: 'file:///etc' } }), /http or https/);
  assert.throws(() => parse({ upstream: { base_url: 'http://a.test', timeout_ms: -1 } }), /timeout_ms/);
});

test('rejects missing spec and missing keys', () => {
  assert.throws(() => parse({ spec: '' }), ConfigError);
  assert.throws(() => parse({ keys: [] }), /at least one key/);
});

test('loadConfig reads YAML and resolves paths next to the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gm-'));
  const file = join(dir, 'guarded.config.yaml');
  await writeFile(file, 'spec: ./api.yaml\nupstream:\n  base_url: http://a.test\nkeys:\n  - id: k\n    key_env: READER_KEY\n    scopes: ["*"]\naudit:\n  file: audit.log\n');
  const c = await loadConfig(file, ENV);
  assert.equal(c.spec, join(dir, 'api.yaml'));
  assert.equal(c.audit.file, join(dir, 'audit.log'));
  await assert.rejects(loadConfig(join(dir, 'missing.yaml'), ENV), ConfigError);
});

test('parses approval with defaults and rejects bad values', () => {
  const key = (approval: unknown) => ({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], approval }] });
  assert.deepEqual(parse(key({ webhook: 'https://hooks.example.com/approve' })).keys[0].approval, {
    webhook: 'https://hooks.example.com/approve', headers: {}, timeoutSeconds: 300, for: ['write', 'delete'],
  });
  const full = parse(key({ webhook: 'http://x.test/a', headers: { Authorization: 'Bearer ${UPSTREAM_TOKEN}' }, timeout_seconds: 60, for: ['delete'] }));
  assert.deepEqual(full.keys[0].approval, { webhook: 'http://x.test/a', headers: { Authorization: 'Bearer upstream-token-xyz' }, timeoutSeconds: 60, for: ['delete'] });
  assert.equal(parse({}).keys[0].approval, undefined);
  for (const bad of [null, {}, { webhook: 'nope' }, { webhook: 'ftp://x.test' }, { webhook: 'http://x.test', timeout_seconds: 0 },
    { webhook: 'http://x.test', for: [] }, { webhook: 'http://x.test', for: ['admin'] }, { webhook: 'http://x.test', headers: { A: '${NOPE_UNSET}' } }]) {
    assert.throws(() => parse(key(bad)), /approval/, JSON.stringify(bad));
  }
});

test('parses tools.allow and rejects bad values', () => {
  const key = (tools: unknown) => ({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], tools }] });
  assert.deepEqual(parse(key({ allow: ['listBooks', 'getBook'] })).keys[0].tools, ['listBooks', 'getBook']);
  assert.equal(parse({}).keys[0].tools, undefined);
  for (const bad of [null, [], {}, { allow: [] }, { allow: 'listBooks' }, { allow: [''] }, { allow: [3] }]) {
    assert.throws(() => parse(key(bad)), /tools\.allow/, JSON.stringify(bad));
  }
});

test('parses expires_at and rejects bad values', () => {
  const key = (expires_at: unknown) => ({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], expires_at }] });
  assert.equal(parse(key('2027-03-31')).keys[0].expiresAt, Date.UTC(2027, 2, 31));
  assert.equal(parse(key('2027-03-31T18:00:00Z')).keys[0].expiresAt, Date.UTC(2027, 2, 31, 18));
  assert.equal(parse(key(new Date(Date.UTC(2027, 0, 1)))).keys[0].expiresAt, Date.UTC(2027, 0, 1));
  assert.equal(parse({}).keys[0].expiresAt, undefined);
  for (const bad of [null, 'soon', 20270331, {}]) {
    assert.throws(() => parse(key(bad)), /expires_at/, JSON.stringify(bad));
  }
});

test('parses budget and rate_limit.for, and rejects bad values', () => {
  const approval = { webhook: 'https://hooks.example.com/a' };
  const key = (extra: Record<string, unknown>) => ({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], ...extra }] });
  assert.deepEqual(parse(key({ budget: { calls: 20 } })).keys[0].budget, { calls: 20, for: ['write', 'delete'], resetAfterIdleSeconds: 600, whenUsedUp: 'refuse' });
  assert.deepEqual(
    parse(key({ approval, budget: { calls: 5, for: ['delete'], reset_after_idle_seconds: 30, when_used_up: 'ask' } })).keys[0].budget,
    { calls: 5, for: ['delete'], resetAfterIdleSeconds: 30, whenUsedUp: 'ask' },
  );
  assert.equal(parse({}).keys[0].budget, undefined);
  for (const bad of [{ calls: 0 }, { calls: 1.5 }, {}, { calls: 5, for: ['erase'] }, { calls: 5, for: [] }, { calls: 5, reset_after_idle_seconds: -1 }, { calls: 5, when_used_up: 'maybe' }]) {
    assert.throws(() => parse(key({ budget: bad })), /budget/, JSON.stringify(bad));
  }
  assert.throws(() => parse(key({ budget: { calls: 5, when_used_up: 'ask' } })), /needs an approval webhook/);
  assert.deepEqual(parse(key({ rate_limit: { calls: 5, for: ['write'] } })).keys[0].rateLimit, { calls: 5, perSeconds: 60, for: ['write'] });
  assert.throws(() => parse(key({ rate_limit: { calls: 5, for: ['nope'] } })), /rate_limit.for/);
});

test('parses rate_limit and rejects bad values', () => {
  const key = (rate_limit: unknown) => ({ keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], rate_limit }] });
  assert.deepEqual(parse(key({ calls: 5, per_seconds: 10 })).keys[0].rateLimit, { calls: 5, perSeconds: 10 });
  assert.deepEqual(parse(key({ calls: 5 })).keys[0].rateLimit, { calls: 5, perSeconds: 60 });
  assert.equal(parse({}).keys[0].rateLimit, undefined);
  for (const bad of [null, {}, { calls: 0 }, { calls: 1.5 }, { calls: 5, per_seconds: -1 }]) {
    assert.throws(() => parse(key(bad)), /rate_limit/, JSON.stringify(bad));
  }
});
