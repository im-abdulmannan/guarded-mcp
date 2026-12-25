import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AuditSink } from './audit.ts';
import { redact } from './audit.ts';
import type { Config, KeyConfig } from './config.ts';
import { approvalReason } from './approval.ts';
import { budgetReason } from './budget.ts';
import { actionFor, allowListReason, denyReason, findKey, rateLimitReason } from './policy.ts';
import type { Operation } from './spec.ts';
import { ArgError, callUpstream } from './upstream.ts';

export const VERSION = '0.6.0';

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

/** An MCP server bound to one API key: it lists and runs only what that key may use. */
export function createMcpServer(config: Config, ops: Operation[], key: KeyConfig, audit: AuditSink): Server {
  const server = new Server({ name: 'guarded-mcp', version: VERSION }, { capabilities: { tools: {} } });
  const byName = new Map(ops.map((o) => [o.name, o]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: ops
      .filter((op) => denyReason(config, key, op) === null)
      .map((op) => ({
        name: op.name,
        description: op.description,
        inputSchema: op.inputSchema,
        annotations: { readOnlyHint: actionFor(op.method) === 'read', destructiveHint: op.method === 'DELETE' },
      })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const started = Date.now();
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const log = (outcome: 'ok' | 'denied' | 'upstream_error' | 'error', extra: { status?: number; reason?: string } = {}) =>
      audit({ event: 'tool_call', key: key.id, tool: name, args: redact(args, config.audit.redact), outcome, ...extra, ms: Date.now() - started });

    const op = byName.get(name);
    // Enforce again here: a client can call a tool name it was never shown.
    // The rate limit counts only calls that passed policy, i.e. the ones that would reach upstream.
    // Rate limit and budget come before approval, so a looping agent can't flood whoever approves.
    const reason = op
      ? denyReason(config, key, op) ??
        allowListReason(key, op, args) ??
        rateLimitReason(key, op) ??
        (await budgetReason(config, key, op, args, extra.signal)) ??
        (await approvalReason(config, key, op, args, extra.signal))
      : `unknown tool "${name}"`;
    if (reason) {
      log('denied', { reason });
      return text(`Denied: ${reason}`, true);
    }
    try {
      const res = await callUpstream(config, op!, args);
      log(res.ok ? 'ok' : 'upstream_error', { status: res.status });
      return res.ok ? text(res.text) : text(`Upstream returned HTTP ${res.status}\n${res.text}`, true);
    } catch (e) {
      const err = e as Error;
      if (err instanceof ArgError) {
        log('denied', { reason: err.message });
        return text(`Invalid arguments: ${err.message}`, true);
      }
      const msg = err.name === 'TimeoutError' ? `upstream timed out after ${config.upstream.timeoutMs} ms` : `upstream request failed: ${err.message}`;
      log('error', { reason: msg });
      return text(msg, true);
    }
  });
  return server;
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/**
 * Streamable HTTP on POST /mcp. Stateless: each request carries its key as
 * "Authorization: Bearer <key>" and gets a fresh server bound to that key.
 */
export function createHttpApp(config: Config, ops: Operation[], audit: AuditSink): HttpServer {
  return createHttpServer(async (req, res) => {
    const json = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
    };
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') return json(404, 'not found');
    if (req.method !== 'POST') return json(405, 'only POST is supported (stateless server)');
    const key = findKey(config, bearer(req));
    if (!key) {
      audit({ event: 'auth_failed', remote: req.socket.remoteAddress });
      res.setHeader('www-authenticate', 'Bearer');
      return json(401, 'missing or unknown API key');
    }
    const server = createMcpServer(config, ops, key, audit);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) json(500, `internal error: ${(e as Error).message}`);
    }
  });
}
