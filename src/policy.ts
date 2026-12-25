import { createHash, timingSafeEqual } from 'node:crypto';
import type { Config, KeyConfig } from './config.ts';
import type { Operation } from './spec.ts';

export function actionFor(method: string): 'read' | 'write' | 'delete' {
  if (method === 'DELETE') return 'delete';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'read';
  return 'write';
}

/** The scope an operation needs, e.g. "pet:read". */
export function requiredScope(op: Operation): string {
  return `${op.tag}:${actionFor(op.method)}`;
}

export function scopeAllows(scopes: string[], needed: string): boolean {
  const tag = needed.split(':')[0];
  return scopes.some((s) => s === '*' || s === needed || s === `${tag}:*`);
}

/** Why a key may not use an operation at all, or null if it may. Same check for tools/list and tools/call. */
export function denyReason(config: Config, key: KeyConfig, op: Operation, now = Date.now()): string | null {
  if (key.expiresAt !== undefined && now >= key.expiresAt) {
    return `key "${key.id}" expired at ${new Date(key.expiresAt).toISOString()}`;
  }
  if (!config.methods.includes(op.method)) return `method ${op.method} is disabled by config`;
  const needed = requiredScope(op);
  if (!scopeAllows(key.scopes, needed)) return `key "${key.id}" lacks scope ${needed}`;
  if (key.tools && !key.tools.includes(op.name)) return `tool "${op.name}" is not in key "${key.id}"'s tool list`;
  return null;
}

/** Tool names in keys' tool lists that the spec doesn't have, so a typo fails at startup instead of hiding a tool. */
export function unknownToolNames(config: Config, ops: Operation[]): string[] {
  const names = new Set(ops.map((o) => o.name));
  return config.keys.flatMap((k) => (k.tools ?? []).filter((t) => !names.has(t)).map((t) => `key "${k.id}": unknown tool "${t}"`));
}

/** Check a call's arguments against the key's allow-lists. Returns a reason or null. */
export function allowListReason(key: KeyConfig, op: Operation, args: Record<string, unknown>): string | null {
  const body = args.body && typeof args.body === 'object' && !Array.isArray(args.body) ? (args.body as Record<string, unknown>) : {};
  for (const [name, allowed] of Object.entries(key.allow)) {
    const declared = op.params.some((p) => p.name === name);
    const values: unknown[] = [];
    if (name in args) values.push(args[name]);
    if (name in body) values.push(body[name]);
    // A declared but omitted parameter could widen the request (e.g. "list all"), so refuse it.
    if (declared && !(name in args)) return `"${name}" is restricted for this key and must be given`;
    for (const v of values) {
      const list = Array.isArray(v) ? v : [v];
      for (const item of list) {
        if (item === null || typeof item === 'object' || !allowed.includes(String(item))) {
          return `value ${JSON.stringify(item)} for "${name}" is not in this key's allow-list`;
        }
      }
    }
  }
  return null;
}

// Recent call times per key, shared by every server bound to that key (HTTP makes one per request).
// ponytail: in-memory, per process; use a shared store if you run several replicas.
const recent = new WeakMap<KeyConfig, number[]>();

/** Sliding-window rate limit. Records the call when it is allowed; returns a reason when it is not. */
export function rateLimitReason(key: KeyConfig, op: Pick<Operation, 'method'>, now = Date.now()): string | null {
  if (!key.rateLimit || (key.rateLimit.for && !key.rateLimit.for.includes(actionFor(op.method)))) return null;
  const { calls, perSeconds } = key.rateLimit;
  const windowMs = perSeconds * 1000;
  const times = (recent.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.set(key, times);
  if (times.length >= calls) {
    const wait = Math.ceil((times[0] + windowMs - now) / 1000);
    return `key "${key.id}" is rate limited to ${calls} calls per ${perSeconds}s, retry in ${wait}s`;
  }
  times.push(now);
  return null;
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Find the key matching a presented secret, comparing in constant time. */
export function findKey(config: Config, presented: string | undefined): KeyConfig | undefined {
  if (!presented) return undefined;
  const d = digest(presented);
  let match: KeyConfig | undefined;
  for (const k of config.keys) if (timingSafeEqual(d, digest(k.secret))) match = k;
  return match;
}
