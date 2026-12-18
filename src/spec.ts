import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';

export type ParamIn = 'path' | 'query' | 'header';

export interface Operation {
  name: string;
  method: string;
  path: string;
  tag: string;
  description: string;
  params: { name: string; in: ParamIn; required: boolean }[];
  hasBody: boolean;
  bodyRequired: boolean;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export class SpecError extends Error {}

/** Read an OpenAPI 3 document from a file path or http(s) URL. JSON or YAML. */
export async function loadSpecSource(source: string): Promise<unknown> {
  let text: string;
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new SpecError(`could not fetch spec ${source}: HTTP ${res.status}`);
    text = await res.text();
  } else {
    text = await readFile(source, 'utf8');
  }
  try {
    return parseYaml(text);
  } catch (e) {
    throw new SpecError(`spec is not valid JSON or YAML: ${(e as Error).message}`);
  }
}

/** Resolve local "#/..." refs. External refs are refused. Cycles become an empty schema. */
function deref(node: unknown, root: unknown, seen: string[] = []): unknown {
  if (Array.isArray(node)) return node.map((n) => deref(n, root, seen));
  if (!node || typeof node !== 'object') return node;
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string') {
    const ref = obj.$ref;
    if (!ref.startsWith('#/')) throw new SpecError(`external $ref not supported: ${ref}`);
    if (seen.includes(ref)) return { description: `(recursive ${ref})` };
    let target: unknown = root;
    for (const raw of ref.slice(2).split('/')) {
      const part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
      target = (target as Record<string, unknown> | undefined)?.[part];
      if (target === undefined) throw new SpecError(`unresolved $ref: ${ref}`);
    }
    return deref(target, root, [...seen, ref]);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = deref(v, root, seen);
  return out;
}

function toolName(op: Record<string, unknown>, method: string, path: string): string {
  const raw = typeof op.operationId === 'string' && op.operationId ? op.operationId : `${method}_${path}`;
  const name = raw.replace(/[^a-zA-Z0-9-]+/g, '_').replace(/^_+|_+$/g, '');
  if (name.length <= 64) return name;
  // Long names that share a 64-char prefix would collide, so end with a hash of the full name.
  return `${name.slice(0, 55)}_${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

/** Turn an OpenAPI 3 document into one Operation per path+method. */
export function buildOperations(doc: unknown, warn: (msg: string) => void = () => {}): Operation[] {
  if (!doc || typeof doc !== 'object') throw new SpecError('spec is empty or not an object');
  const d = doc as Record<string, unknown>;
  if (typeof d.openapi !== 'string' || !d.openapi.startsWith('3.')) {
    throw new SpecError('only OpenAPI 3.x specs are supported (missing or wrong "openapi" field)');
  }
  if (!d.paths || typeof d.paths !== 'object') throw new SpecError('spec has no "paths" object');

  const ops: Operation[] = [];
  const names = new Set<string>();
  for (const [path, rawItem] of Object.entries(d.paths as Record<string, unknown>)) {
    const item = deref(rawItem, doc) as Record<string, unknown>;
    if (!item || typeof item !== 'object') continue;
    const shared = (item.parameters as unknown[]) ?? [];
    for (const method of METHODS) {
      const op = item[method] as Record<string, unknown> | undefined;
      if (!op) continue;
      const name = toolName(op, method, path);
      if (names.has(name)) throw new SpecError(`duplicate tool name "${name}" (check operationIds)`);

      // Operation-level params override path-level ones with the same name+in.
      const byKey = new Map<string, Record<string, unknown>>();
      for (const p of [...shared, ...((op.parameters as unknown[]) ?? [])] as Record<string, unknown>[]) {
        byKey.set(`${p.in}:${p.name}`, p);
      }
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      const params: Operation['params'] = [];
      let skip = false;
      for (const p of byKey.values()) {
        if (p.in === 'cookie') continue;
        if (p.in !== 'path' && p.in !== 'query' && p.in !== 'header') continue;
        const pname = String(p.name);
        if (pname === 'body' || pname in properties) {
          warn(`skipping ${method.toUpperCase()} ${path}: parameter name "${pname}" is ambiguous`);
          skip = true;
          break;
        }
        const isReq = p.in === 'path' || p.required === true;
        properties[pname] = { ...((p.schema as object) ?? { type: 'string' }), ...(p.description ? { description: p.description } : {}) };
        if (isReq) required.push(pname);
        params.push({ name: pname, in: p.in, required: isReq });
      }
      if (skip) continue;

      let hasBody = false;
      let bodyRequired = false;
      const rb = op.requestBody as Record<string, unknown> | undefined;
      if (rb) {
        const json = (rb.content as Record<string, { schema?: unknown }> | undefined)?.['application/json'];
        if (!json) {
          warn(`skipping ${method.toUpperCase()} ${path}: only application/json request bodies are supported`);
          continue;
        }
        hasBody = true;
        bodyRequired = rb.required === true;
        properties.body = json.schema ?? {};
        if (bodyRequired) required.push('body');
      }

      const tags = op.tags as string[] | undefined;
      names.add(name);
      ops.push({
        name,
        method: method.toUpperCase(),
        path,
        tag: tags?.[0] ?? 'default',
        description: [op.summary, op.description].filter(Boolean).join('\n\n') || `${method.toUpperCase()} ${path}`,
        params,
        hasBody,
        bodyRequired,
        inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
      });
    }
  }
  if (ops.length === 0) throw new SpecError('spec produced no operations');
  return ops;
}
