import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { REJECT_CODES, type RejectCode } from './errors.ts';
import { parseWire } from './envelope.ts';
import { MAX_WIRE_BYTES } from './limits.ts';
import type { Directory } from './node.ts';
import type { AckOutcome, Inbox, InboxItem, PutResult } from './inbox.ts';
import { RelayInbox, type RelayInboxOptions } from './inbox-relay.ts';

const MAX_JSON = 64 * 1024;
const MAX_FETCH = 100;
const DRAIN_MAX = 8 * 1024 * 1024;
const SIG_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface InboxServerOptions { inbox: Inbox; port?: number; purgeMs?: number | null }

export class InboxHttpServer {
  #inbox: Inbox;
  #server: Server | null = null;
  #port: number;
  #timer: NodeJS.Timeout | null = null;
  #purgeMs: number | null;
  constructor(o: InboxServerOptions) { this.#inbox = o.inbox; this.#port = o.port ?? 0; this.#purgeMs = o.purgeMs === undefined ? 60_000 : o.purgeMs; }
  get port(): number { return this.#port; }
  get url(): string { return `http://127.0.0.1:${this.#port}`; }

  async start(): Promise<{ address: string; port: number }> {
    this.#server = createServer((req, res) => { this.#handle(req, res).catch(() => { if (!res.headersSent) this.#json(res, 500, { ok: false, code: 'INBOX_INTERNAL' }); else res.destroy(); }); });
    await new Promise<void>((resolve, reject) => { this.#server!.once('error', reject); this.#server!.listen(this.#port, '127.0.0.1', () => resolve()); });
    const a = this.#server.address() as { address: string; port: number };
    if (a.address !== '127.0.0.1') { await this.stop(); throw new Error('inbox server must bind 127.0.0.1 only'); }
    this.#port = a.port;
    if (this.#purgeMs !== null) {
      this.#timer = setInterval(() => { this.#inbox.purgeExpired().catch(() => {}); }, this.#purgeMs);
      this.#timer.unref();
    }
    return a;
  }
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    const s = this.#server; this.#server = null;
    if (s) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
  }

  #json(res: ServerResponse, status: number, obj: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  async #read(req: IncomingMessage, max: number): Promise<{ buf: Buffer; tooLarge: boolean }> {
    const chunks: Buffer[] = []; let n = 0, over = false;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > DRAIN_MAX) { req.destroy(); throw new Error('body too large'); }
      if (n > max) { over = true; chunks.length = 0; continue; }
      if (!over) chunks.push(c as Buffer);
    }
    return { buf: over ? Buffer.alloc(0) : Buffer.concat(chunks), tooLarge: over };
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return this.#json(res, 421, { ok: false, code: 'INBOX_HOST' });
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = `${req.method} ${u.pathname}`;
    switch (route) {
      case 'GET /health': return this.#json(res, 200, { ok: true });
      case 'POST /put': {
        const { buf, tooLarge } = await this.#read(req, MAX_WIRE_BYTES);
        if (tooLarge) { res.shouldKeepAlive = false; return this.#json(res, 200, { ok: false, code: 'E_TOO_LARGE' }); }
        const r = await this.#inbox.put(buf);
        return this.#json(res, 200, r);
      }
      case 'GET /fetch': {
        const to = u.searchParams.get('to') ?? '';
        const limit = Math.min(MAX_FETCH, Math.max(1, Number(u.searchParams.get('limit') ?? 10) || 10));
        if (!SIG_RE.test(to)) return this.#json(res, 400, { ok: false, code: 'INBOX_BAD_REQUEST' });
        const items = await this.#inbox.fetch(to, limit);
        return this.#json(res, 200, { ok: true, items: items.map((i) => ({ id: i.id, to: i.to, bytes: i.bytes.toString('base64'), storedAt: i.storedAt, expiresAt: i.expiresAt })) });
      }
      case 'POST /ack': {
        const { buf, tooLarge } = await this.#read(req, MAX_JSON);
        let v: any = null;
        try { v = JSON.parse(buf.toString('utf8')); } catch { /* 下で拒否 */ }
        if (tooLarge || !v || typeof v.to !== 'string' || !SIG_RE.test(v.to) || !Array.isArray(v.ids) || v.ids.length > MAX_FETCH || v.ids.some((x: unknown) => typeof x !== 'string' || x.length > 128) || (v.outcome !== undefined && v.outcome !== 'accepted' && v.outcome !== 'rejected')) {
          return this.#json(res, 400, { ok: false, code: 'INBOX_BAD_REQUEST' });
        }
        return this.#json(res, 200, { ok: true, n: await this.#inbox.ack(v.to, v.ids, v.outcome) });
      }
      case 'POST /purge': {
        await this.#read(req, MAX_JSON);
        return this.#json(res, 200, { ok: true, n: await this.#inbox.purgeExpired() });
      }
      default: return this.#json(res, 404, { ok: false, code: 'INBOX_NOT_FOUND' });
    }
  }
}

export interface HttpInboxOptions {
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
}
class Transient extends Error {}

export class HttpInbox implements Inbox {
  readonly baseUrl: string;
  #o: Required<HttpInboxOptions>;
  constructor(baseUrl: string, o: HttpInboxOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#o = { timeoutMs: o.timeoutMs ?? 5000, retries: o.retries ?? 2, backoffMs: o.backoffMs ?? 150 };
  }
  async #call(method: string, path: string, body?: Uint8Array | string, ctype?: string): Promise<any> {
    let last: unknown;
    for (let attempt = 0; attempt <= this.#o.retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.#o.backoffMs * attempt));
      try {
        const res = await fetch(this.baseUrl + path, { method, body: body as BodyInit | undefined, headers: ctype ? { 'Content-Type': ctype } : undefined, signal: AbortSignal.timeout(this.#o.timeoutMs) });
        if (res.status >= 500) throw new Transient(`http ${res.status}`);
        const j = await res.json();
        return { json: j, attempt };
      } catch (e) { last = e; }
    }
    throw last instanceof Error ? last : new Error('inbox unreachable');
  }

  async put(bytes: Uint8Array): Promise<PutResult> {
    let r;
    try { r = await this.#call('POST', '/put', bytes, 'application/octet-stream'); }
    catch { return { ok: false, code: 'E_RECIPIENT', transient: true }; }
    const j = r.json;
    if (j?.ok === true && typeof j.id === 'string') return { ok: true, id: j.id };
    const code = j?.code;
    if (typeof code === 'string' && (REJECT_CODES as readonly string[]).includes(code)) {
      if (code === 'E_DUPLICATE' && r.attempt > 0) { try { return { ok: true, id: parseWire(bytes).id }; } catch { /* 下へ */ } }
      return { ok: false, code: code as RejectCode };
    }
    return { ok: false, code: 'E_RECIPIENT' };
  }
  async fetch(to: string, limit: number): Promise<InboxItem[]> {
    const { json } = await this.#call('GET', `/fetch?to=${encodeURIComponent(to)}&limit=${Math.max(1, Math.floor(limit))}`);
    if (!json?.ok || !Array.isArray(json.items)) throw new Error('inbox fetch failed');
    return json.items.map((i: any) => ({ id: String(i.id), to: String(i.to), bytes: Buffer.from(String(i.bytes), 'base64'), storedAt: Number(i.storedAt), expiresAt: Number(i.expiresAt) }));
  }
  async ack(to: string, ids: string[], outcome?: AckOutcome): Promise<number> {
    if (ids.length === 0) return 0;
    const { json } = await this.#call('POST', '/ack', JSON.stringify(outcome ? { to, ids, outcome } : { to, ids }), 'application/json');
    if (!json?.ok) throw new Error('inbox ack failed');
    return Number(json.n);
  }
  async purgeExpired(): Promise<number> {
    const { json } = await this.#call('POST', '/purge', '{}', 'application/json');
    return Number(json?.n ?? 0);
  }
}

export class HttpDirectory implements Directory {
  #c = new Map<string, Inbox>();
  #o: HttpInboxOptions;
  #relay: readonly string[];
  #ro: RelayInboxOptions;
  constructor(o: HttpInboxOptions = {}, relay: { origins?: readonly string[]; options?: RelayInboxOptions } = {}) { this.#o = o; this.#relay = relay.origins ?? []; this.#ro = relay.options ?? {}; }
  resolve(location: string): Inbox | undefined {
    const key = location.replace(/\/+$/, '');
    if (this.#relay.includes(key)) {
      let c = this.#c.get(key);
      if (!c) { c = new RelayInbox(key, { ...this.#ro, identity: undefined }); this.#c.set(key, c); }
      return c;
    }
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(location)) return undefined;
    let c = this.#c.get(location);
    if (!c) { c = new HttpInbox(location, this.#o); this.#c.set(location, c); }
    return c;
  }
}
