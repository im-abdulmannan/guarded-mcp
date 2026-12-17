// Runs guarded-mcp over stdio against the public Petstore, once per key,
// and shows what each key sees and what gets refused.
// Usage: npm run build && node examples/petstore/demo.ts
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// Demo-only keys. Use long random values in real configs.
const keys = { PETSTORE_READER_KEY: 'demo-reader-key-0001', PETSTORE_ADMIN_KEY: 'demo-admin-key-00001' };

async function session(label: string, key: string, calls: [string, Record<string, unknown>][]) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [here('../../dist/cli.js'), '--config', here('guarded.config.yaml')],
    env: { ...(process.env as Record<string, string>), ...keys, GUARDED_API_KEY: key },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'demo', version: '1' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  console.log(`\n=== ${label}: ${tools.length} tools ===\n${tools.map((t) => t.name).join(', ')}`);
  for (const [name, args] of calls) {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0].text.replace(/\s+/g, ' ').slice(0, 110);
    const label = !r.isError ? 'ok     ' : text.startsWith('Denied') ? 'REFUSED' : 'ERROR  ';
    console.log(`${label} ${name}(${JSON.stringify(args)}) -> ${text}`);
  }
  await client.close();
}

await session('reader key', keys.PETSTORE_READER_KEY, [
  ['findPetsByStatus', { status: 'available' }],
  ['findPetsByStatus', { status: 'sold' }],
  ['addPet', { body: { name: 'Rex', photoUrls: [] } }],
  ['deletePet', { petId: 1 }],
]);
await session('admin key', keys.PETSTORE_ADMIN_KEY, [
  ['findPetsByStatus', { status: 'sold' }],
  ['loginUser', { username: 'demo', password: 'not-a-real-password' }],
  ['deletePet', { petId: 1 }],
]);
