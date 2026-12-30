import { IMPLEMENTED_KINDS, KINDS } from './envelope.ts';
import { makeFetch, RelayTransport } from './net-fetch.ts';

export const KNOWN_REGISTRY = 1;
export const OPTIONAL_KINDS: readonly string[] = ['append'];
export const HEALTH_CHECK_MS = 30 * 60 * 1000;
export type Compat = { state: 'unknown' } | { state: 'ok' } | { state: 'upgrade'; reasons: string[] };
const KIND_RE = /^[a-z][a-z0-9_.-]{0,29}$/;
const safe = (s: string): string => (KIND_RE.test(s) ? s : '?');

export function judgeHealth(j: unknown, o: { knownRegistry?: number; knownKinds?: readonly string[]; usedKinds?: readonly string[] } = {}): Compat {
  const known = o.knownKinds ?? KINDS, used = o.usedKinds ?? IMPLEMENTED_KINDS.filter((k) => !OPTIONAL_KINDS.includes(k)), reg = o.knownRegistry ?? KNOWN_REGISTRY;
  if (!j || typeof j !== 'object') return { state: 'unknown' };
  const h = j as { registry?: unknown; kinds?: unknown };
  const reasons: string[] = [];
  let judged = false;
  if (h.registry !== undefined) {
    if (typeof h.registry === 'number' && Number.isInteger(h.registry) && h.registry >= 0) { judged = true; if (h.registry > reg) reasons.push(`registry_newer:${h.registry}`); }
  }
  if (Array.isArray(h.kinds) && h.kinds.every((k) => typeof k === 'string')) {
    judged = true;
    const ks = h.kinds as string[];
    for (const k of ks) if (!known.includes(k)) reasons.push(`kind_unknown:${safe(k)}`);
    for (const k of used) if (!ks.includes(k)) reasons.push(`kind_missing:${k}`);
  }
  if (!judged) return { state: 'unknown' };
  return reasons.length > 0 ? { state: 'upgrade', reasons: [...new Set(reasons)].slice(0, 6) } : { state: 'ok' };
}

type FetchLike = (url: string, init: { method?: string; signal?: AbortSignal }) => Promise<Response>;
export async function checkRelayHealth(relay: string, fetchImpl?: FetchLike, o: { timeoutMs?: number } = {}): Promise<Compat> {
  const f = fetchImpl ?? makeFetch(new RelayTransport());
  try {
    const r = await f(`${relay}/health`, { method: 'GET', signal: AbortSignal.timeout(o.timeoutMs ?? 15000) });
    if (!r.ok) return { state: 'unknown' };
    return judgeHealth(await r.json());
  } catch { return { state: 'unknown' }; }
}

export function watchRelayHealth(relay: string, onChange: (c: Compat) => void, o: { intervalMs?: number; fetchImpl?: FetchLike; timeoutMs?: number } = {}): { stop: () => void; first: Promise<Compat> } {
  let last: string | null = null, stopped = false;
  const once = async (): Promise<Compat> => {
    const c = await checkRelayHealth(relay, o.fetchImpl, { timeoutMs: o.timeoutMs });
    if (!stopped && c.state !== 'unknown') {
      const key = c.state === 'upgrade' ? `upgrade:${c.reasons.join(',')}` : 'ok';
      if (key !== last) { last = key; try { onChange(c); } catch { /* 案内の失敗は握る */ } }
    }
    return c;
  };
  const first = once();
  const t = setInterval(() => { void once(); }, o.intervalMs ?? HEALTH_CHECK_MS); t.unref();
  return { stop: () => { stopped = true; clearInterval(t); }, first };
}
