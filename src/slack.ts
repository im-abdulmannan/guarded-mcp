import { setTimeout as sleep } from 'node:timers/promises';
import type { SlackApproval } from './config.ts';

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

type SlackReply = { ok: boolean; error?: string; ts?: string; message?: { reactions?: { name: string; users?: string[] }[] } };

async function api(s: SlackApproval, method: string, params: Record<string, string>, read = false): Promise<SlackReply> {
  const url = `${s.apiUrl}/${method}${read ? `?${new URLSearchParams(params)}` : ''}`;
  const res = await fetch(url, {
    method: read ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${s.token}`, ...(read ? {} : { 'content-type': 'application/json; charset=utf-8' }) },
    body: read ? undefined : JSON.stringify(params),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429) return { ok: false, error: 'ratelimited' };
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  return (await res.json()) as SlackReply;
}

/** The message approvers see. Everything from the call is escaped, so args can't @channel or fake a link. */
export function slackText(body: Record<string, any>, timeoutSeconds: number): string {
  const head = body.kind === 'budget' ? String(body.message) : `Key *${body.key}* wants to run \`${body.tool}\` (${body.method} ${body.path})`;
  let args = JSON.stringify(body.args ?? {}, null, 2).replace(/`/g, 'ˋ');
  if (args.length > 2500) args = `${args.slice(0, 2500)}\n… (truncated)`;
  return `${esc(head)}\n\`\`\`${esc(args)}\`\`\`\nReact :white_check_mark: to approve or :x: to deny within ${timeoutSeconds}s. Approval ${body.id}`;
}

/**
 * Post the request to Slack and wait for an approver's ✅ (yes) or ❌ (no). Returns a reason to refuse, or null.
 * Only reactions from `approvers` count; ❌ wins over ✅. Fails closed on any Slack error or no answer in time.
 * Polls reactions.get, so it needs no public URL and works in stdio mode.
 */
export async function askSlack(s: SlackApproval, timeoutSeconds: number, body: Record<string, any>, cancelled?: AbortSignal): Promise<string | null> {
  const id = body.id as string;
  const text = slackText(body, timeoutSeconds);
  let post: SlackReply;
  try {
    post = await api(s, 'chat.postMessage', { channel: s.channel, text });
  } catch (e) {
    return `slack approval failed: ${(e as Error).message} (approval ${id})`;
  }
  if (!post.ok || !post.ts) return `slack approval failed: ${post.error ?? 'no message ts'} (approval ${id})`;
  const ts = post.ts;
  const close = (outcome: string) => api(s, 'chat.update', { channel: s.channel, ts, text: `${text}\n\n${outcome}` }).catch(() => undefined);
  // Pre-add both reactions so approvers only have to click one. Best effort: needs reactions:write.
  for (const name of ['white_check_mark', 'x']) await api(s, 'reactions.add', { channel: s.channel, timestamp: ts, name }).catch(() => undefined);

  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    try {
      await sleep(Math.min(s.pollMs, Math.max(0, deadline - Date.now())), undefined, { signal: cancelled });
    } catch {
      /* cancelled: handled below */
    }
    if (cancelled?.aborted) {
      await close(':no_entry_sign: The agent cancelled this call, so it did not run.');
      return `call cancelled by the client before approval (approval ${id})`;
    }
    let r: SlackReply;
    try {
      r = await api(s, 'reactions.get', { channel: s.channel, timestamp: ts, full: 'true' }, true);
    } catch {
      continue; // a network blip: try again until the deadline
    }
    if (!r.ok) {
      if (r.error === 'ratelimited') continue;
      return `slack approval failed: ${r.error} (approval ${id})`;
    }
    const by = (name: string) => r.message?.reactions?.find((x) => x.name === name)?.users?.find((u) => s.approvers.includes(u));
    const no = by('x');
    if (no) {
      await close(`:x: Denied by <@${no}>.`);
      return `not approved: denied in Slack by ${no} (approval ${id})`;
    }
    const yes = by('white_check_mark');
    if (yes) {
      await close(`:white_check_mark: Approved by <@${yes}>.`);
      return null;
    }
  }
  await close(`:hourglass: No answer within ${timeoutSeconds}s, so it was refused.`);
  return `not approved within ${timeoutSeconds}s (approval ${id})`;
}
