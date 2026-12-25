import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AuditEvent } from '../src/audit.ts';
import { createHttpApp } from '../src/server.ts';
import { connect, makeConfig, mockUpstream, ops, SECRETS } from './helpers.ts';

let up: Awaited<ReturnType<typeof mockUpstream>>;
before(async () => {
  up = await mockUpstream((r) => {
    if (r.url.startsWith('/branches/3/books/missing')) return { status: 404, body: '{"error":"no such book"}' };
    if (r.url.startsWith('/branches/3/books/boom')) return { status: 500, body: 'internal oops' };
    if (r.url.startsWith('/branches/3/books/slow')) return { delay: 2000, body: '{}' };
    if (r.url.startsWith('/branches/3/books/moved')) return { status: 302, body: '' };
    if (r.url.startsWith('/branches/3/books/big')) return { body: JSON.stringify({ blob: 'x'.repeat(200_000) }) };
    return { body: JSON.stringify({ method: r.method, url: r.url }) };
  });
});
after(() => up.close());

const names = async (keyId: string, overrides = {}) => {
  const c = await connect(makeConfig(up.url, overrides), keyId);
  const { tools } = await c.client.listTools();
  await c.close();
  return tools.map((t) => t.name).sort();
};

test('tools/list: read-only key sees only books reads', async () => {
  assert.deepEqual(await names('reader'), ['getBook', 'listBooks']);
});

test('tools/list: tag wildcard key sees all books tools except DELETE, plus member reads', async () => {
  assert.deepEqual(await names('clerk'), ['addBook', 'getBook', 'listBooks', 'listMembers', 'replaceBook']);
});

test('tools/list: admin sees everything except DELETE by default', async () => {
  const tools = await names('admin');
  assert.equal(tools.length, 7);
  assert.ok(!tools.includes('deleteBook'));
});

test('tools/list: DELETE appears once config allows it', async () => {
  assert.ok((await names('admin', { methods: { allow: ['GET', 'DELETE'] } })).includes('deleteBook'));
});

test('tools/list: annotations mark read-only and destructive tools', async () => {
  const c = await connect(makeConfig(up.url, { methods: { allow: ['GET', 'POST', 'DELETE'] } }), 'admin');
  const { tools } = await c.client.listTools();
  await c.close();
  const t = (n: string) => tools.find((x) => x.name === n)!.annotations!;
  assert.equal(t('getBook').readOnlyHint, true);
  assert.equal(t('addBook').readOnlyHint, false);
  assert.equal(t('deleteBook').destructiveHint, true);
});

test('tools/call: calling a hidden tool is still denied', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const before = up.seen.length;
  const r = await c.call('addBook', { branchId: 3, body: { title: 'x' } });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /lacks scope books:write/);
  assert.equal(up.seen.length, before, 'upstream must not be called');
});

test('tools/call: DELETE is blocked by default even for admin', async () => {
  const c = await connect(makeConfig(up.url), 'admin');
  const before = up.seen.length;
  const r = await c.call('deleteBook', { branchId: 3, bookId: 'b1' });
  await c.close();
  assert.match(r.text, /DELETE is disabled/);
  assert.equal(up.seen.length, before);
});

test('tools/call: unknown tool is denied', async () => {
  const c = await connect(makeConfig(up.url), 'admin');
  const r = await c.call('dropDatabase');
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /unknown tool/);
});

test('tools/call: allow-list rejects a value outside the list', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const before = up.seen.length;
  const r = await c.call('listBooks', { branchId: 4 });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /allow-list/);
  assert.equal(up.seen.length, before);
});

test('tools/call: allowed call reaches upstream with path, query, and config auth header', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const r = await c.call('listBooks', { branchId: 3, genre: 'sci fi' });
  await c.close();
  assert.ok(!r.isError, r.text);
  const last = up.seen.at(-1)!;
  assert.equal(last.url, '/branches/3/books?genre=sci+fi');
  assert.equal(last.headers['x-upstream-auth'], 'upstream-token-xyz');
});

test('tools/call: a caller cannot override the upstream auth header', async () => {
  const c = await connect(makeConfig(up.url, { upstream: { base_url: up.url, headers: { 'X-Trace': 'from-config' } } }), 'clerk');
  await c.call('listMembers', { 'X-Trace': 'from-caller' });
  await c.close();
  assert.equal(up.seen.at(-1)!.headers['x-trace'], 'from-config');
});

test('tools/call: JSON body is sent', async () => {
  const c = await connect(makeConfig(up.url), 'clerk');
  await c.call('addBook', { branchId: 7, body: { title: 'Dune' } });
  await c.close();
  const last = up.seen.at(-1)!;
  assert.equal(last.method, 'POST');
  assert.deepEqual(JSON.parse(last.body), { title: 'Dune' });
  assert.equal(last.headers['content-type'], 'application/json');
});

test('tools/call: path values are encoded', async () => {
  const c = await connect(makeConfig(up.url), 'clerk');
  await c.call('getBook', { branchId: 3, bookId: 'a/b?c' });
  await c.close();
  assert.equal(up.seen.at(-1)!.url, '/branches/3/books/a%2Fb%3Fc');
});

test('tools/call: dot-segment path values are rejected', async () => {
  const c = await connect(makeConfig(up.url), 'clerk');
  for (const bookId of ['..', '.']) {
    const r = await c.call('getBook', { branchId: 3, bookId });
    assert.match(r.text, /invalid value for path parameter/);
  }
  await c.close();
});

test('tools/call: missing required and unknown arguments are rejected', async () => {
  const c = await connect(makeConfig(up.url), 'clerk');
  assert.match((await c.call('getBook', { branchId: 3 })).text, /missing required argument "bookId"/);
  assert.match((await c.call('addBook', { branchId: 3 })).text, /missing required argument "body"/);
  assert.match((await c.call('getBook', { branchId: 3, bookId: 'x', admin: true })).text, /unknown argument "admin"/);
  await c.close();
});

test('upstream 404 comes back as a tool error with the body', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const r = await c.call('getBook', { branchId: 3, bookId: 'missing' });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /HTTP 404/);
  assert.match(r.text, /no such book/);
});

test('upstream 500 with a non-JSON body passes through', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const r = await c.call('getBook', { branchId: 3, bookId: 'boom' });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /HTTP 500\ninternal oops/);
});

test('upstream timeout is reported, not thrown', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const r = await c.call('getBook', { branchId: 3, bookId: 'slow' });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /timed out after 500 ms/);
});

test('unreachable upstream is reported, not thrown', async () => {
  const c = await connect(makeConfig('http://127.0.0.1:1'), 'admin');
  const r = await c.call('health');
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /upstream request failed/);
});

test('upstream redirects are not followed', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const before = up.seen.length;
  const r = await c.call('getBook', { branchId: 3, bookId: 'moved' });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /HTTP 302/);
  assert.equal(up.seen.length, before + 1);
});

test('large responses are truncated', async () => {
  const c = await connect(makeConfig(up.url), 'reader');
  const r = await c.call('getBook', { branchId: 3, bookId: 'big' });
  await c.close();
  assert.match(r.text, /truncated/);
  assert.ok(r.text.length < 101_000);
});

test('audit: every call is logged with key, tool, outcome and redacted args', async () => {
  const c = await connect(makeConfig(up.url), 'clerk');
  await c.call('addBook', { branchId: 3, body: { title: 'x', password: 'hunter2' } });
  await c.call('deleteBook', { branchId: 3, bookId: 'b' });
  await c.call('getBook', { branchId: 3, bookId: 'missing' });
  await c.close();
  const [ok, denied, upstreamErr] = c.events as AuditEvent[];
  assert.equal(ok.key, 'clerk');
  assert.equal(ok.tool, 'addBook');
  assert.equal(ok.outcome, 'ok');
  assert.equal(ok.status, 200);
  assert.equal(typeof ok.ms, 'number');
  assert.equal((ok.args as any).body.password, '[REDACTED]');
  assert.equal(denied.outcome, 'denied');
  assert.match(denied.reason!, /DELETE/);
  assert.equal(upstreamErr.outcome, 'upstream_error');
  assert.equal(upstreamErr.status, 404);
  assert.ok(!JSON.stringify(c.events).includes(SECRETS.CLERK_KEY));
});

// ---- streamable HTTP transport ----

async function withHttp(fn: (url: string, events: AuditEvent[]) => Promise<void>) {
  const events: AuditEvent[] = [];
  const server = createHttpApp(makeConfig(up.url), ops, (e) => events.push(e));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(url, events);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}

async function httpClient(url: string, secret: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }));
  return client;
}

test('http: no key or a wrong key gets 401 and an audit event', async () => {
  await withHttp(async (url, events) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    assert.equal((await fetch(`${url}/mcp`, { method: 'POST', headers, body })).status, 401);
    const wrong = await fetch(`${url}/mcp`, { method: 'POST', headers: { ...headers, authorization: 'Bearer nope-nope-nope-nope' }, body });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get('www-authenticate'), 'Bearer');
    assert.equal(events.filter((e) => e.event === 'auth_failed').length, 2);
  });
});

test('http: other paths and methods are refused', async () => {
  await withHttp(async (url) => {
    assert.equal((await fetch(`${url}/other`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${url}/mcp`)).status, 405);
  });
});

test('http: each key sees its own tools over the same endpoint', async () => {
  await withHttp(async (url) => {
    const reader = await httpClient(url, SECRETS.READER_KEY);
    const admin = await httpClient(url, SECRETS.ADMIN_KEY);
    assert.deepEqual((await reader.listTools()).tools.map((t) => t.name).sort(), ['getBook', 'listBooks']);
    assert.equal((await admin.listTools()).tools.length, 7);
    await reader.close();
    await admin.close();
  });
});

test('http: tools/call enforces scope and allow-list', async () => {
  await withHttp(async (url, events) => {
    const reader = await httpClient(url, SECRETS.READER_KEY);
    const denied = (await reader.callTool({ name: 'listBooks', arguments: { branchId: 9 } })) as { isError?: boolean };
    const ok = (await reader.callTool({ name: 'listBooks', arguments: { branchId: 7 } })) as { isError?: boolean };
    await reader.close();
    assert.equal(denied.isError, true);
    assert.ok(!ok.isError);
    assert.deepEqual(events.map((e) => e.outcome), ['denied', 'ok']);
  });
});

test('tools/call: rate-limited calls are refused before reaching upstream and are audited', async () => {
  const config = makeConfig(up.url);
  config.keys.find((k) => k.id === 'clerk')!.rateLimit = { calls: 2, perSeconds: 60 };
  const c = await connect(config, 'clerk');
  assert.ok(!(await c.call('getBook', { branchId: 3, bookId: 'a' })).isError);
  // A denied call doesn't use up the budget.
  assert.ok((await c.call('deleteBook', { branchId: 3, bookId: 'a' })).isError);
  assert.ok(!(await c.call('getBook', { branchId: 3, bookId: 'b' })).isError);
  const before = up.seen.length;
  const r = await c.call('getBook', { branchId: 3, bookId: 'c' });
  await c.close();
  assert.ok(r.isError);
  assert.match(r.text, /^Denied: key "clerk" is rate limited/);
  assert.equal(up.seen.length, before);
  assert.equal(c.events.at(-1)!.outcome, 'denied');
});

test('an expired key sees no tools and its calls are refused and audited', async () => {
  const config = makeConfig(up.url);
  config.keys.find((k) => k.id === 'clerk')!.expiresAt = Date.now() - 1000;
  const c = await connect(config, 'clerk');
  assert.deepEqual((await c.client.listTools()).tools, []);
  const before = up.seen.length;
  const r = await c.call('getBook', { branchId: 3, bookId: 'a' });
  await c.close();
  assert.match(r.text, /^Denied: key "clerk" expired at /);
  assert.equal(up.seen.length, before);
  assert.equal(c.events.at(-1)!.outcome, 'denied');
});

test('a key with a tool list sees only those tools and is refused the rest', async () => {
  const config = makeConfig(up.url);
  config.keys.find((k) => k.id === 'admin')!.tools = ['listBooks', 'getBook'];
  const c = await connect(config, 'admin');
  assert.deepEqual((await c.client.listTools()).tools.map((t) => t.name).sort(), ['getBook', 'listBooks']);
  const before = up.seen.length;
  const r = await c.call('addBook', { branchId: 3, body: { title: 'x' } });
  await c.close();
  assert.match(r.text, /^Denied: tool "addBook" is not in key "admin"'s tool list/);
  assert.equal(up.seen.length, before);
  assert.equal(c.events.at(-1)!.outcome, 'denied');
});

test('approval: a write waits for the webhook, and goes ahead only on {"approved": true}', async () => {
  let answer: { status?: number; body?: string; delay?: number } = { body: '{"approved":true}' };
  const hook = await mockUpstream(() => answer);
  try {
    const config = makeConfig(up.url);
    const clerk = config.keys.find((k) => k.id === 'clerk')!;
    clerk.approval = { webhook: hook.url + '/approve', headers: { Authorization: 'Bearer hook-secret' }, timeoutSeconds: 1, for: ['write', 'delete'] };
    const c = await connect(config, 'clerk');

    // Reads are not gated.
    assert.ok(!(await c.call('getBook', { branchId: 3, bookId: 'a' })).isError);
    assert.equal(hook.seen.length, 0);

    // Approved write reaches upstream; the webhook sees the call with secrets hidden.
    let before = up.seen.length;
    assert.ok(!(await c.call('addBook', { branchId: 3, body: { title: 'x', token: 's3cret' } })).isError);
    assert.equal(up.seen.length, before + 1);
    const sent = JSON.parse(hook.seen[0].body);
    assert.equal(hook.seen[0].headers.authorization, 'Bearer hook-secret');
    assert.equal(sent.key, 'clerk');
    assert.equal(sent.tool, 'addBook');
    assert.equal(sent.args.body.token, '[REDACTED]');
    assert.match(sent.id, /^[0-9a-f-]{36}$/);

    // Each call asks again with a new id: an earlier yes is not reused.
    answer = { body: '{"approved":false,"reason":"not today"}' };
    before = up.seen.length;
    let r = await c.call('addBook', { branchId: 3, body: { title: 'y' } });
    assert.match(r.text, /^Denied: not approved: not today \(approval [0-9a-f-]{36}\)/);
    assert.notEqual(JSON.parse(hook.seen[1].body).id, sent.id);
    assert.equal(c.events.at(-1)!.outcome, 'denied');

    // Anything but a clear yes refuses: errors, non-JSON, no answer in time.
    for (const [a, re] of [
      [{ status: 500, body: '' }, /approval webhook returned HTTP 500/],
      [{ body: 'yes' }, /did not return JSON/],
      [{ body: '{"approved":"true"}' }, /^Denied: not approved \(approval/],
      [{ delay: 1500, body: '{"approved":true}' }, /not approved within 1s/],
    ] as const) {
      answer = a;
      r = await c.call('addBook', { branchId: 3, body: { title: 'z' } });
      assert.match(r.text, re);
    }
    assert.equal(up.seen.length, before, 'refused writes never reach upstream');
    await c.close();
  } finally {
    await hook.close();
  }
});

test('approval: a call the client cancels never runs, even if a yes arrives later', async () => {
  const hook = await mockUpstream(() => ({ delay: 600, body: '{"approved":true}' }));
  try {
    const config = makeConfig(up.url);
    config.keys.find((k) => k.id === 'clerk')!.approval = { webhook: hook.url, headers: {}, timeoutSeconds: 5, for: ['write'] };
    const c = await connect(config, 'clerk');
    const before = up.seen.length;
    const ac = new AbortController();
    const pending = c.client.callTool({ name: 'addBook', arguments: { branchId: 3, body: { title: 'late' } } }, undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    await assert.rejects(pending);
    await new Promise((ok) => setTimeout(ok, 800));
    await c.close();
    assert.equal(up.seen.length, before, 'upstream must not be called after a cancel');
    assert.match(c.events.at(-1)!.reason!, /cancelled by the client/);
  } finally {
    await hook.close();
  }
});

test('budget: writes past the run budget are refused, reads and refused calls are not counted, and a quiet gap starts a new run', async () => {
  const config = makeConfig(up.url);
  const clerk = config.keys.find((k) => k.id === 'clerk')!;
  clerk.budget = { calls: 2, for: ['write', 'delete'], resetAfterIdleSeconds: 1, whenUsedUp: 'refuse' };
  const c = await connect(config, 'clerk');
  const write = (t: string) => c.call('addBook', { branchId: 3, body: { title: t } });
  assert.ok(!(await write('a')).isError);
  assert.ok((await c.call('deleteBook', { branchId: 3, bookId: 'a' })).isError); // DELETE is off: refused, not counted
  for (let i = 0; i < 5; i++) assert.ok(!(await c.call('getBook', { branchId: 3, bookId: 'a' })).isError); // reads are free
  assert.ok(!(await write('b')).isError);
  const before = up.seen.length;
  const r = await write('c');
  assert.match(r.text, /^Denied: budget of 2 write\/delete calls used up for this run; stop and report to a person/);
  assert.equal(up.seen.length, before);
  assert.equal(c.events.at(-1)!.outcome, 'denied');
  await new Promise((ok) => setTimeout(ok, 1100));
  assert.ok(!(await write('d')).isError, 'a new run starts after the idle gap');
  await c.close();
});

test('budget: when_used_up "ask" refills on a yes from the approval webhook and refuses on a no', async () => {
  let answer = '{"approved":true}';
  const hook = await mockUpstream(() => ({ body: answer }));
  try {
    const config = makeConfig(up.url);
    const clerk = config.keys.find((k) => k.id === 'clerk')!;
    clerk.approval = { webhook: hook.url, headers: {}, timeoutSeconds: 1, for: ['delete'] }; // writes don't need a per-call yes
    clerk.budget = { calls: 2, for: ['write'], resetAfterIdleSeconds: 600, whenUsedUp: 'ask' };
    const c = await connect(config, 'clerk');
    const write = (t: string) => c.call('addBook', { branchId: 3, body: { title: t } });
    assert.ok(!(await write('a')).isError);
    assert.ok(!(await write('b')).isError);
    assert.equal(hook.seen.length, 0, 'no question while there is budget left');

    assert.ok(!(await write('c')).isError, 'a yes refills the budget');
    assert.equal(hook.seen.length, 1);
    const sent = JSON.parse(hook.seen[0].body);
    assert.equal(sent.kind, 'budget');
    assert.equal(sent.tool, 'addBook');
    assert.match(sent.message, /key "clerk" used all 2 write calls in its budget for this run\. Allow 2 more\?/);
    assert.ok(!(await write('d')).isError);
    assert.equal(hook.seen.length, 1, 'the refill covers the next call too');

    answer = '{"approved":false}';
    const before = up.seen.length;
    const r = await write('e');
    assert.match(r.text, /^Denied: budget of 2 write calls used up for this run, and no more was allowed: not approved/);
    assert.equal(up.seen.length, before);
    await c.close();
  } finally {
    await hook.close();
  }
});
