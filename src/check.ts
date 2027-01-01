import type { Config, KeyConfig } from './config.ts';
import { actionFor, denyReason } from './policy.ts';
import type { Operation } from './spec.ts';

/** More tools than this fill an agent's context; suggest a tool list. */
export const MANY_TOOLS = 100;

/** Placeholder env: real values where set, a dummy otherwise, so `--check` runs without any secrets. */
export function checkEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return new Proxy(env, { get: (e, name: string) => e[name] ?? `placeholder-for-${name}` });
}

function hiddenWhy(config: Config, key: KeyConfig, op: Operation): string {
  if (!config.methods.includes(op.method)) return `${op.method} disabled`;
  if (key.tools && !key.tools.includes(op.name) && denyReason(config, { ...key, tools: undefined }, op, 0) === null) return 'not in tool list';
  return 'missing scope';
}

/** What one key can do: the tools it sees, the rules on each, and why the rest are hidden. */
export function describeKey(config: Config, ops: Operation[], key: KeyConfig, now = Date.now()): string {
  const out: string[] = [`key "${key.id}"`, `  scopes: ${key.scopes.join(', ')}`];
  if (key.expiresAt !== undefined) {
    out.push(`  expires: ${new Date(key.expiresAt).toISOString()}${now >= key.expiresAt ? '  (EXPIRED: every call is refused)' : ''}`);
  }
  const r = key.rateLimit;
  if (r) out.push(`  rate limit: ${r.calls} calls per ${r.perSeconds}s${r.for ? ` (${r.for.join(', ')} only)` : ''}`);
  const b = key.budget;
  if (b) out.push(`  budget: ${b.calls} ${b.for.join('/')} calls per run, new run after ${b.resetAfterIdleSeconds}s idle, when used up: ${b.whenUsedUp}`);
  if (key.approval) out.push(`  approval: ${key.approval.for.join(', ')} calls wait for ${key.approval.slack ? `Slack ${key.approval.slack.channel}` : new URL(key.approval.webhook!).origin} (${key.approval.timeoutSeconds}s)`);

  const visible = ops.filter((op) => denyReason(config, key, op, 0) === null);
  const rows = visible.map((op) => {
    const action = actionFor(op.method);
    const notes = Object.entries(key.allow)
      .filter(([arg]) => op.params.some((p) => p.name === arg) || op.hasBody)
      .map(([arg, vals]) => `${arg}=${vals.join('|')}${op.params.some((p) => p.name === arg) ? '' : ' (if in body)'}`);
    // The gap tool lists exist for: an operation the allow-list can't see, e.g. "list issues in all my repos".
    if (Object.keys(key.allow).length && notes.length === 0) notes.push(`NOT limited by allow-list (${Object.keys(key.allow).join(', ')})`);
    if (key.approval?.for.includes(action)) notes.push('needs approval');
    if (b?.for.includes(action)) notes.push('counts to budget');
    return [action, op.method, op.name, notes.join(', ')];
  });
  const w = [0, 1, 2].map((i) => Math.max(0, ...rows.map((row) => row[i].length)));
  out.push(`  ${visible.length} tool${visible.length === 1 ? '' : 's'}:`);
  for (const row of rows) out.push(`    ${row.slice(0, 3).map((c, i) => c.padEnd(w[i])).join('  ')}  ${row[3]}`.trimEnd());

  const hidden = new Map<string, number>();
  for (const op of ops) if (!visible.includes(op)) hidden.set(hiddenWhy(config, key, op), (hidden.get(hiddenWhy(config, key, op)) ?? 0) + 1);
  if (hidden.size) out.push(`  hidden: ${ops.length - visible.length} (${[...hidden].map(([why, n]) => `${n} ${why}`).join(', ')})`);
  if (visible.length > MANY_TOOLS) out.push(`  warning: ${visible.length} tools is a lot for an agent's context; narrow it with tools.allow`);
  return out.join('\n');
}

/** Report for every key, or just `keyId`. */
export function checkReport(config: Config, ops: Operation[], keyId?: string): string {
  const keys = keyId ? config.keys.filter((k) => k.id === keyId) : config.keys;
  if (keyId && keys.length === 0) throw new Error(`no key "${keyId}" in the config (keys: ${config.keys.map((k) => k.id).join(', ')})`);
  return [`${ops.length} operations in the spec; methods allowed: ${config.methods.join(', ')}`, ...keys.map((k) => describeKey(config, ops, k))].join('\n\n');
}
