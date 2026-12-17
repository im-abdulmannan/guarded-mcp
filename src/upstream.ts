import type { Config } from './config.ts';
import type { Operation } from './spec.ts';

export class ArgError extends Error {}

export interface UpstreamResult {
  ok: boolean;
  status: number;
  text: string;
}

const MAX_RESPONSE_CHARS = 100_000;

/** Build the upstream request for an operation. Throws ArgError on bad arguments. */
export function buildRequest(config: Config, op: Operation, args: Record<string, unknown>): { url: string; init: RequestInit } {
  const known = new Set([...op.params.map((p) => p.name), ...(op.hasBody ? ['body'] : [])]);
  for (const name of Object.keys(args)) {
    if (!known.has(name)) throw new ArgError(`unknown argument "${name}"`);
  }
  for (const p of op.params) {
    if (p.required && (args[p.name] === undefined || args[p.name] === null)) throw new ArgError(`missing required argument "${p.name}"`);
  }
  if (op.bodyRequired && args.body === undefined) throw new ArgError('missing required argument "body"');

  let path = op.path;
  const query = new URLSearchParams();
  const headers: Record<string, string> = { accept: 'application/json' };
  for (const p of op.params) {
    const v = args[p.name];
    if (v === undefined || v === null) continue;
    if (p.in === 'path') {
      const s = String(v);
      // "." and ".." survive encodeURIComponent and would be normalised away by URL parsing,
      // letting a caller reach a different endpoint than the one their scope covers.
      if (s === '' || s === '.' || s === '..') throw new ArgError(`invalid value for path parameter "${p.name}"`);
      path = path.replaceAll(`{${p.name}}`, encodeURIComponent(s));
    } else if (p.in === 'query') {
      for (const item of Array.isArray(v) ? v : [v]) query.append(p.name, typeof item === 'object' ? JSON.stringify(item) : String(item));
    } else {
      headers[p.name.toLowerCase()] = String(v);
    }
  }
  // Configured upstream headers (auth) are applied last so a caller can't override them.
  for (const [k, v] of Object.entries(config.upstream.headers)) headers[k.toLowerCase()] = v;

  const init: RequestInit = { method: op.method, headers };
  if (op.hasBody && args.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(args.body);
  }
  const qs = query.toString();
  return { url: `${config.upstream.baseUrl}${path}${qs ? `?${qs}` : ''}`, init };
}

export async function callUpstream(config: Config, op: Operation, args: Record<string, unknown>): Promise<UpstreamResult> {
  const { url, init } = buildRequest(config, op, args);
  const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(config.upstream.timeoutMs) });
  let text = await res.text();
  try {
    text = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // not JSON; pass through as is
  }
  if (text.length > MAX_RESPONSE_CHARS) text = text.slice(0, MAX_RESPONSE_CHARS) + `\n…[truncated, ${text.length} chars total]`;
  return { ok: res.ok, status: res.status, text };
}
