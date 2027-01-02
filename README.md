# guarded-mcp

Expose any OpenAPI to AI agents, with scoped keys, allow-lists and no surprise DELETEs.

`guarded-mcp` reads an OpenAPI 3 spec and serves each operation as an [MCP](https://modelcontextprotocol.io) tool. In front of every tool sits a small policy layer: API keys with `tag:action` scopes, per-key allow-lists for argument values, a method policy with DELETE off by default, and a JSON-lines audit log with secrets redacted.

<!-- Demo GIF goes here: Claude Desktop with the reader key vs the admin key. -->

## Demo

Two keys against the public [Swagger Petstore](https://petstore3.swagger.io), from `npm run demo` (output trimmed):

```
=== reader key: 5 tools ===
findPetsByStatus, findPetsByTags, getPetById, getInventory, getOrderById
ok      findPetsByStatus({"status":"available"}) -> [ { "id": ..., "status": "available" }, ...
REFUSED findPetsByStatus({"status":"sold"}) -> Denied: value "sold" for "status" is not in this key's allow-list
REFUSED addPet({"body":{"name":"Rex","photoUrls":[]}}) -> Denied: key "reader" lacks scope pet:write
REFUSED deletePet({"petId":1}) -> Denied: method DELETE is disabled by config

=== admin key: 15 tools ===
updatePet, addPet, findPetsByStatus, ..., getUserByName, updateUser
ok      loginUser({"username":"demo","password":"not-a-real-password"}) -> Logged in user session: ...
REFUSED deletePet({"petId":1}) -> Denied: method DELETE is disabled by config
```

And the audit line for that login, on stderr:

```json
{"ts":"...","event":"tool_call","key":"admin","tool":"loginUser","args":{"username":"demo","password":"[REDACTED]"},"outcome":"ok","status":200,"ms":269}
```

## Quick start (Petstore, about a minute)

Needs Node 22.18 or newer (the demo script runs TypeScript directly; the built server runs on Node 20+).

```bash
git clone https://github.com/im-abdulmannan/guarded-mcp && cd guarded-mcp
npm install
npm run demo
```

To use it from Claude Desktop (or any MCP client that launches stdio servers), build once with `npm run build` and add:

```json
{
  "mcpServers": {
    "petstore": {
      "command": "node",
      "args": ["/path/to/guarded-mcp/dist/cli.js", "--config", "/path/to/guarded-mcp/examples/petstore/guarded.config.yaml"],
      "env": {
        "PETSTORE_READER_KEY": "demo-reader-key-0001",
        "PETSTORE_ADMIN_KEY": "demo-admin-key-00001",
        "GUARDED_API_KEY": "demo-reader-key-0001"
      }
    }
  }
}
```

Switch `GUARDED_API_KEY` to the admin value and restart the client to see the larger tool list.

Over HTTP instead, one server for many agents, each sending its own key:

```bash
export PETSTORE_READER_KEY=demo-reader-key-0001 PETSTORE_ADMIN_KEY=demo-admin-key-00001
node dist/cli.js --config examples/petstore/guarded.config.yaml --http --port 3000
# clients POST to http://127.0.0.1:3000/mcp with "Authorization: Bearer <key>"
```

With Docker:

```bash
docker build -t guarded-mcp .
docker run --rm -p 3000:3000 -v "$PWD/examples/petstore:/config:ro" \
  -e PETSTORE_READER_KEY=demo-reader-key-0001 -e PETSTORE_ADMIN_KEY=demo-admin-key-00001 guarded-mcp
```

## CLI

Install from npm, or run it without installing:

```bash
npx guarded-mcp --config guarded.config.yaml
npm install -g guarded-mcp
```

```
guarded-mcp --config guarded.config.yaml            stdio; key from $GUARDED_API_KEY
guarded-mcp --config guarded.config.yaml --http     streamable HTTP on POST /mcp
guarded-mcp --config guarded.config.yaml --check    show what each key can do, then exit
guarded-mcp --config guarded.config.yaml --usage    show what each key actually used, then exit

  -c, --config <file>   config file (default: guarded.config.yaml)
      --http            serve streamable HTTP instead of stdio
      --host <host>     HTTP bind address (default: 127.0.0.1)
  -p, --port <port>     HTTP port (default: 3000)
      --check           list each key's tools and rules; needs no secrets
      --usage           per key: tools called in the audit log, and a tighter tool list
      --days <n>        with --usage, how far back to look (default: 30)
      --audit <file>    with --usage, the audit log to read (default: audit.file)
      --key <id>        with --check or --usage, only this key
```

## Config reference

```yaml
# OpenAPI 3.x spec, JSON or YAML. A path (relative to this file) or an http(s) URL.
spec: ./openapi.yaml

upstream:
  base_url: https://api.example.com/v1      # required; tool paths are appended to this
  headers:                                  # sent on every upstream request; callers can't override them
    Authorization: Bearer ${UPSTREAM_TOKEN} # ${VAR} is read from the environment at startup
  timeout_ms: 10000                         # default 10000

methods:
  allow: [GET, HEAD, OPTIONS, POST, PUT, PATCH]   # this is the default; add DELETE to enable it

keys:
  - id: support-bot                 # shows up in the audit log; the secret never does
    key_env: SUPPORT_BOT_KEY        # env var holding the secret (16+ chars). Inline secrets are refused.
    scopes: ["orders:read", "customers:read"]
    allow:                          # optional: argument name -> values this key may use
      storeId: [3, 7]
    rate_limit:                     # optional: at most 30 calls per 60 seconds for this key
      calls: 30
      per_seconds: 60               # default 60
      for: [write, delete]          # optional: count only these actions (default: all calls)
    expires_at: 2027-03-31          # optional: refused from this date on (UTC), or give a full time like 2027-03-31T18:00:00Z
    tools:                          # optional: only these tools, on top of scopes
      allow: [getOrder, listOrders, getCustomer]
    approval:                       # optional: these calls wait for a yes from your webhook, or from Slack (below)
      webhook: https://approvals.example.com/guarded-mcp
      headers:                      # sent with each approval request, so your webhook can check the caller
        Authorization: Bearer ${APPROVAL_TOKEN}
      timeout_seconds: 300          # default 300; no answer in time means no
      for: [write, delete]          # default [write, delete]
    budget:                         # optional: at most 20 writes per run
      calls: 20
      for: [write, delete]          # default [write, delete]
      reset_after_idle_seconds: 600 # default 600; this long with no budgeted call starts a new run
      when_used_up: refuse          # default refuse; "ask" asks the approval webhook for 20 more

  - id: ops
    key_env: OPS_KEY
    scopes: ["*"]

audit:
  redact: [phone, email]            # extra field names to hide (common secret names are always hidden)
  file: ./audit.log                 # optional; default is stderr
```

**Scopes.** Each operation needs `<tag>:<action>`, where the tag is the operation's first OpenAPI tag (`default` if it has none) and the action comes from the method: GET/HEAD/OPTIONS are `read`, POST/PUT/PATCH are `write`, DELETE is `delete`. A key's scope can be exact (`orders:read`), a tag wildcard (`orders:*`) or `*`. `write` does not imply `read`.

**Allow-lists.** For each listed name, a call is refused if a path, query or header argument, or a top-level field of the JSON body, has a value outside the list. If the operation declares that parameter and the call leaves it out, the call is refused too, so "list everything" can't slip past a store restriction. Values compare as strings, so `3` and `"3"` match.

**Rate limits.** Optional, per key, over a sliding window. Only calls that pass the scope and allow-list checks count, since those are the ones that reach your API. A call over the limit is refused with how long to wait, and logged as `denied`. With `for`, only those actions count: `for: [write, delete]` slows down writes and leaves reads free. Counts live in memory: they reset on restart, and each process or replica counts on its own.

**Expiry.** Optional, per key. From `expires_at` on, the key sees no tools and every call is refused with `key "<id>" expired at <time>`, logged as `denied`. A plain date means midnight UTC at the start of that day. Use it for agents you might forget about: the key stops working without anyone having to remember to remove it.

**Tool lists.** Optional, per key. With `tools.allow`, the key may use only the named tools, and each still needs its scope. Other tools are hidden from `tools/list` and refused at `tools/call`. Use it where an allow-list can't reach: operations that don't take the restricted parameter at all, such as GitHub's `issues_list`, which has no `owner` or `repo`. A name that isn't in the spec stops startup, so a typo can't quietly hide a tool.

**Approval.** Optional, per key. Once a call has passed every other check, guarded-mcp asks a person and waits. It asks either your own webhook or a Slack channel.

With a webhook, guarded-mcp POSTs the call and waits for the reply:

```json
{ "id": "0b6c…", "kind": "call", "key": "support-bot", "tool": "refundOrder", "method": "POST", "path": "/orders/{orderId}/refund",
  "args": { "orderId": "1042", "body": { "amount": 20 } }, "expires_at": "2027-01-05T10:05:00.000Z" }
```

The call goes ahead only if the webhook answers HTTP 2xx with `{"approved": true}`. Anything else refuses it: `{"approved": false, "reason": "…"}`, an error status, a body that isn't JSON, or no answer within `timeout_seconds`. The agent gets `Denied: not approved…` with the approval id, and the audit log records it as `denied`. Every call gets a new id and its own answer, so a yes can't be reused for another call. Arguments are redacted the same way as in the audit log.

Your webhook decides how a human says yes: a Slack message with buttons, an email link, a page in your admin. It holds the request open until someone answers. guarded-mcp only needs the reply. Rate limits and budgets apply before approval, so a looping agent can't flood whoever approves. MCP clients have their own tool-call timeouts, which may be shorter than yours. When a client cancels a call, guarded-mcp drops the approval request and the call doesn't run, even if a yes comes later.

**Approval in Slack.** Optional. Use `slack` instead of `webhook`, and guarded-mcp posts each request to a channel and waits for a reaction. It needs no public URL or server of your own, so it works from a laptop in stdio mode too.

```yaml
    approval:
      slack:
        token: ${SLACK_BOT_TOKEN}     # bot token, xoxb-…
        channel: C0123456789          # channel id, not #name
        approvers: [U0123456789]      # Slack user ids; only their reactions count
      timeout_seconds: 300
      for: [write, delete]
```

The message shows the key, the tool and the arguments, with secrets redacted. An approver reacts ✅ to approve or ❌ to deny. ❌ wins if both are there, and reactions from anyone not in `approvers` are ignored. When the call is decided, guarded-mcp edits the message to say who approved or denied it, or that nobody answered in time. No answer, or any Slack error, means no. Budget refills (`when_used_up: ask`) are asked the same way.

Setup, once:

1. Create an app at https://api.slack.com/apps ("From scratch").
2. Under **OAuth & Permissions**, add the bot scopes `chat:write`, `reactions:read` and `reactions:write`, then install the app to your workspace. Copy the bot token (`xoxb-…`) into `SLACK_BOT_TOKEN`.
3. Invite the bot to the channel (`/invite @your-app`). Copy the channel id from the channel's details.
4. Copy each approver's member id from their Slack profile (⋮ → Copy member ID).

guarded-mcp checks for reactions every 3 seconds while a request is waiting.

**Budgets.** Optional, per key. A rate limit slows an agent down; a budget caps how much it can change in one run. After `calls` budgeted calls, the next one is refused with `budget of 20 write/delete calls used up for this run; stop and report to a person`, logged as `denied`. Reads aren't counted unless `for` lists them. Only calls that pass the scope, allow-list and rate-limit checks count. A run ends after `reset_after_idle_seconds` with no budgeted call, or on restart: an MCP client such as Claude Desktop keeps one server process across chats, so "run" means calls without a long pause, not one chat.

With `when_used_up: ask`, guarded-mcp asks the key's approval webhook instead of refusing, with `"kind": "budget"` and a `message` such as `key "support-bot" used all 20 write/delete calls in its budget for this run. Allow 20 more?`. A yes refills the budget; anything else refuses the call, just like an approval. Calls that run out at the same moment share one question. `ask` needs an `approval` block on the same key, or startup fails. Per-call approval requests carry `"kind": "call"`. Budget counts live in memory, like rate limits.

**Check.** `--check` prints what each key can actually do, then exits: its scopes, limits, the tools it sees with the rules on each, and how many are hidden and why. It needs no secrets, so you can run it in CI or before you hand a key to an agent:

```
$ guarded-mcp --config guarded.config.yaml --check --key reader
1305 operations in the spec; methods allowed: GET, POST, PATCH, PUT

key "reader"
  scopes: issues:read
  30 tools:
    read  GET  issues_list                  NOT limited by allow-list (owner, repo)
    read  GET  issues_list-for-repo         owner=im-abdulmannan, repo=guarded-mcp
    ...
  hidden: 1275 (1075 missing scope, 200 DELETE disabled)
```

A tool marked `NOT limited by allow-list` takes none of the restricted arguments, so the key can use it beyond what the allow-list suggests. Add a `tools.allow` list to drop it. Keys that can see more than 100 tools get a warning, since long tool lists crowd an agent's context.

**Usage.** `--usage` reads the audit log and shows, per key, which tools it actually called in the last 30 days (`--days` to change), how many calls were allowed or denied and why, and a `tools.allow` list of only what it used. `--check` shows what a key *can* do; `--usage` shows what it *did*, so you can cut the key down to that. It needs `audit.file` set (or `--audit <file>`) and no secrets:

```
$ guarded-mcp --config guarded.config.yaml --usage --key triage-bot
usage from 2026-12-03 to 2027-01-02 (30 days): 71 calls

key "triage-bot"
  calls: 66 (46 ok, 20 denied)
  used 8 of the 53 tools it can see:
    read   GET    issues_list-for-repo         11 calls, last 2026-12-19
    write  POST   issues_create-comment        11 calls, last 2027-01-01
    read   GET    issues_list-labels-for-repo  10 calls, last 2026-12-19
    ...
  never called: 45 tools
  denied:
    15x  value "facebook" for "owner" is not in this key's allow-list
    2x  method DELETE is disabled by config
    1x  not approved: denied in Slack by U0123456789
  to cut this key down to what it used, add under it:
    tools:
      allow:
        - issues_add-labels
        - issues_create-comment
        ...
```

A call counts as used once it reached the API (`ok`, `upstream_error` or `error`); a denied call was only tried. Check the list before you apply it: a tool the agent needs once a quarter won't show up in 30 days.

**Tools.** One per operation, named by `operationId` (or `method_path` when missing). Path, query and header parameters become top-level arguments; a JSON request body becomes `body`. Tools carry MCP `readOnlyHint` and `destructiveHint` annotations.

**Audit events.** One JSON object per line: `ts`, `event` (`tool_call` or `auth_failed`), `key`, `tool`, `args` (redacted), `outcome` (`ok`, `denied`, `upstream_error`, `error`), `status`, `reason`, `ms`. Audit goes to stderr by default because in stdio mode stdout is the MCP channel.

## Threat model

The agent holding a key is treated as untrusted: it may be confused, prompt-injected, or simply wrong. What `guarded-mcp` does about that:

**Blocks**
- Calling tools outside the key's scopes. The filter runs at `tools/list` and again at `tools/call`, so asking for a tool by name that was never listed still fails.
- DELETE (or any method you leave out of `methods.allow`), for every key, including `*`.
- Argument values outside a key's allow-list, including leaving a restricted argument out and passing arrays or objects to sneak past the check.
- Unknown arguments, missing required ones, and `.`/`..` as path values (which would otherwise let URL normalisation reach a different endpoint). Other path values are URL-encoded.
- Overriding upstream auth headers through header parameters.
- Following upstream redirects (they come back as errors), so upstream credentials aren't forwarded to another host.
- Unauthenticated HTTP requests (401, logged as `auth_failed`). Keys are compared through SHA-256 digests with a constant-time check.
- Secrets in the audit log: fields named like passwords, tokens, API keys, auth, cookies or sessions are redacted, plus any names you add.

**Does not block**
- Anything the upstream API allows within an allowed tool. If `updateOrder` is in scope, the agent can put any field in the body except the allow-listed ones. Scope your keys to the smallest useful set.
- Data leaving through responses. Whatever the upstream returns goes to the model (truncated at 100,000 characters). No output filtering.
- Abuse by volume, beyond per-key rate limits. Limits are counted in memory per process; for limits shared across replicas, or per IP, put it behind a proxy that has them.
- Prompt injection itself. It limits what an injected agent can do; it does not detect injection.
- Request body validation against the schema. The upstream is expected to validate; `guarded-mcp` checks only argument names, required fields and allow-lists.
- Stolen keys. Anyone with a key has its powers. Keys live in env vars, never in the config file, and appear in the audit log only by `id`.
- Transport security. The HTTP mode binds to `127.0.0.1` and speaks plain HTTP; put TLS in front if you expose it.

**Not supported yet**: OAuth, spend caps, non-JSON request bodies (those operations are skipped with a warning), cookie parameters, external `$ref`s.

## Design notes

1. **Policy is a pure function, checked twice.** `denyReason(config, key, operation)` decides both what `tools/list` shows and what `tools/call` runs. One function means the list and the enforcement can't drift apart, and the call check doesn't trust that the client only uses listed tools.
2. **One server per key.** Each stdio process, and each HTTP request, gets an MCP server bound to one key. There's no shared session state to leak between agents, and the HTTP mode can scale horizontally without sticky sessions.
3. **Secrets only from the environment.** The config file names env vars instead of holding keys, so it can be committed and reviewed. The loader refuses inline keys, short keys and two keys with the same secret.
4. **Fail closed.** Unknown tool, unknown argument, missing allow-listed argument, method not listed: all refused. DELETE needs an explicit opt-in.
5. **Small dependency surface.** Two runtime dependencies: the MCP SDK and a YAML parser. `$ref` resolution, URL building and redaction are a few dozen readable lines each.

## Development

```bash
npm test         # node --test, no network needed
npm run lint     # type-check source and tests
npm run build    # compile to dist/
```

## License

MIT
