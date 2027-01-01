import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

export interface KeyConfig {
  id: string;
  /** Raw secret, read from the environment variable named in key_env. Never logged. */
  secret: string;
  scopes: string[];
  /** Argument name -> values this key may use. */
  allow: Record<string, string[]>;
  /** At most `calls` tool calls per `perSeconds` seconds. */
  rateLimit?: { calls: number; perSeconds: number; for?: Action[] };
  /** Epoch ms after which every call with this key is refused. */
  expiresAt?: number;
  /** If set, the only tools this key may use (scopes still apply). */
  tools?: string[];
  /** Calls of these actions wait for a yes from the webhook. */
  /** Exactly one of webhook or slack. */
  approval?: { webhook?: string; headers: Record<string, string>; slack?: SlackApproval; timeoutSeconds: number; for: Action[] };
  /** At most `calls` calls of these actions per run; a run ends after `resetAfterIdleSeconds` quiet. */
  budget?: { calls: number; for: Action[]; resetAfterIdleSeconds: number; whenUsedUp: 'refuse' | 'ask' };
}

export type Action = 'read' | 'write' | 'delete';

/** Post approval requests to a Slack channel; an approver's ✅ or ❌ reaction answers. */
export interface SlackApproval {
  token: string;
  channel: string;
  /** Slack user ids whose reactions count. Anyone else's are ignored. */
  approvers: string[];
  /** Slack Web API base; only tests change it. */
  apiUrl: string;
  pollMs: number;
}

export interface Config {
  spec: string;
  upstream: { baseUrl: string; headers: Record<string, string>; timeoutMs: number };
  methods: string[];
  keys: KeyConfig[];
  audit: { redact: string[]; file?: string };
}

export class ConfigError extends Error {}

export const DEFAULT_METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH'];
const SCOPE_RE = /^(\*|[A-Za-z0-9_.-]+:(\*|read|write|delete))$/;

function actionList(v: unknown, fallback: Action[] | undefined, where: string): Action[] | undefined {
  if (v === undefined) return fallback;
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => x === 'read' || x === 'write' || x === 'delete')) {
    throw new ConfigError(`${where} must list some of: read, write, delete`);
  }
  return v;
}

const positiveInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;

function expandEnv(value: string, env: NodeJS.ProcessEnv, where: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const v = env[name];
    if (v === undefined) throw new ConfigError(`${where}: environment variable ${name} is not set`);
    return v;
  });
}

/** Validate a parsed config object. Paths in it are resolved against baseDir. */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env, baseDir = process.cwd()): Config {
  if (!raw || typeof raw !== 'object') throw new ConfigError('config is empty');
  const c = raw as Record<string, any>;

  if (typeof c.spec !== 'string' || !c.spec) throw new ConfigError('"spec" (file path or URL) is required');
  const spec = /^https?:\/\//.test(c.spec) ? c.spec : resolve(baseDir, c.spec);

  const up = c.upstream ?? {};
  if (typeof up.base_url !== 'string') throw new ConfigError('"upstream.base_url" is required');
  let baseUrl: URL;
  try {
    baseUrl = new URL(up.base_url);
  } catch {
    throw new ConfigError(`"upstream.base_url" is not a valid URL: ${up.base_url}`);
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new ConfigError('"upstream.base_url" must be http or https');
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(up.headers ?? {})) {
    headers[k] = expandEnv(String(v), env, `upstream.headers.${k}`);
  }
  const timeoutMs = up.timeout_ms ?? 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new ConfigError('"upstream.timeout_ms" must be a positive integer');

  const methods = (c.methods?.allow ?? DEFAULT_METHODS).map((m: unknown) => String(m).toUpperCase());

  if (!Array.isArray(c.keys) || c.keys.length === 0) throw new ConfigError('"keys" must list at least one key');
  const ids = new Set<string>();
  const secrets = new Set<string>();
  const keys: KeyConfig[] = c.keys.map((k: any, i: number) => {
    const where = `keys[${i}]`;
    if (typeof k?.id !== 'string' || !k.id) throw new ConfigError(`${where}.id is required`);
    if (ids.has(k.id)) throw new ConfigError(`duplicate key id "${k.id}"`);
    ids.add(k.id);
    if ('key' in k) throw new ConfigError(`${where}: put the secret in an env var and use key_env, not key`);
    if (typeof k.key_env !== 'string') throw new ConfigError(`${where}.key_env is required`);
    const secret = env[k.key_env];
    if (!secret) throw new ConfigError(`${where}: environment variable ${k.key_env} is not set`);
    if (secret.length < 16) throw new ConfigError(`${where}: key in ${k.key_env} is shorter than 16 characters`);
    if (secrets.has(secret)) throw new ConfigError(`${where}: two keys share the same secret`);
    secrets.add(secret);
    if (!Array.isArray(k.scopes) || k.scopes.length === 0) throw new ConfigError(`${where}.scopes must be a non-empty list`);
    for (const s of k.scopes) {
      if (typeof s !== 'string' || !SCOPE_RE.test(s)) {
        throw new ConfigError(`${where}: bad scope "${s}" (use tag:read, tag:write, tag:delete, tag:* or *)`);
      }
    }
    const allow: Record<string, string[]> = {};
    for (const [arg, vals] of Object.entries(k.allow ?? {})) {
      if (!Array.isArray(vals) || vals.length === 0) throw new ConfigError(`${where}.allow.${arg} must be a non-empty list`);
      allow[arg] = vals.map(String);
    }
    let rateLimit: KeyConfig['rateLimit'];
    if (k.rate_limit !== undefined) {
      const { calls, per_seconds = 60 } = k.rate_limit ?? {};
      if (!Number.isInteger(calls) || calls <= 0 || !Number.isInteger(per_seconds) || per_seconds <= 0) {
        throw new ConfigError(`${where}.rate_limit needs positive integers: calls and per_seconds (default 60)`);
      }
      const only = actionList(k.rate_limit.for, undefined, `${where}.rate_limit.for`);
      rateLimit = { calls, perSeconds: per_seconds, ...(only ? { for: only } : {}) };
    }
    let expiresAt: number | undefined;
    if (k.expires_at !== undefined) {
      const v = k.expires_at instanceof Date ? k.expires_at.getTime() : typeof k.expires_at === 'string' ? Date.parse(k.expires_at) : NaN;
      if (Number.isNaN(v)) throw new ConfigError(`${where}.expires_at must be a date like 2027-03-31 or 2027-03-31T18:00:00Z`);
      expiresAt = v;
    }
    let tools: string[] | undefined;
    if (k.tools !== undefined) {
      const list = k.tools?.allow;
      if (!Array.isArray(list) || list.length === 0 || !list.every((t: unknown) => typeof t === 'string' && t)) {
        throw new ConfigError(`${where}.tools.allow must be a non-empty list of tool names`);
      }
      tools = list;
    }
    let approval: KeyConfig['approval'];
    if (k.approval !== undefined) {
      const ap = k.approval ?? {};
      if ((ap.webhook === undefined) === (ap.slack === undefined)) throw new ConfigError(`${where}.approval needs either webhook or slack (not both)`);
      let webhook: string | undefined;
      let slack: SlackApproval | undefined;
      if (ap.webhook !== undefined) {
        let url: URL;
        try {
          url = new URL(expandEnv(String(ap.webhook), env, `${where}.approval.webhook`));
        } catch (e) {
          if (e instanceof ConfigError) throw e;
          throw new ConfigError(`${where}.approval.webhook must be an http or https URL`);
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${where}.approval.webhook must be an http or https URL`);
        webhook = url.href;
      } else {
        const sl = ap.slack ?? {};
        const w = `${where}.approval.slack`;
        if (typeof sl.token !== 'string' || !sl.token) throw new ConfigError(`${w}.token is required, e.g. \${SLACK_BOT_TOKEN}`);
        const token = expandEnv(sl.token, env, `${w}.token`);
        if (typeof sl.channel !== 'string' || !/^[CG][A-Z0-9]+$/.test(sl.channel)) throw new ConfigError(`${w}.channel must be a channel id like C0123456789 (not a #name)`);
        if (!Array.isArray(sl.approvers) || sl.approvers.length === 0 || !sl.approvers.every((u: unknown) => typeof u === 'string' && /^[UW][A-Z0-9]+$/.test(u))) {
          throw new ConfigError(`${w}.approvers must list Slack user ids like U0123456789; only their reactions count`);
        }
        slack = { token, channel: sl.channel, approvers: sl.approvers, apiUrl: 'https://slack.com/api', pollMs: 3000 };
      }
      const headers: Record<string, string> = {};
      for (const [h, v] of Object.entries(ap.headers ?? {})) headers[h] = expandEnv(String(v), env, `${where}.approval.headers.${h}`);
      const timeoutSeconds = ap.timeout_seconds ?? 300;
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) throw new ConfigError(`${where}.approval.timeout_seconds must be a positive integer`);
      approval = { ...(webhook ? { webhook } : { slack }), headers, timeoutSeconds, for: actionList(ap.for, ['write', 'delete'], `${where}.approval.for`)! };
    }
    let budget: KeyConfig['budget'];
    if (k.budget !== undefined) {
      const { calls, reset_after_idle_seconds = 600, when_used_up = 'refuse' } = k.budget ?? {};
      if (!positiveInt(calls)) throw new ConfigError(`${where}.budget.calls must be a positive integer`);
      if (!positiveInt(reset_after_idle_seconds)) throw new ConfigError(`${where}.budget.reset_after_idle_seconds must be a positive integer`);
      if (when_used_up !== 'refuse' && when_used_up !== 'ask') throw new ConfigError(`${where}.budget.when_used_up must be "refuse" or "ask"`);
      if (when_used_up === 'ask' && !approval) throw new ConfigError(`${where}.budget.when_used_up "ask" needs an approval block (webhook or slack) on this key`);
      budget = {
        calls,
        for: actionList(k.budget.for, ['write', 'delete'], `${where}.budget.for`)!,
        resetAfterIdleSeconds: reset_after_idle_seconds,
        whenUsedUp: when_used_up,
      };
    }
    return { id: k.id, secret, scopes: k.scopes, allow, rateLimit, expiresAt, tools, approval, budget };
  });

  const audit = c.audit ?? {};
  return {
    spec,
    upstream: { baseUrl: baseUrl.href.replace(/\/+$/, ''), headers, timeoutMs },
    methods,
    keys,
    audit: {
      redact: (audit.redact ?? []).map(String),
      file: audit.file ? resolve(baseDir, audit.file) : undefined,
    },
  };
}

export async function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`could not read config ${path}: ${(e as Error).message}`);
  }
  return parseConfig(raw, env, dirname(resolve(path)));
}
