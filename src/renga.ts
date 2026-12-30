import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Json } from './canon.ts';
import { MAX_REQUEST_TTL_SEC, DEFAULT_REQUEST_HOURS } from './resident.ts';
import { normalizeEmail } from './email-directory.ts';
import type { PeerNode } from './node.ts';
import type { Accepted } from './receiver.ts';
import { short, type EventLog } from './log.ts';
import { esc, show } from './ui/render.ts';
import { localTime } from './ui/time.ts';

export const RENGA_REQUEST_TYPE = 'saikaku.renga.request';
export const SHORT_LEN = 16;
export const MAX_RENGA_STEPS = 8;
export const MAX_PREV_TEXT_BYTES = 16000;
export const MAX_NOTE_CHARS = 500;
const SHORT_RE = /^[A-Za-z0-9_-]{16}$/;

export const shortKey = (sig: string): string => sig.slice(0, SHORT_LEN);
export interface Step { asker: string; answerer: string; at: number }
export interface RengaPayload { [k: string]: Json; type: string; prev: { type: string; text: string; ai_generated: boolean }; lineage: Step[] }

export const RENGA_TEXT: Record<string, string> = {
  R_STOPPED: '今は送れません',
  R_NO_ANSWER: 'その答えは、この PC にありません',
  R_NOT_COMPLETED: '届いた答えが完了の状態ではないので、回せません',
  R_STEPS: `来歴の段の数が上限（${MAX_RENGA_STEPS} 段）に達しているので、これ以上は回せません`,
  R_TOO_LARGE: `前の答えが大きすぎます（本文 ${MAX_PREV_TEXT_BYTES} バイトまで）`,
  R_NOTE: `添える言葉は ${MAX_NOTE_CHARS} 文字までです`,
  R_BAD_PAYLOAD: '連歌の依頼の形が違います',
  A_BAD_EMAIL: 'メールアドレスの形が違います',
  A_NOT_ALLOWED: 'その相手は許可していません（先に許可してください）',
  UI_BAD_HOURS: `寿命は 1〜${MAX_REQUEST_TTL_SEC / 3600} 時間`,
};
export class RengaError extends Error { code: string; constructor(code: string) { super(code); this.code = code; } }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8');

export function parseRenga(p: unknown): { prev: RengaPayload['prev']; lineage: Step[]; note: string | null } | null {
  if (!isObj(p) || p.type !== RENGA_REQUEST_TYPE) return null;
  const prev = p.prev;
  if (!isObj(prev) || typeof prev.type !== 'string' || typeof prev.text !== 'string' || typeof prev.ai_generated !== 'boolean') return null;
  if (utf8(prev.text) > MAX_PREV_TEXT_BYTES || prev.type.length > 100) return null;
  const l = p.lineage;
  if (!Array.isArray(l) || l.length < 1 || l.length > MAX_RENGA_STEPS) return null;
  const lineage: Step[] = [];
  for (const s of l) {
    if (!isObj(s) || typeof s.asker !== 'string' || typeof s.answerer !== 'string' || !SHORT_RE.test(s.asker) || !SHORT_RE.test(s.answerer) || !Number.isInteger(s.at) || (s.at as number) < 0) return null;
    lineage.push({ asker: s.asker, answerer: s.answerer, at: s.at as number });
  }
  let note: string | null = null;
  if ('note' in p) { if (typeof p.note !== 'string' || p.note.length > MAX_NOTE_CHARS) return null; note = p.note; }
  return { prev: { type: prev.type, text: prev.text, ai_generated: prev.ai_generated }, lineage, note };
}

export function buildRengaPayload(o: { answerPayload: string; answerPeerSig: string; answerAt: number; mySig: string; prevLineage: Step[]; note?: string }): RengaPayload {
  if (o.prevLineage.length + 1 > MAX_RENGA_STEPS) throw new RengaError('R_STEPS');
  const note = (o.note ?? '').trim();
  if (note.length > MAX_NOTE_CHARS) throw new RengaError('R_NOTE');
  let ap: unknown;
  try { ap = JSON.parse(o.answerPayload); } catch { throw new RengaError('R_NO_ANSWER'); }
  if (!isObj(ap)) throw new RengaError('R_NO_ANSWER');
  const text = typeof ap.text === 'string' ? ap.text : JSON.stringify(ap);
  if (utf8(text) > MAX_PREV_TEXT_BYTES) throw new RengaError('R_TOO_LARGE');
  const step: Step = { asker: shortKey(o.mySig), answerer: shortKey(o.answerPeerSig), at: o.answerAt };
  return {
    type: RENGA_REQUEST_TYPE,
    prev: { type: typeof ap.type === 'string' ? ap.type.slice(0, 100) : '', text, ai_generated: ap.ai_generated === true },
    lineage: [...o.prevLineage, step],
    ...(note ? { note } : {}),
  };
}

export interface SentRow { id: string; lineage: Step[]; at: number }
export interface ReceivedRow { id: string; from: string; lineage: Step[]; at: number; hasNote: boolean }
export interface ReturnedRow { id: string; from: string; at: number }
interface BookFile { v: 1; sent: SentRow[]; received: ReceivedRow[]; returned: ReturnedRow[] }
const KEEP = 200;

export class RengaBook {
  #file: string | null;
  #d: BookFile = { v: 1, sent: [], received: [], returned: [] };
  #log: EventLog | null; #node: string;
  constructor(file: string | null = null, o: { log?: EventLog; node?: string } = {}) {
    this.#file = file; this.#log = o.log ?? null; this.#node = o.node ?? 'node';
    if (file && existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'));
        if (j && j.v === 1 && Array.isArray(j.sent) && Array.isArray(j.received) && Array.isArray(j.returned)) this.#d = j;
      } catch { /* 読めなければ空から始める（記録は補助。送受信には使わない） */ }
    }
  }
  static file(dir: string): string { return join(dir, 'renga.json'); }
  #save(): void {
    if (!this.#file) return;
    const d = this.#d;
    for (const k of ['sent', 'received', 'returned'] as const) if (d[k].length > KEEP) d[k] = d[k].slice(-KEEP) as never;
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d)); renameSync(tmp, this.#file);
  }
  lineageOfSent(requestId: string): Step[] { return this.#d.sent.find((s) => s.id === requestId)?.lineage ?? []; }
  isSent(requestId: string): boolean { return this.#d.sent.some((s) => s.id === requestId); }
  rememberSent(id: string, lineage: Step[], at: number): void {
    if (this.isSent(id)) return;
    this.#d.sent.push({ id, lineage, at }); this.#save();
    try { this.#log?.emit('renga.pass', this.#node, { request: short(id), steps: lineage.length }); } catch { /* 記録は補助 */ }
  }
  onAccepted(a: Accepted, mySig: string, nowSec: number): void {
    if (a.header.kind !== 'request') return;
    const r = parseRenga(a.body.payload);
    if (!r) return;
    const last = r.lineage[r.lineage.length - 1];
    if (last.asker !== shortKey(a.header.from)) return;
    if (this.#d.received.some((x) => x.id === a.id)) return;
    this.#d.received.push({ id: a.id, from: a.header.from, lineage: r.lineage, at: nowSec, hasNote: r.note !== null });
    if (r.lineage[0].asker === shortKey(mySig) && a.header.from !== mySig) this.#d.returned.push({ id: a.id, from: a.header.from, at: nowSec });
    this.#save();
    try { this.#log?.emit('renga.received', this.#node, { request: short(a.id), steps: r.lineage.length }); } catch { /* 記録は補助 */ }
  }
  sentRows(): SentRow[] { return [...this.#d.sent]; }
  receivedRows(): ReceivedRow[] { return [...this.#d.received]; }
  returnedRows(): ReturnedRow[] { return [...this.#d.returned]; }
}

export interface PassInput { answerId: string; to: string; note?: string; hours?: number }
export type PassResult = { ok: true; id: string; steps: number } | { ok: false; code: string; why: string };
const fail = (code: string): PassResult => ({ ok: false, code, why: RENGA_TEXT[code] ?? code });

function allowedPeer(node: PeerNode, to: string): { sig: string } | null {
  const e = node.ledger.list().find((x) => x.label === to && !x.revoked && x.verified);
  return e ? { sig: e.sig } : null;
}

export function requestRenga(node: PeerNode, book: RengaBook, to: string, payload: { [k: string]: Json }, hours: number = DEFAULT_REQUEST_HOURS): PassResult {
  const stopped = node.outgoingStopped(true);
  if (stopped) return { ok: false, code: 'R_STOPPED', why: stopped };
  const email = normalizeEmail(to);
  if (!email) return fail('A_BAD_EMAIL');
  const e = allowedPeer(node, email);
  if (!e) return fail('A_NOT_ALLOWED');
  if (!Number.isInteger(hours) || hours < 1 || hours * 3600 > MAX_REQUEST_TTL_SEC) return fail('UI_BAD_HOURS');
  const r = parseRenga(payload);
  if (!r) return fail('R_BAD_PAYLOAD');
  try {
    const id = node.draftRequest(e.sig, payload, hours * 3600);
    book.rememberSent(id, r.lineage, node.nowSec());
    return { ok: true, id, steps: r.lineage.length };
  } catch (err) { return { ok: false, code: String((err as { code?: string }).code ?? 'error').slice(0, 40), why: '送る列に入れられませんでした' }; }
}

export function passAnswer(node: PeerNode, book: RengaBook, i: PassInput): PassResult {
  const hit = node.receivedAnswers().filter((r) => r.taskId === i.answerId || (i.answerId.length >= 8 && r.taskId.startsWith(i.answerId)));
  if (hit.length !== 1) return fail('R_NO_ANSWER');
  const ans = hit[0];
  if (ans.state !== 'completed') return fail('R_NOT_COMPLETED');
  let payload: RengaPayload;
  try {
    payload = buildRengaPayload({ answerPayload: ans.payload, answerPeerSig: ans.peer, answerAt: ans.at, mySig: node.identity.pub.sig, prevLineage: book.lineageOfSent(ans.taskId), ...(i.note !== undefined ? { note: i.note } : {}) });
  } catch (e) { return fail(e instanceof RengaError ? e.code : 'R_BAD_PAYLOAD'); }
  return requestRenga(node, book, i.to, payload, i.hours);
}

export function readAnswerRow(dir: string, idOrPrefix: string): { taskId: string; peer: string; at: number; state: string; payload: string } | { error: 'none' | 'many' } {
  const f = join(dir, 'state.sqlite');
  if (!existsSync(f)) return { error: 'none' };
  const db = new DatabaseSync(f, { readOnly: true });
  try {
    const rows = db.prepare('SELECT task_id, peer, at, state, payload FROM answers WHERE task_id = ? OR (length(?) >= 8 AND task_id LIKE ? ESCAPE \'\\\')').all(idOrPrefix, idOrPrefix, idOrPrefix.replace(/[\\%_]/g, '\\$&') + '%') as any[];
    if (rows.length === 0) return { error: 'none' };
    if (rows.length > 1) return { error: 'many' };
    const r = rows[0];
    return { taskId: r.task_id, peer: r.peer, at: Number(r.at), state: r.state, payload: r.payload };
  } finally { db.close(); }
}

export interface RengaUi {
  pass(i: PassInput): PassResult;
  answerPanel(answerId: string, nonce: string): string;
  homeSection(): string;
}

export function whoLabel(node: PeerNode, shortId: string): string {
  if (shortId === shortKey(node.identity.pub.sig)) return 'あなた';
  const e = node.ledger.list().find((x) => !x.revoked && x.verified && shortKey(x.sig) === shortId);
  return e ? e.label : 'あなたの知らない人';
}
const fmt = localTime;

function lineageTable(node: PeerNode, lineage: Step[]): string {
  let h = '<table class="parts" id="renga-lineage"><tr><th>段</th><th>依頼した人</th><th>答えた人</th><th>時刻</th></tr>';
  lineage.forEach((s, i) => { h += `<tr><td>${i + 1}</td><td>${show(whoLabel(node, s.asker), false)}</td><td>${show(whoLabel(node, s.answerer), false)}</td><td>${esc(fmt(s.at))}</td></tr>`; });
  return h + '</table>';
}
const chainText = (node: PeerNode, lineage: Step[]): string => lineage.map((s) => `${whoLabel(node, s.asker)}→${whoLabel(node, s.answerer)}`).join('、');

export function makeRengaUi(node: PeerNode, book: RengaBook): RengaUi {
  return {
    pass: (i) => passAnswer(node, book, i),
    answerPanel(answerId, nonce) {
      const ans = node.receivedAnswers().find((r) => r.taskId === answerId);
      let h = '';
      const lin = book.lineageOfSent(answerId);
      if (lin.length > 0) h += `<h2 id="renga-title">この答えは、連歌の依頼への答えです</h2><p>来歴（段ごとの、依頼した人・答えた人・時刻）。人は、あなたが許可している相手だけ名前で出し、それ以外は「あなたの知らない人」と出します。来歴は送ってきた人の申告で、署名で確かめられるのは送り手だけです。</p>${lineageTable(node, lin)}`;
      if (ans && ans.state === 'completed') {
        const peers = node.ledger.list().filter((x) => !x.revoked && x.verified);
        h += '<h2 id="renga-pass-title">次の人に回す</h2>';
        if (lin.length >= MAX_RENGA_STEPS) h += `<p id="renga-pass-none">来歴の段の数が上限（${MAX_RENGA_STEPS} 段）に達しているので、これ以上は回せません。</p>`;
        else if (peers.length === 0) h += '<p id="renga-pass-none">許可した相手がいないので、回せません。</p>';
        else {
          h += `<p>この答えの本文と来歴を、新しい依頼として、あなたが許可した相手に送ります（人の承認なしで送ります）。<b>この答えの中身は、あなたが許可した相手に届きます。答えをくれた人・最初の依頼者が許可していない人に、中身が届くことがあります。</b>回す相手は、読んでよい人かを確かめて選んでください。</p>
<p>宛先：<select id="renga-to">${peers.map((p) => `<option value="${esc(p.label)}">${esc(p.label)}</option>`).join('')}</select>
添える言葉（任意。${MAX_NOTE_CHARS} 文字まで）：<input id="renga-note" type="text" size="50" maxlength="${MAX_NOTE_CHARS}"> <button id="renga-go">次の人に回す</button> <span id="renga-msg"></span></p>
<script nonce="${esc(nonce)}">(function(){var g=document.getElementById('renga-go'); if(!g) return;
g.onclick=function(){fetch('/api/renga-pass',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({answer:${JSON.stringify(answerId)},to:document.getElementById('renga-to').value,note:document.getElementById('renga-note').value})}).then(function(r){return r.json();}).then(function(j){var m=document.getElementById('renga-msg'); if(j.ok){m.textContent='回しました。送った記録に出ます。'; g.disabled=true;} else m.textContent='回せませんでした：'+(j.why||j.code);});};})();</script>`;
        }
      }
      return h;
    },
    homeSection() {
      const recv = [...book.receivedRows()].reverse().slice(0, 50);
      const ret = new Set(book.returnedRows().map((r) => r.id));
      const answers = new Map(node.receivedAnswers().map((r) => [r.taskId, r]));
      const grown = [...book.sentRows()].reverse().filter((s) => answers.has(s.id)).slice(0, 50);
      let h = '<h2 id="renga-home-title">連歌・恩送りの記録</h2><p>あなたの画面だけの記録です（書き出し・他の人には出ません）。</p>';
      if (recv.length === 0 && grown.length === 0) return h + '<p id="renga-home-none">まだありません。</p>';
      h += '<ul id="renga-records">';
      for (const g of grown) {
        const a = answers.get(g.id)!;
        h += `<li>あなたが回した種が、${show(whoLabel(node, shortKey(a.peer)), false)} の手で育って戻りました（${esc(fmt(a.at))}）。<a href="/answer/${encodeURIComponent(g.id)}">読む</a></li>`;
      }
      for (const r of recv) {
        const own = ret.has(r.id) ? 'あなたが最初に出した種が、回り回って届きました。' : '回ってきた連歌が届きました。';
        h += `<li>${own}来歴：${show(chainText(node, r.lineage), false)}（${esc(fmt(r.at))}）</li>`;
      }
      return h + '</ul>';
    },
  };
}
