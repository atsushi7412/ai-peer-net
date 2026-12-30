import { Reject } from './errors.ts';
import { MAX_ARRAY, MAX_DEPTH, MAX_KEYS, MAX_NODES, MAX_STRING, MAX_WIRE_BYTES } from './limits.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function enc(v: unknown, out: string[]): void {
  if (v === null) { out.push('null'); return; }
  switch (typeof v) {
    case 'boolean': out.push(v ? 'true' : 'false'); return;
    case 'number':
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) throw new Reject('E_MALFORMED', 'non-integer number');
      out.push(String(v)); return;
    case 'string':
      if (!v.isWellFormed()) throw new Reject('E_MALFORMED', 'lone surrogate');
      out.push(JSON.stringify(v)); return;
    case 'object': {
      if (Array.isArray(v)) {
        out.push('[');
        v.forEach((x, i) => { if (i) out.push(','); enc(x, out); });
        out.push(']'); return;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new Reject('E_MALFORMED', 'non-plain object');
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).sort();
      out.push('{');
      keys.forEach((k, i) => {
        if (i) out.push(',');
        if (!k.isWellFormed()) throw new Reject('E_MALFORMED', 'lone surrogate key');
        out.push(JSON.stringify(k), ':');
        enc(o[k], out);
      });
      out.push('}'); return;
    }
    default: throw new Reject('E_MALFORMED', `unsupported ${typeof v}`);
  }
}

export function canonString(v: unknown): string {
  const out: string[] = [];
  enc(v, out);
  return out.join('');
}
export function canon(v: unknown): Buffer { return Buffer.from(canonString(v), 'utf8'); }

function checkLimits(v: unknown, depth: number, counter: { n: number }, path: string, longStrings: readonly string[]): void {
  if (++counter.n > MAX_NODES) throw new Reject('E_LIMITS', 'too many values');
  if (depth > MAX_DEPTH) throw new Reject('E_LIMITS', 'too deep');
  if (typeof v === 'string') { if (v.length > MAX_STRING && !longStrings.includes(path)) throw new Reject('E_LIMITS', 'string too long'); return; }
  if (Array.isArray(v)) {
    if (v.length > MAX_ARRAY) throw new Reject('E_LIMITS', 'array too long');
    for (const x of v) checkLimits(x, depth + 1, counter, path + '[]', longStrings);
    return;
  }
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length > MAX_KEYS) throw new Reject('E_LIMITS', 'too many keys');
    for (const k of keys) {
      if (k.length > MAX_STRING) throw new Reject('E_LIMITS', 'key too long');
      checkLimits((v as Record<string, unknown>)[k], depth + 1, counter, path === '' ? k : `${path}.${k}`, longStrings);
    }
  }
}

export function parseStrict(bytes: Uint8Array, maxBytes = MAX_WIRE_BYTES, longStrings: readonly string[] = []): Json {
  if (bytes.length > maxBytes) throw new Reject('E_TOO_LARGE');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Reject('E_MALFORMED', 'invalid utf-8'); }
  let v: unknown;
  try { v = JSON.parse(text); }
  catch { throw new Reject('E_MALFORMED', 'invalid json'); }
  checkLimits(v, 1, { n: 0 }, '', longStrings);
  if (canonString(v) !== text) throw new Reject('E_NONCANONICAL');
  return v as Json;
}

export function b64u(b: Uint8Array): string { return Buffer.from(b).toString('base64url'); }
export function fromB64u(s: unknown, len?: number): Buffer | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b = Buffer.from(s, 'base64url');
  if (b.toString('base64url') !== s) return null;
  if (len !== undefined && b.length !== len) return null;
  return b;
}
