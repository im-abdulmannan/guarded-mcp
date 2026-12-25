import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redact } from '../src/audit.ts';
import { actionFor, allowListReason, denyReason, findKey, rateLimitReason, requiredScope, scopeAllows, unknownToolNames } from '../src/policy.ts';
import { makeConfig, ops, SECRETS } from './helpers.ts';

const config = makeConfig();
const key = (id: string) => config.keys.find((k) => k.id === id)!;
const op = (n: string) => ops.find((o) => o.name === n)!;

test('maps HTTP methods to actions', () => {
  assert.equal(actionFor('GET'), 'read');
  assert.equal(actionFor('HEAD'), 'read');
  assert.equal(actionFor('POST'), 'write');
  assert.equal(actionFor('PATCH'), 'write');
  assert.equal(actionFor('DELETE'), 'delete');
});

test('required scope is tag:action', () => {
  assert.equal(requiredScope(op('listBooks')), 'books:read');
  assert.equal(requiredScope(op('addBook')), 'books:write');
  assert.equal(requiredScope(op('health')), 'default:read');
});

test('scope matching: exact, tag wildcard, global wildcard', () => {
  assert.ok(scopeAllows(['books:read'], 'books:read'));
  assert.ok(!scopeAllows(['books:read'], 'books:write'));
  assert.ok(scopeAllows(['books:*'], 'books:delete'));
  assert.ok(!scopeAllows(['books:*'], 'members:read'));
  assert.ok(scopeAllows(['*'], 'anything:delete'));
});

test('write scope does not imply read', () => {
  assert.ok(!scopeAllows(['books:write'], 'books:read'));
});

test('a tag prefix is not a match', () => {
  assert.ok(!scopeAllows(['book:read'], 'books:read'));
});

test('DELETE is denied even for a "*" key when the method is off', () => {
  assert.match(denyReason(config, key('admin'), op('deleteBook'))!, /DELETE is disabled/);
});

test('denyReason explains a missing scope', () => {
  assert.match(denyReason(config, key('reader'), op('addBook'))!, /lacks scope books:write/);
  assert.equal(denyReason(config, key('reader'), op('getBook')), null);
});

test('allow-list accepts listed values (numbers or strings)', () => {
  assert.equal(allowListReason(key('reader'), op('listBooks'), { branchId: 3 }), null);
  assert.equal(allowListReason(key('reader'), op('listBooks'), { branchId: '7' }), null);
});

test('allow-list rejects other values', () => {
  assert.match(allowListReason(key('reader'), op('listBooks'), { branchId: 4 })!, /not in this key's allow-list/);
});

test('allow-list rejects an omitted restricted parameter', () => {
  assert.match(allowListReason(key('reader'), op('listBooks'), {})!, /must be given/);
});

test('allow-list checks arrays item by item and refuses objects', () => {
  assert.ok(allowListReason(key('reader'), op('listBooks'), { branchId: [3, 9] }));
  assert.ok(allowListReason(key('reader'), op('listBooks'), { branchId: { $ne: 1 } }));
});

test('allow-list also checks top-level body fields', () => {
  const k = { ...key('reader'), scopes: ['*'] };
  assert.ok(allowListReason(k, op('addBook'), { branchId: 3, body: { title: 'x', branchId: 99 } }));
  assert.equal(allowListReason(k, op('addBook'), { branchId: 3, body: { title: 'x', branchId: 7 } }), null);
});

test('allow-list ignores operations without the parameter', () => {
  assert.equal(allowListReason(key('reader'), op('health'), {}), null);
});

test('findKey matches the right key and nothing else', () => {
  assert.equal(findKey(config, SECRETS.CLERK_KEY)?.id, 'clerk');
  assert.equal(findKey(config, 'wrong-secret-0123456789'), undefined);
  assert.equal(findKey(config, undefined), undefined);
  assert.equal(findKey(config, ''), undefined);
});

test('redact hides secret-looking fields at any depth', () => {
  const out = redact({ name: 'a', password: 'p', nested: { api_key: 'k', list: [{ Authorization: 'x', ok: 1 }] } }) as any;
  assert.equal(out.name, 'a');
  assert.equal(out.password, '[REDACTED]');
  assert.equal(out.nested.api_key, '[REDACTED]');
  assert.equal(out.nested.list[0].Authorization, '[REDACTED]');
  assert.equal(out.nested.list[0].ok, 1);
});

test('redact honours extra field names from config', () => {
  assert.deepEqual(redact({ ssn: '1', phone: '2' }, ['SSN']), { ssn: '[REDACTED]', phone: '2' });
});

test('rate limit: sliding window per key', () => {
  const k = { ...key('reader'), rateLimit: { calls: 2, perSeconds: 10 } };
  assert.equal(rateLimitReason(k, { method: 'GET' }, 0), null);
  assert.equal(rateLimitReason(k, { method: 'GET' }, 1000), null);
  assert.match(rateLimitReason(k, { method: 'GET' }, 2000)!, /rate limited to 2 calls per 10s, retry in 8s/);
  assert.equal(rateLimitReason(k, { method: 'GET' }, 10_000), null); // the call at 0 has left the window
  assert.match(rateLimitReason(k, { method: 'GET' }, 10_500)!, /rate limited/);
  const other = { ...key('clerk'), rateLimit: { calls: 2, perSeconds: 10 } };
  assert.equal(rateLimitReason(other, { method: 'GET' }, 2000), null); // keys don't share a budget
  assert.equal(rateLimitReason(key('admin'), { method: 'GET' }), null); // no limit configured
});

test('rate limit: "for" limits only those actions', () => {
  const k = { ...key('clerk'), rateLimit: { calls: 1, perSeconds: 10, for: ['write' as const] } };
  assert.equal(rateLimitReason(k, { method: 'POST' }, 0), null);
  assert.match(rateLimitReason(k, { method: 'PUT' }, 1)!, /rate limited/);
  assert.equal(rateLimitReason(k, { method: 'GET' }, 2), null); // reads are not limited
});

test('an expired key is denied every operation', () => {
  const k = { ...key('reader'), expiresAt: Date.UTC(2027, 0, 1) };
  assert.equal(denyReason(config, k, op('listBooks'), Date.UTC(2026, 11, 31)), null);
  assert.match(denyReason(config, k, op('listBooks'), Date.UTC(2027, 0, 1))!, /expired at 2027-01-01T00:00:00.000Z/);
});

test('a tool list narrows a key to those tools, and scopes still apply', () => {
  const k = { ...key('admin'), tools: ['listBooks', 'addBook'] };
  assert.equal(denyReason(config, k, op('listBooks')), null);
  assert.match(denyReason(config, k, op('getBook'))!, /tool "getBook" is not in key "admin"'s tool list/);
  const reader = { ...key('reader'), tools: ['addBook'] };
  assert.match(denyReason(config, reader, op('addBook'))!, /lacks scope books:write/);
});

test('tool list names the spec lacks are reported', () => {
  const c = makeConfig();
  c.keys[0].tools = ['listBooks', 'listBoks'];
  assert.deepEqual(unknownToolNames(c, ops), [`key "${c.keys[0].id}": unknown tool "listBoks"`]);
  assert.deepEqual(unknownToolNames(makeConfig(), ops), []);
});
