import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildOperations, loadSpecSource, SpecError } from '../src/spec.ts';
import { mockUpstream, ops, spec } from './helpers.ts';

const byName = (n: string) => ops.find((o) => o.name === n)!;

test('one tool per operation, skipping non-JSON bodies', () => {
  assert.deepEqual(ops.map((o) => o.name).sort(), [
    'addBook', 'deleteBook', 'getBook', 'health', 'listBooks', 'listMembers', 'patch_members_memberId', 'replaceBook',
  ]);
});

test('warns when an operation is skipped', () => {
  const warnings: string[] = [];
  buildOperations(spec, (m) => warnings.push(m));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /uploadCover|\/covers/);
});

test('path-level parameters are merged into operations', () => {
  const op = byName('listBooks');
  assert.deepEqual(op.params.map((p) => `${p.in}:${p.name}`), ['path:branchId', 'query:genre']);
  assert.deepEqual(op.inputSchema.required, ['branchId']);
});

test('request body becomes a "body" argument with $refs resolved', () => {
  const op = byName('addBook');
  const body = op.inputSchema.properties.body as { properties: Record<string, unknown> };
  assert.equal((body.properties.title as { type: string }).type, 'string');
  assert.ok(op.inputSchema.required?.includes('body'));
});

test('recursive $ref does not loop forever', () => {
  const body = byName('addBook').inputSchema.properties.body as { properties: { related: { description: string } } };
  assert.match(body.properties.related.description, /recursive/);
});

test('optional body is not required', () => {
  assert.equal(byName('replaceBook').bodyRequired, false);
  assert.ok(!byName('replaceBook').inputSchema.required?.includes('body'));
});

test('untagged operations get the "default" tag', () => {
  assert.equal(byName('health').tag, 'default');
});

test('missing operationId falls back to method_path', () => {
  assert.equal(byName('patch_members_memberId').method, 'PATCH');
});

test('header parameters are exposed', () => {
  assert.deepEqual(byName('listMembers').params, [{ name: 'X-Trace', in: 'header', required: false }]);
});

test('rejects Swagger 2 specs', () => {
  assert.throws(() => buildOperations({ swagger: '2.0', paths: {} }), SpecError);
});

test('rejects a spec without paths', () => {
  assert.throws(() => buildOperations({ openapi: '3.0.0' }), /no "paths"/);
});

test('rejects a spec with no operations', () => {
  assert.throws(() => buildOperations({ openapi: '3.1.0', paths: { '/x': {} } }), /no operations/);
});

test('rejects non-object input', () => {
  assert.throws(() => buildOperations(null), SpecError);
  assert.throws(() => buildOperations('openapi: 3'), SpecError);
});

test('rejects external $refs', () => {
  const bad = { openapi: '3.0.0', paths: { '/a': { get: { parameters: [{ $ref: 'other.yaml#/p' }] } } } };
  assert.throws(() => buildOperations(bad), /external \$ref/);
});

test('rejects unresolved $refs', () => {
  const bad = { openapi: '3.0.0', paths: { '/a': { get: { parameters: [{ $ref: '#/components/parameters/nope' }] } } } };
  assert.throws(() => buildOperations(bad), /unresolved \$ref/);
});

test('rejects duplicate operationIds', () => {
  const bad = { openapi: '3.0.0', paths: { '/a': { get: { operationId: 'x' } }, '/b': { get: { operationId: 'x' } } } };
  assert.throws(() => buildOperations(bad), /duplicate tool name/);
});

test('long names are shortened to 64 chars without colliding', () => {
  const long = 'a'.repeat(70);
  const ops = buildOperations({ openapi: '3.0.0', paths: { '/a': { get: { operationId: `${long}-one` } }, '/b': { get: { operationId: `${long}-two` } } } });
  const [a, b] = ops.map((o) => o.name);
  assert.equal(a.length, 64);
  assert.equal(b.length, 64);
  assert.notEqual(a, b);
});

test('loads YAML from a file and reports malformed files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gm-'));
  await writeFile(join(dir, 'ok.yaml'), 'openapi: 3.0.0\npaths:\n  /a:\n    get:\n      operationId: a\n');
  assert.equal(buildOperations(await loadSpecSource(join(dir, 'ok.yaml')))[0].name, 'a');
  await writeFile(join(dir, 'bad.json'), '{"openapi": "3.0.0", "paths": {');
  await assert.rejects(loadSpecSource(join(dir, 'bad.json')), SpecError);
});

test('loads a spec from a URL and reports HTTP errors', async () => {
  const up = await mockUpstream((r) => (r.url === '/spec.json' ? { body: JSON.stringify(spec) } : { status: 404 }));
  try {
    assert.equal(buildOperations(await loadSpecSource(`${up.url}/spec.json`)).length, 8);
    await assert.rejects(loadSpecSource(`${up.url}/missing.json`), /HTTP 404/);
  } finally {
    await up.close();
  }
});
