import https from 'node:https';

const NATIVE_FETCH = fetch;
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export type Family = 4 | 6;
export interface TransportOptions {
  connectMs?: number;
  badMs?: number;
  families?: readonly Family[];
  ca?: string | Buffer;
  nowMs?: () => number;
}
export interface FetchInit { method?: string; body?: Uint8Array | string; headers?: Record<string, string>; signal?: AbortSignal }
type PhaseError = Error & { phase?: 'connect' | 'after'; code?: string };

export class RelayTransport {
  #o: Required<Omit<TransportOptions, 'ca'>> & { ca?: string | Buffer };
  #bad = new Map<Family, number>();
  constructor(o: TransportOptions = {}) {
    this.#o = { connectMs: o.connectMs ?? 4000, badMs: o.badMs ?? 300_000, families: o.families ?? [4, 6], ca: o.ca, nowMs: o.nowMs ?? (() => Date.now()) };
  }
  deferred(): Family[] { const n = this.#o.nowMs(); return [...this.#bad].filter(([, t]) => t > n).map(([f]) => f); }

  async fetch(url: string, init: FetchInit = {}): Promise<Response> {
    const u = new URL(url);
    const now = this.#o.nowMs();
    const late = (f: Family): number => ((this.#bad.get(f) ?? 0) > now ? 1 : 0);
    const order = [...this.#o.families].sort((a, b) => late(a) - late(b));
    let last: unknown;
    for (const f of order) {
      try {
        const r = await this.#once(u, init, f);
        this.#bad.delete(f);
        return r;
      } catch (e) {
        last = e;
        if ((e as PhaseError).phase !== 'connect' || init.signal?.aborted) throw e;
        this.#bad.set(f, this.#o.nowMs() + this.#o.badMs);
      }
    }
    throw last;
  }

  #once(u: URL, init: FetchInit, family: Family): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      let connected = false; let timer: NodeJS.Timeout | undefined;
      const body = init.body === undefined ? undefined : typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(init.body);
      const headers: Record<string, string> = { ...(init.headers ?? {}) };
      if (body) headers['Content-Length'] = String(body.length);
      const req = https.request({
        hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: init.method ?? 'GET', headers,
        family, autoSelectFamily: false, agent: false, signal: init.signal, ...(this.#o.ca ? { ca: this.#o.ca } : {}),
        rejectUnauthorized: true, minVersion: 'TLSv1.2',
      }, (res) => {
        const chunks: Buffer[] = []; let size = 0, tooLarge = false;
        res.on('data', (c: Buffer) => {
          if (tooLarge) return;
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            tooLarge = true; chunks.length = 0;
            const err: PhaseError = Object.assign(new Error('relay: response too large'), { code: 'E_RESPONSE_TOO_LARGE', phase: 'after' as const });
            reject(err);
            req.destroy(err);
            return;
          }
          chunks.push(c);
        });
        res.on('error', (e) => reject(Object.assign(e, { phase: 'after' as const })));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) return reject(Object.assign(new Error('relay: redirect refused'), { phase: 'after' as const }));
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) h.append(k, x);
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: h }));
        });
      });
      req.on('socket', (s) => {
        timer = setTimeout(() => {
          if (!connected) req.destroy(Object.assign(new Error('relay: connect timeout'), { code: 'E_CONNECT_TIMEOUT' }));
        }, this.#o.connectMs);
        timer.unref();
        s.once((s as { encrypted?: boolean }).encrypted ? 'secureConnect' : 'connect', () => {
           connected = true; if (timer) clearTimeout(timer); });
      });
      req.on('error', (e: PhaseError) => { if (timer) clearTimeout(timer); e.phase = connected ? 'after' : 'connect'; reject(e); });
      req.end(body);
    });
  }
}

export function makeFetch(t: RelayTransport): (url: string, init: FetchInit) => Promise<Response> {
  return (url, init) => (fetch !== NATIVE_FETCH
    ? fetch(url, { method: init.method, body: init.body as BodyInit | undefined, headers: init.headers, signal: init.signal, redirect: 'error' })
    : t.fetch(url, init));
}
