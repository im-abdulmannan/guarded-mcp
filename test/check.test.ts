import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEnv, checkReport, describeKey } from '../src/check.ts';
import { parseConfig } from '../src/config.ts';
import { makeConfig, ops, rawConfig } from './helpers.ts';

const line = (report: string, tool: string) => report.split('\n').find((l) => l.includes(` ${tool} `) || l.endsWith(` ${tool}`));

test('check: lists the tools a key sees, with allow-lists, and says why the rest are hidden', () => {
  const config = makeConfig();
  const r = describeKey(config, ops, config.keys.find((k) => k.id === 'reader')!);
  assert.match(r, /scopes: books:read/);
  assert.match(r, /2 tools:/);
  assert.match(line(r, 'listBooks')!, /read\s+GET\s+listBooks\s+branchId=3\|7/);
  assert.match(r, /hidden: \d+ \(\d+ missing scope, 1 DELETE disabled\)/);
  assert.equal(line(r, 'addBook'), undefined);
});

test('check: flags tools the allow-list cannot reach, and shows limits, approval and budget', () => {
  const config = makeConfig('http://127.0.0.1:9', {
    keys: [
      {
        id: 'bot',
        key_env: 'CLERK_KEY',
        scopes: ['books:*', 'members:read'],
        allow: { branchId: [3] },
        rate_limit: { calls: 10, for: ['write'] },
        approval: { webhook: 'https://hooks.example.com/a?token=x' },
        budget: { calls: 20, when_used_up: 'ask' },
        expires_at: '2020-01-01',
      },
    ],
  });
  const r = checkReport(config, ops);
  assert.match(r, /expires: 2020-01-01T00:00:00.000Z  \(EXPIRED/);
  assert.match(r, /rate limit: 10 calls per 60s \(write only\)/);
  assert.match(r, /budget: 20 write\/delete calls per run, .* when used up: ask/);
  assert.match(r, /approval: write, delete calls wait for https:\/\/hooks.example.com \(300s\)/);
  assert.doesNotMatch(r, /token=x/, 'webhook query strings may hold secrets');
  assert.match(line(r, 'listMembers')!, /NOT limited by allow-list \(branchId\)/);
  assert.match(line(r, 'addBook')!, /branchId=3, needs approval, counts to budget/);
  assert.match(line(r, 'getBook')!, /branchId=3$/);
});

test('check: tools outside a tool list are reported, unknown --key is an error', () => {
  const config = makeConfig();
  config.keys.find((k) => k.id === 'admin')!.tools = ['listBooks'];
  const r = checkReport(config, ops, 'admin');
  assert.doesNotMatch(r, /key "reader"/);
  assert.match(r, /1 tool:/);
  assert.match(r, /not in tool list/);
  assert.throws(() => checkReport(config, ops, 'nobody'), /no key "nobody"/);
});

test('check: runs without secrets set', () => {
  const config = parseConfig(rawConfig('http://127.0.0.1:9'), checkEnv({}), '/tmp');
  assert.equal(config.keys.length, 3);
  assert.match(checkReport(config, ops), /key "admin"/);
});
