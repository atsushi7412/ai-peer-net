import { parseStrict } from './canon.ts';
import { Reject } from './errors.ts';
import type { Body } from './envelope.ts';
import { FORBIDDEN_BODY_KEYS, MAX_BODY_BYTES } from './limits.ts';

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function hasForbiddenKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasForbiddenKey);
  if (isObj(v)) return Object.keys(v).some((k) => FORBIDDEN_BODY_KEYS.includes(k) || hasForbiddenKey(v[k]));
  return false;
}

export function parseBody(plain: Uint8Array): Body {
  if (plain.length > MAX_BODY_BYTES) throw new Reject('E_TOO_LARGE', 'body');
  try {
    const b = parseStrict(plain, MAX_BODY_BYTES) as unknown;
    if (!isObj(b) || Object.keys(b).sort().join() !== 'bind,in_reply_to,payload') throw new Error('shape');
    const bind = b.bind;
    if (!isObj(bind) || Object.keys(bind).sort().join() !== 'from,h_hash,to,to_enc') throw new Error('bind');
    for (const k of ['from', 'to', 'to_enc', 'h_hash']) if (typeof bind[k] !== 'string') throw new Error('bind type');
    if (b.in_reply_to !== null && typeof b.in_reply_to !== 'string') throw new Error('in_reply_to');
    if (!isObj(b.payload)) throw new Error('payload');
    if (hasForbiddenKey(b)) throw new Error('forbidden key');
    return b as unknown as Body;
  } catch (e) {
    if (e instanceof Reject && e.code === 'E_LIMITS') throw e;
    throw new Reject('E_BODY_SCHEMA');
  }
}
