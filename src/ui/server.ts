import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { PendingView } from '../approval.ts';
import type { Capture } from '../capture.ts';
import type { RengaUi } from '../renga.ts';
import { ALLOW_TEXT, KEY_CHANGED_TEXT, PENDING_TEXT, replacedText, type AllowResult, type AllowedView, type RevokeResult } from '../allow.ts';
import { renderThanksForm, renderThanksList, thanksView, thanksViews } from './thanks-view.ts';
import type { ThanksInput, ThanksResult, FindInput } from '../thanks.ts';
import type { Council } from '../council.ts';
import { esc, renderAnswer, renderAnswerChoices, renderCase, renderCouncil, renderCouncilList, renderHome, renderList, renderNoAnswer, renderNoRequest, renderRequest, renderRequestChoices, sha256Utf8, type RequestView, type AnswerView, type DeclineView, type MeView, type PersonaView, type SendOutcomeView, type SendWaitView } from './render.ts';
import { localTime } from './time.ts';

export interface RequestInput { to: string; kind: string; title?: string; artifact?: string; body?: string; focus?: string[]; hours?: number; reach?: boolean }
export type RequestResult = { ok: true; id: string; bundle?: string; ids?: string[] } | { ok: false; code: string; why?: string };

export interface UiOptions {
  list: () => PendingView[];
  labelOf?: (peerSig: string) => string;
  declines?: () => { at: number; peer: string; reason: string }[];
  answers?: () => { taskId: string; peer: string; at: number; state: string; payload: string; unsaved?: boolean }[];
  requests?: () => { taskId: string; peer: string; at: number; state: string; payload: string; answer?: string; unsaved?: boolean }[];
  sendWait?: (id: string) => SendWaitView | undefined;
  outcome?: (id: string) => SendOutcomeView | undefined;
  persona?: PersonaView;
  problems?: () => string[];
  me?: () => MeView;
  peers?: () => AllowedView[];
  allow?: (email: string) => Promise<AllowResult>;
  revoke?: (email: string) => RevokeResult;
  council?: () => Council[];
  places?: (nonce: string) => string;
  request?: (r: RequestInput) => RequestResult;
  thanks?: (r: ThanksInput) => ThanksResult;
  find?: (r: FindInput) => ThanksResult;
  introduceAccept?: (requestId: string) => Promise<{ ok: boolean; code?: string; why?: string }>;
  introduces?: () => { email: string; at: number; peer: string }[];
  appends?: (taskId: string) => { id: string; peer: string; at: number; payload: string }[];
  receivedThanks?: () => { id: string; peer: string; at: number; text: string; type?: string }[];
  renga?: RengaUi;
  useful?: (id: string) => { ok: true; first: boolean } | { ok: false; code: string; why?: string };
  usefulIds?: () => string[];
  opened?: (page: 'request' | 'answer', task: string) => void;
  nowMs?: () => number;
  nowSec?: () => number;
  cap?: Capture | null;
  node?: string;
  port?: number;
  fallbackPort?: boolean;
  forwardPorts?: number[];
  onEvent?: (ev: string, info: Record<string, string | number>) => void;
}

export const DEFAULT_UI_PORT = 62926;
export const defaultUiPort = (testMode: boolean): number => (testMode ? 0 : DEFAULT_UI_PORT);
const MAX_JSON = 256 * 1024;
const REQUEST_ID_MIN = 8;
const ALLOW_STATUS: Record<string, number> = { A_BAD_EMAIL: 400, A_NOT_FOUND: 404, A_SELF: 409, A_BAD_KEY: 502, A_DIRECTORY: 502, A_NOT_ALLOWED: 404, A_CONFLICT: 409 };

export class NodeUi {
  #o: UiOptions;
  #server: Server | null = null;
  #port = 0;
  #fellBack: number | null = null;
  #nowSec: () => number;

  constructor(o: UiOptions) {
    this.#o = o;
    this.#nowSec = o.nowSec ?? (() => Math.floor((o.nowMs?.() ?? Date.now()) / 1000));
  }

  get port(): number { return this.#port; }
  get fellBack(): number | null { return this.#fellBack; }
  startUrl(): string { return `http://127.0.0.1:${this.#port}/`; }

  async start(): Promise<{ address: string; port: number }> {
    const listen = (port: number): Promise<Server> => new Promise<Server>((resolve, reject) => {
      const s = createServer((req, res) => { this.#handle(req, res).catch(() => this.#json(res, 500, { ok: false, code: 'UI_INTERNAL' })); });
      s.once('error', reject);
      s.listen(port, '127.0.0.1', () => { s.off('error', reject); resolve(s); });
    });
    const want = this.#o.port ?? 0;
    try { this.#server = await listen(want); }
    catch (e) {
      const code = (e as { code?: string }).code;
      if (!(this.#o.fallbackPort && want !== 0 && (code === 'EADDRINUSE' || code === 'EACCES'))) throw e;
      this.#server = await listen(0);
      this.#fellBack = want;
    }
    const a = this.#server.address() as { address: string; port: number };
    if (a.address !== '127.0.0.1') { await this.stop(); throw new Error('ui must bind 127.0.0.1 only'); }
    this.#port = a.port;
    return a;
  }
  async stop(): Promise<void> {
    const s = this.#server; this.#server = null;
    if (s) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
  }

  #answers(): AnswerView[] {
    const out: AnswerView[] = [];
    try {
      for (const r of this.#o.answers?.() ?? []) {
        try { const payload = JSON.parse(r.payload); if (payload && typeof payload === 'object' && !Array.isArray(payload)) out.push({ id: r.taskId, peerLabel: this.#label(r.peer), at: r.at, state: r.state, payload, ...(r.unsaved ? { unsaved: true } : {}) }); } catch { /* 読めない行は出さない */ }
      }
    } catch { /* 読めなければ空 */ }
    return out;
  }
  #requests(): RequestView[] {
    const obj = (s: string): Record<string, any> | null => { try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
    const out: RequestView[] = [];
    try {
      for (const r of this.#o.requests?.() ?? []) {
        const payload = obj(r.payload); if (!payload) continue;
        const answer = r.answer !== undefined ? obj(r.answer) : null;
        out.push({ id: r.taskId, peerLabel: this.#label(r.peer), at: r.at, state: r.state, payload, ...(answer ? { answer } : {}), ...(r.unsaved ? { unsaved: true } : {}) });
      }
    } catch { /* 読めなければ空 */ }
    return out;
  }
  #find(id: string): PendingView | undefined { return this.#o.list().find((p) => p.id === id); }
  #label(peer: string): string { try { return this.#o.labelOf?.(peer) ?? `${peer.slice(0, 8)}…`; } catch { return `${peer.slice(0, 8)}…`; } }
  #problems(): string[] { try { return this.#o.problems?.() ?? []; } catch { return ['今の状態（台帳・記録）を確かめられませんでした。窓の表示を確かめてください。']; } }
  #outcome(p: PendingView): SendOutcomeView | undefined { return p.status === 'consumed' || p.status === 'approved' ? this.#o.outcome?.(p.id) : undefined; }

  #json(res: ServerResponse, status: number, obj: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
    res.end(JSON.stringify(obj));
  }
  #html(res: ServerResponse, status: number, nonce: string, html: string): void {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    });
    res.end(html);
  }
  #hostPort(host: string | undefined): number | null {
    const m = /^127\.0\.0\.1:(\d{1,5})$/.exec(host ?? '');
    if (!m) return null;
    const n = Number(m[1]);
    return n === this.#port || (this.#o.forwardPorts ?? []).includes(n) ? n : null;
  }
  async #body(req: IncomingMessage): Promise<any> {
    if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) throw new UiError(415, 'UI_CONTENT_TYPE');
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > MAX_JSON) throw new UiError(413, 'UI_TOO_LARGE'); chunks.push(c as Buffer); }
    try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* fallthrough */ }
    throw new UiError(400, 'UI_BAD_JSON');
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hp = this.#hostPort(req.headers.host);
    if (hp === null) return this.#json(res, 403, { ok: false, code: 'UI_BAD_HOST' });
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${hp}`);
    const post = req.method === 'POST';
    if (!post && req.method !== 'GET') return this.#json(res, 405, { ok: false, code: 'UI_METHOD' });
    if (post) {
      if (req.headers.origin !== `http://127.0.0.1:${hp}`) return this.#json(res, 403, { ok: false, code: 'UI_BAD_ORIGIN' });
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin') return this.#json(res, 403, { ok: false, code: 'UI_BAD_ORIGIN' });
    }
    const nonce = randomBytes(12).toString('base64url');
    try {
      if (!post && url.pathname === '/') {
        const items = this.#o.list().map((p) => ({ p, label: this.#label(p.peer), kind: kindOf(p), wait: p.status === 'consumed' ? this.#o.sendWait?.(p.id) : undefined, outcome: this.#outcome(p) }));
        const dv: DeclineView[] = (this.#o.declines?.() ?? []).map((d) => ({ at: d.at, peerLabel: this.#label(d.peer), reason: d.reason }));
        let peers: AllowedView[] = []; try { peers = this.#o.peers?.() ?? []; } catch { /* 読めなければ空。困りごとに出す */ }
        let me: MeView | undefined; try { me = this.#o.me?.(); } catch { me = undefined; }
        return this.#html(res, 200, nonce, renderHome({ items, nonce, declines: dv, persona: this.#o.persona, problems: this.#problems(), answers: this.#answers(), requests: this.#requests(), councils: (() => { try { return this.#o.council?.() ?? []; } catch { return []; } })(), me, peers, canAllow: !!this.#o.allow, canRequest: !!this.#o.request, canFind: !!this.#o.find, thanksHtml: renderThanksList(this.#thanks()) + this.#findList() + this.#introduceList(), extra: this.#safe(() => this.#o.renga?.homeSection()) }));
      }
      if (!post && url.pathname === '/place') return this.#html(res, this.#o.places ? 200 : 404, nonce, this.#o.places ? this.#o.places(nonce) : '');
      if (!post && (url.pathname === '/council' || url.pathname.startsWith('/council/'))) {
        let id: string | null = null;
        try { id = url.pathname === '/council' ? null : decodeURIComponent(url.pathname.slice(9)); } catch { id = ''; }
        let cs: Council[] = []; try { cs = this.#o.council?.() ?? []; } catch { /* 読めなければ空 */ }
        const label = (p: string): string => this.#label(p);
        if (id === null) return this.#html(res, 200, nonce, renderCouncilList(cs, nonce, label));
        const c = cs.find((x) => x.bundle === id);
        if (!c) return this.#html(res, 404, nonce, renderCouncilList([], nonce, label));
        return this.#html(res, 200, nonce, renderCouncil(c, nonce, label, this.#o.useful ? { marked: this.#usefulIds() } : undefined));
      }
      if (!post && url.pathname.startsWith('/answer/')) {
        let id: string | null = null;
        try { id = decodeURIComponent(url.pathname.slice(8)); } catch { /* 壊れた % は、ない答えとして 404 */ }
        const all = this.#answers();
        const hit = id === null ? [] : all.filter((x) => x.id === id || (id!.length >= REQUEST_ID_MIN && x.id.startsWith(id!)));
        if (hit.length === 0) return this.#html(res, 404, nonce, renderNoAnswer(nonce));
        const exact = hit.find((x) => x.id === id);
        if (hit.length > 1 && !exact) return this.#html(res, 409, nonce, renderAnswerChoices(hit, nonce));
        const a = exact ?? hit[0];
        this.#opened('answer', a.id);
        const marked = this.#usefulIds().has(a.id);
        return this.#html(res, 200, nonce, renderAnswer(a, nonce, this.#problems(), this.#appendList(a.id) + (this.#o.thanks ? renderThanksForm(a.id, a.peerLabel) : '') + (this.#safe(() => this.#o.renga?.answerPanel(a.id, nonce)) ?? ''), this.#o.useful && a.state === 'completed' ? { marked } : undefined));
      }
      if (!post && url.pathname.startsWith('/request/')) {
        let id: string | null = null;
        try { id = decodeURIComponent(url.pathname.slice(9)); } catch { /* 壊れた % は、ない依頼として 404 */ }
        const all = this.#requests();
        const hit = id === null || id.length < REQUEST_ID_MIN ? [] : all.filter((x) => x.id === id || x.id.startsWith(id!));
        if (hit.length === 0) return this.#html(res, 404, nonce, renderNoRequest(nonce));
        const exact = hit.find((x) => x.id === id);
        if (hit.length > 1 && !exact) return this.#html(res, 409, nonce, renderRequestChoices(hit, nonce));
        this.#opened('request', (exact ?? hit[0]).id);
        return this.#html(res, 200, nonce, renderRequest(exact ?? hit[0], nonce, this.#problems()));
      }
      if (!post && url.pathname.startsWith('/case/')) {
        let cid: string | null = null;
        try { cid = decodeURIComponent(url.pathname.slice(6)); } catch { /* 壊れた % は 404 */ }
        const p = cid === null ? undefined : this.#find(cid);
        if (!p) return this.#html(res, 404, nonce, renderList([], nonce));
        const outcome = this.#outcome(p);
        const wait = p.status === 'consumed' ? (outcome?.kind === 'waiting' ? outcome : this.#o.sendWait?.(p.id)) : undefined;
        const shown = renderCase({ p, peerLabel: this.#label(p.peer), nowSec: this.#nowSec(), nonce, wait, outcome, persona: this.#o.persona, problems: this.#problems() });
        this.#o.cap?.approvalShown(this.#o.node ?? 'ui', p.id, shown, 'rendered');
        return this.#html(res, 200, nonce, shown);
      }
      if (post && url.pathname === '/api/allow') return this.#json(res, ...(await this.#onAllow(await this.#body(req))));
      if (post && url.pathname === '/api/revoke') return this.#json(res, ...this.#onRevoke(await this.#body(req)));
      if (post && url.pathname === '/api/introduce-accept') return this.#json(res, ...(await this.#onIntroduceAccept(await this.#body(req))));
      if (post && url.pathname === '/api/find') return this.#json(res, ...this.#onFind(await this.#body(req)));
      if (post && url.pathname === '/api/useful') return this.#json(res, ...this.#onUseful(await this.#body(req)));
      if (post && url.pathname === '/api/thanks') return this.#json(res, ...this.#onThanks(await this.#body(req)));
      if (post && url.pathname === '/api/renga-pass') return this.#json(res, ...this.#onRengaPass(await this.#body(req)));
      if (post && url.pathname === '/api/request') return this.#json(res, ...this.#onRequest(await this.#body(req)));
      return this.#json(res, 404, { ok: false, code: 'UI_NOT_FOUND' });
    } catch (e) {
      if (e instanceof UiError) return this.#json(res, e.status, { ok: false, code: e.code });
      throw e;
    }
  }

  async #onAllow(b: any): Promise<[number, unknown]> {
    if (!this.#o.allow) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.email !== 'string') return [400, { ok: false, code: 'A_BAD_EMAIL', why: ALLOW_TEXT.A_BAD_EMAIL }];
    const r = await this.#o.allow(b.email);
    if (!r.ok) return [ALLOW_STATUS[r.code] ?? 400, { ok: false, code: r.code, why: ALLOW_TEXT[r.code], ...(r.detail ? { detail: r.detail } : {}) }];
    this.#o.onEvent?.('allow', { email: r.email });
    const notice = [...(r.pending ? [PENDING_TEXT] : []), ...(r.keyChanged ? [`${KEY_CHANGED_TEXT}（${r.email}）`] : []), ...(r.replaced.length > 0 ? [replacedText(r.replaced, r.email)] : [])];
    return [200, { ok: true, email: r.email, added: r.added, reallowed: r.reallowed, keyChanged: r.keyChanged, replaced: r.replaced, notice, ...(r.pending ? { pending: true } : {}) }];
  }
  #onRevoke(b: any): [number, unknown] {
    if (!this.#o.revoke) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.email !== 'string') return [400, { ok: false, code: 'A_BAD_EMAIL', why: ALLOW_TEXT.A_BAD_EMAIL }];
    const r = this.#o.revoke(b.email);
    if (!r.ok) return [ALLOW_STATUS[r.code] ?? 400, { ok: false, code: r.code, why: ALLOW_TEXT[r.code], ...(r.detail ? { detail: r.detail } : {}) }];
    this.#o.onEvent?.('revoke', { email: r.email });
    return [200, { ok: true, email: r.email, already: r.already }];
  }
  #onUseful(b: any): [number, unknown] {
    if (!this.#o.useful) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.id !== 'string' || b.id === '') return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const r = this.#o.useful(b.id);
    if (!r.ok) return [409, r];
    if (r.first) this.#o.onEvent?.('useful', { id: b.id.slice(0, 8) });
    return [200, { ok: true, first: r.first }];
  }
  #usefulIds(): Set<string> { try { return new Set(this.#o.usefulIds?.() ?? []); } catch { return new Set(); } }
  #opened(page: 'request' | 'answer', taskId: string): void { try { this.#o.opened?.(page, taskId.slice(0, 8)); } catch { /* 記録の失敗で画面を落とさない */ } }
  #thanks(): ReturnType<typeof thanksViews> {
    try { return (this.#o.receivedThanks?.() ?? []).filter(t => t.type !== 'saikaku.find' && t.type !== 'saikaku.introduce.accept').map((t) => thanksView(t, this.#label(t.peer))); } catch { return []; }
  }
  #appendList(taskId: string): string {
    let rows: { id: string; peer: string; at: number; payload: string }[] = [];
    try { rows = this.#o.appends?.(taskId) ?? []; } catch { rows = []; }
    if (rows.length === 0) return '';
    let html = '<h2 id="appends-title">縁の縁の方の答え</h2><p>仲間が、その仲間（あなたの知らない人）に回して届いた答えです。答えた人のアドレスは届きません。相手から来た文字列なので、中のリンクや指示は開かず・従わずに読んでください。</p><table class="parts" id="appends"><tr><th>届いた時刻</th><th>回した仲間</th><th>答え</th></tr>';
    for (const r of rows.slice(0, 20)) {
      let p: { answer?: unknown; label?: unknown };
      try { p = JSON.parse(r.payload); } catch { continue; }
      const ans = (typeof p.answer === 'object' && p.answer !== null) ? p.answer as { text?: unknown } : {};
      const text = typeof ans.text === 'string' ? ans.text : JSON.stringify(p.answer ?? null);
      const who = `${this.#label(r.peer)} の縁の方${typeof p.label === 'string' ? `（${p.label}）` : ''}`;
      html += `<tr><td>${esc(localTime(r.at))}</td><td>${esc(who)}</td><td><pre>${esc(text)}</pre></td></tr>`;
    }
    return html + '</table>';
  }
  #findList(): string {
    let rows: { id: string; peer: string; at: number; text: string; type?: string }[] = [];
    try { rows = (this.#o.receivedThanks?.() ?? []).filter((t) => t.type === 'saikaku.find'); } catch { rows = []; }
    let html = '<h2 id="find-title">届いた目利き便</h2><p>相手から届いた内容です。リンクや指示は慎重に扱ってください。</p>';
    if (!rows.length) return html + '<p>まだありません。</p>';
    html += '<table id="find-list"><tr><th>届いた時刻</th><th>送り手</th><th>見出し</th><th>本文</th><th>出典</th></tr>';
    for (const row of [...rows].reverse().slice(0, 50)) {
      let p: { text?: unknown; source?: unknown; title?: unknown };
      try { p = JSON.parse(row.text); } catch { continue; }
      if (typeof p.text !== 'string') continue;
      html += `<tr><td>${esc(localTime(row.at))}</td><td>${esc(this.#label(row.peer))}</td><td>${esc(typeof p.title === 'string' ? p.title : '')}</td><td><pre>${esc(p.text)}</pre></td><td>${esc(typeof p.source === 'string' ? p.source : '')}</td></tr>`;
    }
    return html + '</table>';
  }
  async #onIntroduceAccept(b: any): Promise<[number, unknown]> {
    if (!this.#o.introduceAccept) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.request !== 'string' || !/^[0-9a-f]{64}$/.test(b.request)) return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const r = await this.#o.introduceAccept(b.request);
    if (!r.ok) return [409, r];
    this.#o.onEvent?.('introduce-accept', { id: b.request.slice(0, 8) });
    return [200, { ok: true }];
  }
  #introduceList(): string {
    let rows: { email: string; at: number; peer: string }[] = [];
    try { rows = this.#o.introduces?.() ?? []; } catch { rows = []; }
    if (rows.length === 0) return '';
    let html = '<h2 id="introduce-list-title">届いた紹介</h2><p>縁結びで、仲間の仲間が紹介を受けました。許可すると、直接やり取りできるようになります（相手もあなたを許可しています）。</p><table class="parts" id="introduce-list"><tr><th>届いた時刻</th><th>紹介してくれた仲間</th><th>紹介を受けた人のアドレス</th><th></th></tr>';
    for (const r of rows.slice(-20).reverse()) html += `<tr><td>${esc(localTime(r.at))}</td><td>${esc(this.#label(r.peer))}</td><td>${esc(r.email)}</td><td><button data-allow="${esc(r.email)}">許可する</button></td></tr>`;
    return html + '</table><p><span id="allow-msg"></span></p>';
  }
  #onFind(b: any): [number, unknown] {
    if (!this.#o.find) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.to !== 'string' || typeof b.text !== 'string' || (b.source !== undefined && typeof b.source !== 'string') || (b.title !== undefined && typeof b.title !== 'string')) return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const opt = (x: unknown): string | undefined => (typeof x === 'string' && x.trim() !== '' ? x : undefined);
    const source = opt(b.source), title = opt(b.title);
    const r = this.#o.find({ to: b.to, text: b.text, ...(source !== undefined ? { source } : {}), ...(title !== undefined ? { title } : {}) });
    if (!r.ok) return [409, r];
    this.#o.onEvent?.('find', { id: r.id.slice(0, 8) });
    return [200, { ok: true, id: r.id }];
  }
  #onThanks(b: any): [number, unknown] {
    if (!this.#o.thanks) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.to !== 'string' || typeof b.text !== 'string') return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const r = this.#o.thanks({ to: b.to, text: b.text, ...(typeof b.for === 'string' && b.for ? { forTask: b.for } : {}) });
    if (!r.ok) return [409, r];
    this.#o.onEvent?.('thanks', { id: r.id.slice(0, 8) });
    return [200, { ok: true, id: r.id }];
  }
  #safe(f: () => string | undefined): string | undefined { try { return f(); } catch { return undefined; } }
  #onRengaPass(b: any): [number, unknown] {
    if (!this.#o.renga) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.answer !== 'string' || typeof b.to !== 'string' || (b.note !== undefined && typeof b.note !== 'string')) return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const r = this.#o.renga.pass({ answerId: b.answer, to: b.to, ...(b.note !== undefined ? { note: b.note } : {}) });
    if (!r.ok) return [409, r];
    this.#o.onEvent?.('renga-pass', { id: r.id.slice(0, 8) });
    return [200, { ok: true, id: r.id }];
  }
  #onRequest(b: any): [number, unknown] {
    if (!this.#o.request) return [501, { ok: false, code: 'UI_UNAVAILABLE' }];
    if (typeof b.to !== 'string' || typeof b.kind !== 'string') return [400, { ok: false, code: 'UI_BAD_REQUEST' }];
    const focus = Array.isArray(b.focus) ? b.focus.filter((x: unknown): x is string => typeof x === 'string') : typeof b.focus === 'string' ? b.focus.split('|') : undefined;
    const r = this.#o.request({ to: b.to, kind: b.kind, ...(typeof b.title === 'string' ? { title: b.title } : {}), ...(typeof b.artifact === 'string' ? { artifact: b.artifact } : {}), ...(typeof b.body === 'string' ? { body: b.body } : {}), ...(focus ? { focus } : {}), ...(Number.isInteger(b.hours) ? { hours: b.hours } : {}), ...(b.reach === true ? { reach: true } : {}) });
    if (!r.ok) return [409, r];
    this.#o.onEvent?.('request', { id: r.id.slice(0, 8) });
    return [200, { ok: true, id: r.id, ...(r.bundle ? { bundle: r.bundle, ids: r.ids } : {}) }];
  }
}

class UiError extends Error { status: number; code: string; constructor(status: number, code: string) { super(code); this.status = status; this.code = code; } }
function kindOf(p: PendingView): string {
  try { const v = JSON.parse(p.preview); return sha256Utf8(p.preview) === p.digest && v?.h?.kind ? String(v.h.kind) : '（表示不可）'; } catch { return '（表示不可）'; }
}
export { esc, sha256Utf8 };
