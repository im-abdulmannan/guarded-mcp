import type { Config, KeyConfig } from './config.ts';
import { actionFor, denyReason } from './policy.ts';
import type { Operation } from './spec.ts';

interface Call {
  ts: number;
  key: string;
  tool: string;
  outcome: string;
  reason?: string;
}

/** tool_call events from audit JSON lines. Lines that aren't one are counted, not fatal. */
export function parseAudit(text: string): { calls: Call[]; skipped: number } {
  const calls: Call[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.event === 'auth_failed') continue;
      const ts = Date.parse(e.ts);
      if (e.event !== 'tool_call' || typeof e.key !== 'string' || typeof e.tool !== 'string' || Number.isNaN(ts)) throw new Error();
      calls.push({ ts, key: e.key, tool: e.tool, outcome: String(e.outcome), reason: e.reason });
    } catch {
      skipped++;
    }
  }
  return { calls, skipped };
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
// Reasons end with an approval id like "(1f0c…)"; drop it so the same reason groups together.
const reasonKey = (r = 'no reason') => r.replace(/\s*\((approval )?[0-9a-f-]{8,}\)$/i, '');

function describeUsage(config: Config, ops: Operation[], key: KeyConfig, calls: Call[]): string {
  const out = [`key "${key.id}"`];
  if (!calls.length) return [...out, '  no calls in this period'].join('\n');

  const byOutcome = new Map<string, number>();
  for (const c of calls) byOutcome.set(c.outcome, (byOutcome.get(c.outcome) ?? 0) + 1);
  out.push(`  calls: ${calls.length} (${[...byOutcome].map(([o, n]) => `${n} ${o.replace('_', ' ')}`).join(', ')})`);

  // "Used" means the call reached the API. A denied call was tried, not used.
  const used = new Map<string, { n: number; last: number }>();
  for (const c of calls) {
    if (c.outcome === 'denied') continue;
    const u = used.get(c.tool) ?? { n: 0, last: 0 };
    used.set(c.tool, { n: u.n + 1, last: Math.max(u.last, c.ts) });
  }
  const byName = new Map(ops.map((o) => [o.name, o]));
  const visible = ops.filter((op) => denyReason(config, key, op, 0) === null);
  const rows = [...used].sort((a, b) => b[1].n - a[1].n).map(([tool, u]) => {
    const op = byName.get(tool);
    const gone = !op ? '  (not in the spec any more)' : visible.includes(op) ? '' : '  (key can no longer see it)';
    return [op ? actionFor(op.method) : '?', op?.method ?? '?', tool, `${plural(u.n, 'call')}, last ${day(u.last)}${gone}`];
  });
  out.push(`  used ${used.size} of the ${plural(visible.length, 'tool')} it can see:`);
  const w = [0, 1, 2].map((i) => Math.max(0, ...rows.map((r) => r[i].length)));
  for (const r of rows) out.push(`    ${r.slice(0, 3).map((c, i) => c.padEnd(w[i])).join('  ')}  ${r[3]}`);
  const unused = visible.filter((op) => !used.has(op.name)).length;
  if (unused) out.push(`  never called: ${plural(unused, 'tool')}`);

  const denied = new Map<string, number>();
  for (const c of calls) if (c.outcome === 'denied') denied.set(reasonKey(c.reason), (denied.get(reasonKey(c.reason)) ?? 0) + 1);
  if (denied.size) {
    out.push('  denied:');
    for (const [r, n] of [...denied].sort((a, b) => b[1] - a[1]).slice(0, 5)) out.push(`    ${n}x  ${r}`);
    if (denied.size > 5) out.push(`    ... and ${plural(denied.size - 5, 'other reason')}`);
  }

  const keep = [...used.keys()].filter((t) => visible.some((op) => op.name === t)).sort();
  if (keep.length && unused) {
    out.push('  to cut this key down to what it used, add under it:', '    tools:', '      allow:', ...keep.map((t) => `        - ${t}`));
  } else if (keep.length && !unused) {
    out.push('  it used every tool it can see');
  }
  return out.join('\n');
}

/** What each key actually called in the last `days` days, from the audit log, with a tighter tool list. */
export function usageReport(config: Config, ops: Operation[], auditText: string, opts: { days?: number; keyId?: string; now?: number } = {}): string {
  const days = opts.days ?? 30;
  const now = opts.now ?? Date.now();
  const since = now - days * 86_400_000;
  const keys = opts.keyId ? config.keys.filter((k) => k.id === opts.keyId) : config.keys;
  if (opts.keyId && !keys.length) throw new Error(`no key "${opts.keyId}" in the config (keys: ${config.keys.map((k) => k.id).join(', ')})`);

  const { calls, skipped } = parseAudit(auditText);
  const recent = calls.filter((c) => c.ts >= since && c.ts <= now);
  const head = [`usage from ${day(since)} to ${day(now)} (${plural(days, 'day')}): ${plural(recent.length, 'call')}`];
  if (skipped) head.push(`skipped ${plural(skipped, 'line')} that aren't tool_call events`);
  const known = new Set(config.keys.map((k) => k.id));
  const strangers = new Map<string, number>();
  for (const c of recent) if (!known.has(c.key)) strangers.set(c.key, (strangers.get(c.key) ?? 0) + 1);
  if (strangers.size && !opts.keyId) head.push(`calls from keys no longer in the config: ${[...strangers].map(([k, n]) => `${k} (${n})`).join(', ')}`);

  return [head.join('\n'), ...keys.map((k) => describeUsage(config, ops, k, recent.filter((c) => c.key === k.id)))].join('\n\n');
}
