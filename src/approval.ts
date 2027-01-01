import { randomUUID } from 'node:crypto';
import { redact } from './audit.ts';
import type { Config, KeyConfig } from './config.ts';
import { actionFor } from './policy.ts';
import { askSlack } from './slack.ts';
import type { Operation } from './spec.ts';

type Approval = NonNullable<KeyConfig['approval']>;

/**
 * POST `body` (plus a fresh id and expiry) to the approval webhook, or post it to Slack, and wait. Returns a reason to refuse, or null.
 * Fails closed: only an HTTP 2xx reply of {"approved": true} counts as yes. The answer is used once,
 * so an old "yes" can't be replayed. `cancelled` is the MCP request's signal: if the client gives up, so do we.
 */
export async function ask(a: Approval, body: Record<string, unknown>, cancelled?: AbortSignal): Promise<string | null> {
  const id = randomUUID();
  const payload = { id, ...body, expires_at: new Date(Date.now() + a.timeoutSeconds * 1000).toISOString() };
  if (a.slack) return askSlack(a.slack, a.timeoutSeconds, payload, cancelled);
  const timeout = AbortSignal.timeout(a.timeoutSeconds * 1000);
  let res: Response;
  try {
    res = await fetch(a.webhook!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...a.headers },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: cancelled ? AbortSignal.any([timeout, cancelled]) : timeout,
    });
  } catch (e) {
    const err = e as Error;
    if (cancelled?.aborted) return `call cancelled by the client before approval (approval ${id})`;
    return err.name === 'TimeoutError'
      ? `not approved within ${a.timeoutSeconds}s (approval ${id})`
      : `approval webhook failed: ${err.message} (approval ${id})`;
  }
  if (!res.ok) return `approval webhook returned HTTP ${res.status} (approval ${id})`;
  let reply: { approved?: unknown; reason?: unknown };
  try {
    reply = await res.json();
  } catch {
    return `approval webhook did not return JSON (approval ${id})`;
  }
  if (cancelled?.aborted) return `call cancelled by the client before approval (approval ${id})`;
  if (reply?.approved === true) return null;
  return `not approved${typeof reply?.reason === 'string' && reply.reason ? `: ${reply.reason}` : ''} (approval ${id})`;
}

/** The call fields every approval request carries, with secrets redacted. */
export function describeCall(config: Config, key: KeyConfig, op: Operation, args: Record<string, unknown>) {
  return { key: key.id, tool: op.name, method: op.method, path: op.path, args: redact(args, config.audit.redact) };
}

/** Ask whether this call may go ahead, if the key's approval covers its action. */
export async function approvalReason(
  config: Config,
  key: KeyConfig,
  op: Operation,
  args: Record<string, unknown>,
  cancelled?: AbortSignal,
): Promise<string | null> {
  const a = key.approval;
  if (!a || !a.for.includes(actionFor(op.method))) return null;
  return ask(a, { kind: 'call', ...describeCall(config, key, op, args) }, cancelled);
}
