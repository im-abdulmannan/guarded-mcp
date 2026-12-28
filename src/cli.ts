#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { makeAuditSink } from './audit.ts';
import { checkEnv, checkReport } from './check.ts';
import { loadConfig } from './config.ts';
import { findKey, unknownToolNames } from './policy.ts';
import { createHttpApp, createMcpServer, VERSION } from './server.ts';
import { buildOperations, loadSpecSource } from './spec.ts';

const USAGE = `guarded-mcp ${VERSION}
Expose an OpenAPI 3 API to AI agents as MCP tools, behind scoped keys.

Usage:
  guarded-mcp --config guarded.config.yaml            stdio; key from $GUARDED_API_KEY
  guarded-mcp --config guarded.config.yaml --http     streamable HTTP on POST /mcp
  guarded-mcp --config guarded.config.yaml --check    show what each key can do, then exit

Options:
  -c, --config <file>   config file (default: guarded.config.yaml)
      --http            serve streamable HTTP instead of stdio
      --host <host>     HTTP bind address (default: 127.0.0.1)
  -p, --port <port>     HTTP port (default: 3000)
      --check           list each key's tools and rules; needs no secrets
      --key <id>        with --check, only this key
  -h, --help            show this help`;

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c', default: 'guarded.config.yaml' },
      http: { type: 'boolean', default: false },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', short: 'p', default: '3000' },
      check: { type: 'boolean', default: false },
      key: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return void console.log(USAGE);

  // --check needs no secrets: unset env vars get placeholders, and nothing is served.
  const config = await loadConfig(values.config, values.check ? checkEnv() : process.env);
  const ops = buildOperations(await loadSpecSource(config.spec), (m) => console.error(`warning: ${m}`));
  const unknown = unknownToolNames(config, ops);
  if (unknown.length) throw new Error(`tools.allow names tools the spec doesn't have: ${unknown.join(', ')}`);
  if (values.check) return void console.log(checkReport(config, ops, values.key));
  const audit = makeAuditSink(config.audit.file);

  if (values.http) {
    const port = Number(values.port);
    createHttpApp(config, ops, audit).listen(port, values.host, () => {
      console.error(`guarded-mcp: ${ops.length} operations, listening on http://${values.host}:${port}/mcp`);
    });
    return;
  }
  const key = findKey(config, process.env.GUARDED_API_KEY);
  if (!key) throw new Error('set GUARDED_API_KEY to one of the keys in the config');
  await createMcpServer(config, ops, key, audit).connect(new StdioServerTransport());
  console.error(`guarded-mcp: ${ops.length} operations, stdio, key "${key.id}"`);
}

main().catch((e) => {
  console.error(`guarded-mcp: ${(e as Error).message}`);
  process.exit(1);
});
