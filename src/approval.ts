import { randomUUID } from 'node:crypto';
import { redact } from './audit.ts';
import type { Config, KeyConfig } from './config.ts';
import { actionFor } from './policy.ts';
import type { Operation } from './spec.ts';

/**
 * Ask the key's approval webhook whether this call may go ahead. Returns a reason to refuse, or null.
 * Fails closed: only an HTTP 2xx reply of {"approved": true} lets the call through. Each request has
 * a fresh id, and the answer is used for this call only, so an old "yes" can't be replayed.
 * `cancelled` is the MCP request's signal: if the client gives up, so does the approval.
 */
export async function approvalReason(
  config: Config,
  key: KeyConfig,
  op: Operation,
  args: Record<string, unknown>,
  cancelled?: AbortSignal,
): Promise<string | null> {
  const a = key.approval;
  if (!a || !a.for.includes(actionFor(op.method))) return null;
  const id = randomUUID();
  const body = {
    id,
    key: key.id,
    tool: op.name,
    method: op.method,
    path: op.path,
    args: redact(args, config.audit.redact),
    expires_at: new Date(Date.now() + a.timeoutSeconds * 1000).toISOString(),
  };
  let res: Response;
  try {
    res = await fetch(a.webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...a.headers },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: cancelled ? AbortSignal.any([AbortSignal.timeout(a.timeoutSeconds * 1000), cancelled]) : AbortSignal.timeout(a.timeoutSeconds * 1000),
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
