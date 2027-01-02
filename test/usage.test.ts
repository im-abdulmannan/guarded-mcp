import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAudit, usageReport } from '../src/usage.ts';
import { makeConfig, ops } from './helpers.ts';

const NOW = Date.parse('2027-01-31T12:00:00Z');
const ev = (ts: string, key: string, tool: string, outcome = 'ok', reason?: string) =>
  JSON.stringify({ ts, event: 'tool_call', key, tool, outcome, ...(reason ? { reason } : {}) });

const log = [
  ev('2027-01-10T09:00:00Z', 'clerk', 'listBooks'),
  ev('2027-01-20T09:00:00Z', 'clerk', 'listBooks'),
  ev('2027-01-21T09:00:00Z', 'clerk', 'addBook', 'upstream_error'),
  ev('2027-01-22T09:00:00Z', 'clerk', 'replaceBook', 'denied', 'not approved: denied in Slack by U1 (1f0c2a9e-aaaa-bbbb-cccc-1234567890ab)'),
  ev('2027-01-23T09:00:00Z', 'clerk', 'replaceBook', 'denied', 'not approved: denied in Slack by U1 (approval 2e0c2a9e-aaaa-bbbb-cccc-1234567890ab)'),
  ev('2026-11-01T09:00:00Z', 'clerk', 'getBook'), // older than 30 days
  ev('2027-01-15T09:00:00Z', 'old-bot', 'listBooks'),
  JSON.stringify({ ts: '2027-01-15T09:00:00Z', event: 'auth_failed', remote: '127.0.0.1' }),
  'not json',
].join('\n');

test('usage: counts what each key used, groups denials, and suggests a tool list', () => {
  const r = usageReport(makeConfig(), ops, log, { now: NOW });
  assert.match(r, /usage from 2027-01-01 to 2027-01-31 \(30 days\): 6 calls/);
  assert.match(r, /skipped 1 line/);
  assert.match(r, /calls from keys no longer in the config: old-bot \(1\)/);
  const clerk = r.slice(r.indexOf('key "clerk"'), r.indexOf('key "admin"'));
  assert.match(clerk, /calls: 5 \(2 ok, 1 upstream error, 2 denied\)/);
  assert.match(clerk, /read\s+GET\s+listBooks\s+2 calls, last 2027-01-20/);
  assert.match(clerk, /write\s+POST\s+addBook\s+1 call, last 2027-01-21/);
  assert.doesNotMatch(clerk, /getBook  /, 'calls older than the window are left out');
  assert.doesNotMatch(clerk, /replaceBook\s+\d+ call/, 'a denied call was tried, not used');
  assert.match(clerk, /2x  not approved: denied in Slack by U1$/m);
  assert.match(clerk, /allow:\n        - addBook\n        - listBooks$/m);
  assert.match(r, /key "reader"\n  no calls in this period/);
});

test('usage: --key limits the report, --days widens it, unknown key is an error', () => {
  const r = usageReport(makeConfig(), ops, log, { now: NOW, keyId: 'clerk', days: 120 });
  assert.doesNotMatch(r, /key "reader"|old-bot/);
  assert.match(r, /getBook\s+1 call, last 2026-11-01/);
  assert.throws(() => usageReport(makeConfig(), ops, log, { keyId: 'nobody' }), /no key "nobody"/);
});

test('usage: notes tools a key can no longer see, and keys that used all they can see', () => {
  const config = makeConfig();
  config.keys.find((k) => k.id === 'clerk')!.tools = ['listBooks'];
  const r = usageReport(config, ops, log, { now: NOW, keyId: 'clerk' });
  assert.match(r, /addBook\s+1 call, last 2027-01-21  \(key can no longer see it\)/);
  assert.match(r, /it used every tool it can see/);
});

test('usage: parseAudit skips auth failures quietly and counts junk', () => {
  const { calls, skipped } = parseAudit(log);
  assert.equal(calls.length, 7);
  assert.equal(skipped, 1);
});
