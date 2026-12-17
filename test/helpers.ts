import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AuditEvent } from '../src/audit.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { createMcpServer } from '../src/server.ts';
import { buildOperations, type Operation } from '../src/spec.ts';

/** A small made-up library API used across the tests. */
export const spec = {
  openapi: '3.0.3',
  info: { title: 'Library', version: '1' },
  paths: {
    '/branches/{branchId}/books': {
      parameters: [{ name: 'branchId', in: 'path', required: true, schema: { type: 'integer' } }],
      get: {
        operationId: 'listBooks',
        tags: ['books'],
        summary: 'List books in a branch',
        parameters: [{ name: 'genre', in: 'query', schema: { type: 'string' } }],
      },
      post: {
        operationId: 'addBook',
        tags: ['books'],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Book' } } } },
      },
    },
    '/branches/{branchId}/books/{bookId}': {
      parameters: [
        { name: 'branchId', in: 'path', required: true, schema: { type: 'integer' } },
        { name: 'bookId', in: 'path', required: true, schema: { type: 'string' } },
      ],
      get: { operationId: 'getBook', tags: ['books'] },
      put: { operationId: 'replaceBook', tags: ['books'], requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Book' } } } } },
      delete: { operationId: 'deleteBook', tags: ['books'] },
    },
    '/members': {
      get: { operationId: 'listMembers', tags: ['members'], parameters: [{ name: 'X-Trace', in: 'header', schema: { type: 'string' } }] },
    },
    '/members/{memberId}': {
      patch: {
        tags: ['members'],
        parameters: [{ name: 'memberId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
      },
    },
    '/health': { get: { operationId: 'health' } },
    '/covers': { post: { operationId: 'uploadCover', tags: ['books'], requestBody: { content: { 'image/png': {} } } } },
  },
  components: {
    schemas: {
      Book: {
        type: 'object',
        required: ['title'],
        properties: { title: { type: 'string' }, branchId: { type: 'integer' }, related: { $ref: '#/components/schemas/Book' } },
      },
    },
  },
};

export const SECRETS = {
  READER_KEY: 'reader-secret-0123456789',
  CLERK_KEY: 'clerk-secret-0123456789',
  ADMIN_KEY: 'admin-secret-0123456789',
};

export function rawConfig(baseUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    spec: './spec.json',
    upstream: { base_url: baseUrl, headers: { 'X-Upstream-Auth': '${UPSTREAM_TOKEN}' }, timeout_ms: 500 },
    keys: [
      { id: 'reader', key_env: 'READER_KEY', scopes: ['books:read'], allow: { branchId: [3, 7] } },
      { id: 'clerk', key_env: 'CLERK_KEY', scopes: ['books:*', 'members:read'] },
      { id: 'admin', key_env: 'ADMIN_KEY', scopes: ['*'] },
    ],
    ...overrides,
  };
}

export const ENV = { ...SECRETS, UPSTREAM_TOKEN: 'upstream-token-xyz' };

export function makeConfig(baseUrl = 'http://127.0.0.1:9', overrides: Record<string, unknown> = {}): Config {
  return parseConfig(rawConfig(baseUrl, overrides), ENV, '/tmp');
}

export const ops: Operation[] = buildOperations(spec);

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** A fake upstream. `reply` decides the response; every request is recorded in `seen`. */
export async function mockUpstream(reply: (r: Seen) => { status?: number; body?: string; delay?: number } = () => ({ body: '{"ok":true}' })) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const r = { method: req.method!, url: req.url!, headers: req.headers, body };
    seen.push(r);
    const out = reply(r);
    if (out.delay) await new Promise((ok) => setTimeout(ok, out.delay));
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' }).end(out.body ?? '');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

/** Connect an MCP client to a server bound to `keyId`, over an in-memory transport. */
export async function connect(config: Config, keyId: string) {
  const events: AuditEvent[] = [];
  const key = config.keys.find((k) => k.id === keyId)!;
  const server = createMcpServer(config, ops, key, (e) => events.push(e));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, text: r.content[0].text };
  };
  return { client, events, call, close: () => client.close() };
}
