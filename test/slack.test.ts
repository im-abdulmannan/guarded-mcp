import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { checkReport } from '../src/check.ts';
import { connect, ENV, makeConfig, mockUpstream, ops, rawConfig } from './helpers.ts';

const BOSS = 'U0BOSS';
let up: Awaited<ReturnType<typeof mockUpstream>>;
before(async () => (up = await mockUpstream()));
after(() => up.close());

/** A fake Slack Web API. `reactions` is what reactions.get returns, as a function of how many polls so far. */
async function mockSlack(reactions: (poll: number) => { name: string; users: string[] }[], post: Record<string, unknown> = { ok: true, ts: '1700.0001' }) {
  let polls = 0;
  const slack = await mockUpstream((r) => {
    if (r.url.startsWith('/chat.postMessage')) return { body: JSON.stringify(post) };
    if (r.url.startsWith('/reactions.get')) return { body: JSON.stringify({ ok: true, message: { reactions: reactions(++polls) } }) };
    return { body: '{"ok":true}' };
  });
  const calls = (m: string) => slack.seen.filter((s) => s.url.startsWith(`/${m}`));
  return { ...slack, calls };
}

async function clerkWithSlack(slackUrl: string, timeoutSeconds = 2) {
  const config = makeConfig(up.url);
  config.keys.find((k) => k.id === 'clerk')!.approval = {
    slack: { token: 'xoxb-test', channel: 'C0APPROVE', approvers: [BOSS], apiUrl: slackUrl, pollMs: 20 },
    headers: {},
    timeoutSeconds,
    for: ['write'],
  };
  return connect(config, 'clerk');
}

test('slack config: token from env, ids checked, exactly one of webhook or slack', () => {
  const key = (approval: unknown) => rawConfig('http://127.0.0.1:9', { keys: [{ id: 'a', key_env: 'READER_KEY', scopes: ['*'], approval }] });
  const parse = (approval: unknown) => parseConfig(key(approval), { ...ENV, SLACK_BOT_TOKEN: 'xoxb-123' }, '/tmp');
  const slack = { token: '${SLACK_BOT_TOKEN}', channel: 'C0123', approvers: ['U0123'] };
  assert.deepEqual(parse({ slack }).keys[0].approval, {
    slack: { token: 'xoxb-123', channel: 'C0123', approvers: ['U0123'], apiUrl: 'https://slack.com/api', pollMs: 3000 },
    headers: {},
    timeoutSeconds: 300,
    for: ['write', 'delete'],
  });
  for (const [bad, re] of [
    [{ slack, webhook: 'https://x.test' }, /either webhook or slack/],
    [{ slack: { ...slack, channel: '#approvals' } }, /channel id/],
    [{ slack: { ...slack, approvers: [] } }, /approvers/],
    [{ slack: { ...slack, approvers: ['@boss'] } }, /approvers/],
    [{ slack: { ...slack, token: '${NOPE_UNSET}' } }, /NOPE_UNSET is not set/],
    [{ slack: { channel: 'C0123', approvers: ['U0123'] } }, /token is required/],
  ] as const) {
    assert.throws(() => parse(bad), re, JSON.stringify(bad));
  }
});

test('slack: an approver\'s ✅ lets the write through; the message is escaped and updated', async () => {
  const slack = await mockSlack((poll) => (poll < 3 ? [] : [{ name: 'white_check_mark', users: [BOSS] }]));
  try {
    const c = await clerkWithSlack(slack.url);
    const before = up.seen.length;
    const r = await c.call('addBook', { branchId: 3, body: { title: '<!channel> hi', token: 's3cret' } });
    await c.close();
    assert.ok(!r.isError, r.text);
    assert.equal(up.seen.length, before + 1);

    const [post] = slack.calls('chat.postMessage');
    assert.equal(post.headers.authorization, 'Bearer xoxb-test');
    const sent = JSON.parse(post.body);
    assert.equal(sent.channel, 'C0APPROVE');
    assert.match(sent.text, /Key \*clerk\* wants to run `addBook` \(POST \/branches\/\{branchId\}\/books\)/);
    assert.match(sent.text, /&lt;!channel&gt; hi/);
    assert.doesNotMatch(sent.text, /<!channel>|s3cret/);
    assert.deepEqual(slack.calls('reactions.add').map((x) => JSON.parse(x.body).name), ['white_check_mark', 'x']);
    assert.match(slack.calls('reactions.get')[0].url, /channel=C0APPROVE&timestamp=1700.0001/);
    assert.match(JSON.parse(slack.calls('chat.update')[0].body).text, /Approved by <@U0BOSS>/);
  } finally {
    await slack.close();
  }
});

test('slack: reactions from non-approvers are ignored, and an approver\'s ❌ denies', async () => {
  const slack = await mockSlack((poll) =>
    poll < 3 ? [{ name: 'white_check_mark', users: ['U0BOT', 'U0RANDOM'] }] : [{ name: 'white_check_mark', users: ['U0RANDOM'] }, { name: 'x', users: [BOSS] }],
  );
  try {
    const c = await clerkWithSlack(slack.url);
    const before = up.seen.length;
    const r = await c.call('addBook', { branchId: 3, body: { title: 'x' } });
    await c.close();
    assert.match(r.text, /^Denied: not approved: denied in Slack by U0BOSS \(approval [0-9a-f-]{36}\)/);
    assert.equal(up.seen.length, before);
    assert.ok(slack.calls('reactions.get').length >= 3, 'kept waiting past the non-approver ✅');
    assert.match(JSON.parse(slack.calls('chat.update')[0].body).text, /Denied by <@U0BOSS>/);
  } finally {
    await slack.close();
  }
});

test('slack: no answer in time, or a Slack error, refuses the call', async () => {
  const quiet = await mockSlack(() => []);
  try {
    const c = await clerkWithSlack(quiet.url, 1);
    const r = await c.call('addBook', { branchId: 3, body: { title: 'x' } });
    await c.close();
    assert.match(r.text, /^Denied: not approved within 1s/);
    assert.match(JSON.parse(quiet.calls('chat.update')[0].body).text, /No answer within 1s/);
  } finally {
    await quiet.close();
  }
  const broken = await mockSlack(() => [], { ok: false, error: 'channel_not_found' });
  try {
    const c = await clerkWithSlack(broken.url);
    const before = up.seen.length;
    const r = await c.call('addBook', { branchId: 3, body: { title: 'x' } });
    await c.close();
    assert.match(r.text, /^Denied: slack approval failed: channel_not_found/);
    assert.equal(up.seen.length, before);
  } finally {
    await broken.close();
  }
});

test('slack: --check shows the channel', () => {
  const config = makeConfig();
  config.keys[1].approval = { slack: { token: 't', channel: 'C0APPROVE', approvers: [BOSS], apiUrl: 'x', pollMs: 1 }, headers: {}, timeoutSeconds: 60, for: ['write'] };
  assert.match(checkReport(config, ops, 'clerk'), /approval: write calls wait for Slack C0APPROVE \(60s\)/);
});
