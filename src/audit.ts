import { appendFileSync } from 'node:fs';

const SECRET_NAME = /pass(word)?|secret|token|api[-_]?key|auth|cookie|credential|session|private/i;

/** Deep-copy a value, replacing anything under a secret-looking field name with "[REDACTED]". */
export function redact(value: unknown, extra: string[] = []): unknown {
  const extraLower = extra.map((e) => e.toLowerCase());
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(v)) {
      out[k] = SECRET_NAME.test(k) || extraLower.includes(k.toLowerCase()) ? '[REDACTED]' : walk(inner);
    }
    return out;
  };
  return walk(value);
}

export interface AuditEvent {
  event: 'tool_call' | 'auth_failed';
  key?: string;
  tool?: string;
  args?: unknown;
  outcome?: 'ok' | 'denied' | 'upstream_error' | 'error';
  status?: number;
  reason?: string;
  ms?: number;
  remote?: string;
}

export type AuditSink = (e: AuditEvent) => void;

/**
 * JSON lines, one per event. Goes to stderr by default: in stdio mode stdout carries
 * the MCP protocol, so writing audit lines there would corrupt it.
 */
export function makeAuditSink(file?: string, write: (line: string) => void = (l) => process.stderr.write(l)): AuditSink {
  return (e) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...e }) + '\n';
    if (file) appendFileSync(file, line);
    else write(line);
  };
}
