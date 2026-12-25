import { ask, describeCall } from './approval.ts';
import type { Config, KeyConfig } from './config.ts';
import { actionFor } from './policy.ts';
import type { Operation } from './spec.ts';

// Per key: calls used this run, when the last one was, and a refill question already waiting for an answer.
// ponytail: in-memory, per process, like rate limits; use a shared store if you run several replicas.
const runs = new WeakMap<KeyConfig, { used: number; last: number; asking?: Promise<string | null> }>();

/**
 * Per-run budget: at most `calls` calls of the budgeted actions, where a run ends after
 * `resetAfterIdleSeconds` with no budgeted call. Reserves a slot when the call may go ahead.
 * Once used up, refuses, or with whenUsedUp "ask" asks the approval webhook for another `calls`.
 */
export async function budgetReason(
  config: Config,
  key: KeyConfig,
  op: Operation,
  args: Record<string, unknown>,
  cancelled?: AbortSignal,
  now = Date.now(),
): Promise<string | null> {
  const b = key.budget;
  if (!b || !b.for.includes(actionFor(op.method))) return null;
  let run = runs.get(key);
  if (!run || now - run.last >= b.resetAfterIdleSeconds * 1000) runs.set(key, (run = { used: 0, last: now }));
  run.last = now;
  if (run.used < b.calls) {
    run.used++;
    return null;
  }
  const usedUp = `budget of ${b.calls} ${b.for.join('/')} calls used up for this run`;
  if (b.whenUsedUp === 'refuse') return `${usedUp}; stop and report to a person`;
  // Calls that hit the limit together share one question, so the approver isn't asked twice.
  run.asking ??= ask(
    key.approval!,
    {
      kind: 'budget',
      message: `key "${key.id}" used all ${b.calls} ${b.for.join('/')} calls in its budget for this run. Allow ${b.calls} more?`,
      budget: { calls: b.calls, for: b.for },
      ...describeCall(config, key, op, args),
    },
    cancelled,
  ).then((no) => {
    run.asking = undefined;
    if (no === null) run.used = 0;
    return no;
  });
  const no = await run.asking;
  if (no) return `${usedUp}, and no more was allowed: ${no}`;
  // Refilled: take a slot like any other call (waiters past the new budget ask again).
  return budgetReason(config, key, op, args, cancelled);
}
