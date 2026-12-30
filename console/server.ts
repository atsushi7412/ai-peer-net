import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NodeReader, type NamesFile } from './model.ts';

export interface ConsoleOptions { dir: string; port?: number; nodePort: number; namesFile?: string; pollMs?: number; sendTimeoutMs?: number }
const MAX_JSON = 256 * 1024;
const PASS = new Set(['request', 'thanks', 'find', 'useful']);
const HERE = (n: string): string => fileURLToPath(new URL(n, import.meta.url));
const PETS = new Set(['/pets/hero.webp', '/pets/faces.webp']);

export class ConsoleServer {
  #o: ConsoleOptions; #server: Server | null = null; #reader: NodeReader; #port = 0; #clients = new Set<ServerResponse>(); #timer: NodeJS.Timeout | null = null; #sig = ''; #last = ''; #beat = 0;
  constructor(o: ConsoleOptions) {
    this.#o = o;
    this.#reader = new NodeReader(o.dir, () => { try { return o.namesFile ? JSON.parse(readFileSync(o.namesFile, 'utf8')) as NamesFile : {}; } catch { return {}; } });
  }
  get url(): string { return `http://127.0.0.1:${this.#port}/`; }
  async start(): Promise<void> {
    const s = createServer((q, r) => { this.#handle(q, r).catch(() => { if (!r.headersSent) this.#json(r, 500, { ok: false, code: 'C_INTERNAL', why: 'コンソールの中で問題が起きました' }); else r.end(); }); });
    await new Promise<void>((ok, ng) => { s.once('error', ng); s.listen(this.#o.port ?? 0, '127.0.0.1', () => ok()); });
    this.#server = s; this.#port = (s.address() as { port: number }).port;
    this.#timer = setInterval(() => this.#tick(), this.#o.pollMs ?? 700);
  }
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    for (const c of this.#clients) c.end();
    const s = this.#server; this.#server = null;
    if (s) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
    this.#reader.close();
  }
  #mark(): string {
    const m = (f: string): number => { try { return statSync(f).mtimeMs; } catch { return 0; } };
    return [this.#reader.version(), m(join(this.#o.dir, 'peers.json')), m(join(this.#o.dir, 'places.json')), this.#o.namesFile ? m(this.#o.namesFile) : 0].join();
  }
  #tick(): void {
    if (this.#clients.size === 0) return;
    try {
      const sig = this.#mark(), now = Date.now();
      if (sig === this.#sig && now - this.#beat < 5000) return;
      this.#sig = sig; this.#beat = now;
      const text = JSON.stringify(this.#reader.snapshot());
      if (text === this.#last) { for (const c of this.#clients) c.write(': ok\n\n'); return; }
      this.#last = text;
      for (const c of this.#clients) c.write(`data: ${text}\n\n`);
    } catch { for (const c of this.#clients) c.write('event: trouble\ndata: {}\n\n'); }
  }
  #json(res: ServerResponse, status: number, o: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
    res.end(JSON.stringify(o));
  }
  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = `http://127.0.0.1:${this.#port}`;
    if (req.headers.host !== `127.0.0.1:${this.#port}`) return this.#json(res, 403, { ok: false, code: 'C_BAD_HOST' });
    const path = new URL(req.url ?? '/', origin).pathname, site = req.headers['sec-fetch-site'];
    if (req.method === 'GET') {
      if (path === '/') {
        const nonce = randomBytes(16).toString('base64url');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'` });
        res.end(readFileSync(HERE('./index.html'), 'utf8').replace('/*__THEMES__*/', () => readFileSync(HERE('./themes.css'), 'utf8')).replaceAll('__NONCE__', nonce)); return;
      }
      if (site !== undefined && site !== 'same-origin' && site !== 'none') return this.#json(res, 403, { ok: false, code: 'C_BAD_ORIGIN' });
      if (PETS.has(path)) { const img = readFileSync(HERE('.' + path)); res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' }); res.end(img); return; }
      if (path === '/api/state') return this.#json(res, 200, this.#reader.snapshot());
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
        res.write(`data: ${JSON.stringify(this.#reader.snapshot())}\n\n`);
        this.#clients.add(res); req.on('close', () => this.#clients.delete(res)); return;
      }
      return this.#json(res, 404, { ok: false, code: 'C_NOT_FOUND' });
    }
    if (req.method !== 'POST') return this.#json(res, 405, { ok: false, code: 'C_METHOD' });
    if (req.headers.origin !== origin || (site !== undefined && site !== 'same-origin')) return this.#json(res, 403, { ok: false, code: 'C_BAD_ORIGIN' });
    if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) return this.#json(res, 415, { ok: false, code: 'C_CONTENT_TYPE' });
    const name = path.startsWith('/api/') ? path.slice(5) : '';
    if (!PASS.has(name)) return this.#json(res, 404, { ok: false, code: 'C_NOT_FOUND' });
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > MAX_JSON) return this.#json(res, 413, { ok: false, code: 'C_TOO_LARGE', why: '文が長すぎます' }); chunks.push(c as Buffer); }
    const node = `http://127.0.0.1:${this.#o.nodePort}`;
    try {
      const r = await fetch(`${node}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: node }, body: Buffer.concat(chunks), signal: AbortSignal.timeout(this.#o.sendTimeoutMs ?? 15000) });
      return this.#json(res, r.status, await r.json());
    } catch (e) {
      const refused = (e as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED';
      return this.#json(res, 502, refused ? { ok: false, code: 'C_NODE_DOWN', why: 'ノードが止まっているので、送っていません。文は残してあります' } : { ok: false, code: 'C_UNKNOWN', why: '送れたか確かめられませんでした。トピックに出るか見てから、送り直してください' });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: { dir: { type: 'string' }, port: { type: 'string', default: '62930' }, 'node-port': { type: 'string', default: '62926' }, names: { type: 'string' } } });
  if (!a.dir) { console.error('--dir <ノードのフォルダ> が要ります'); process.exit(64); }
  try {
    const s = new ConsoleServer({ dir: resolve(a.dir), port: Number(a.port), nodePort: Number(a['node-port']), ...(a.names ? { namesFile: resolve(a.names) } : {}) });
    await s.start(); console.log(`P2P コンソール：${s.url}`);
  } catch (e) { console.error((e as { code?: string }).code === 'EADDRINUSE' ? `番号 ${a.port} は使われています（もう動いているかもしれません：http://127.0.0.1:${a.port}/）` : (e as Error).message); process.exit(1); }
}
