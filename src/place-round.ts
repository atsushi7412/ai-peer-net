import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Json } from './canon.ts';
import { makeAskRequest, MAX_ASK_BODY_CHARS } from './ask.ts';
import { MAX_COUNCIL, newBundleId } from './council.ts';
import { declineCodeFromWhy } from './decline.ts';
import type { PeerNode } from './node.ts';
import { inviteMembers, myShort, loadPlaces, mutualPeer, PLACE_TEXT, registerPlaceHandler, savePlaces, sendPlaceNotice, type InviteResult, type PlaceFail, type PlaceNode, type PlaceSend } from './place.ts';
import { normalizeEmail } from './email-directory.ts';
import {
  MIN_PLACE_MEMBERS, PLACE_ID_RE, PLACE_LEAVE_TYPE, PLACE_RECORD_TYPE, type PlaceEntry, type PlaceDef, type PlaceRef, type PlacesFile, type RecordLine, type RoundKind, type RoundState,
} from './place-types.ts';
import { buildRengaPayload, MAX_RENGA_STEPS, parseRenga, RENGA_REQUEST_TYPE, RengaBook, RengaError, requestRenga, shortKey } from './renga.ts';
import { thanksPayload } from './thanks.ts';

export const MAX_SEED_CHARS = 2000;
export const CMD_DIR = 'place-round-queue';
export const MAX_MISSED = 60;
export const MAX_MISSED_SEND = 3;
const DAY = 86400;
const SHORT_RE = /^[A-Za-z0-9_-]{16}$/;
const LINE_DIDS = ['answer', 'seed', 'gift', 'report', 'decline'];
const FIRST_DIDS = ['answer', 'seed', 'gift', 'report'];

export class PlaceRoundError extends Error { code: string; constructor(code: string, msg: string) { super(msg); this.code = code; } }
const perr = (code: string, msg: string): PlaceRoundError => new PlaceRoundError(code, msg);

export const roundAt = (def: PlaceDef, n: number): number => def.start_at + (n - 1) * def.interval_days * DAY;
export function currentRound(def: PlaceDef, now: number): number {
  if (now < def.start_at) return 0;
  return Math.floor((now - def.start_at) / (def.interval_days * DAY)) + 1;
}
export const kindOf = (def: PlaceDef, n: number): RoundKind => def.kinds[(n - 1) % def.kinds.length];
export function openerOf(def: PlaceDef, n: number, gone: ReadonlySet<string> = new Set()): string | null {
  const ms = new Set(def.members.map((m) => m.short));
  const ord = def.order.filter((s) => ms.has(s) && !gone.has(s));
  return ord.length === 0 ? null : ord[(n - 1) % ord.length];
}
export const deadlineOf = (def: PlaceDef, n: number): number => roundAt(def, n) + Math.floor((def.interval_days * DAY) / 2);
export function turnOrderWith(def: PlaceDef, short: string, now: number): string[] | null {
  const ms = new Set(def.members.map((m) => m.short));
  if (!ms.has(short)) return null;
  const ord = def.order.filter((s) => ms.has(s));
  if (ord.includes(short)) return null;
  if (ord.length === 0) return [short];
  const cur = Math.max(1, currentRound(def, now)), L = ord.length;
  const seq = [...Array.from({ length: L }, (_, k) => ord[(cur - 1 + k) % L]), short];
  const out: string[] = new Array(L + 1);
  for (let k = 0; k <= L; k++) out[(cur - 1 + k) % (L + 1)] = seq[k];
  return out;
}
export function orderWithout(def: PlaceDef, short: string, now: number): string[] {
  const ms = new Set(def.members.map((m) => m.short));
  const ord = def.order.filter((s) => ms.has(s));
  if (!ord.includes(short)) return ord;
  const cur = Math.max(1, currentRound(def, now)), L = ord.length;
  const seq = Array.from({ length: L }, (_, k) => ord[(cur - 1 + k) % L]).filter((s) => s !== short);
  const out: string[] = new Array(seq.length);
  for (let k = 0; k < seq.length; k++) out[(cur - 1 + k) % seq.length] = seq[k];
  return out;
}
export function leavePlace(node: PlaceNode, dir: string, placeId: string, send?: PlaceSend): { ok: true; res: InviteResult } | PlaceFail {
  const f = loadPlaces(dir);
  const ent = f.places[placeId] as PlaceEntry | undefined;
  if (!ent || typeof ent.def !== 'object' || ent.def === null) return { ok: false, code: 'P_NO_PLACE', why: PLACE_TEXT.P_NO_PLACE };
  const me = myShort(node), res: InviteResult = { sent: [], unreachable: [] };
  const s: PlaceSend = send ?? ((sh, p) => sendPlaceNotice(node as PeerNode, sh, p) !== null);
  for (const m of ent.def.members) { if (m.short === me) continue; (s(m.short, { type: PLACE_LEAVE_TYPE, place: placeId }) ? res.sent : res.unreachable).push(m.short); }
  delete f.places[placeId];
  const prev = (f as { left?: unknown }).left;
  const left = Array.isArray(prev) ? prev.filter((x): x is string => typeof x === 'string' && PLACE_ID_RE.test(x)) : [];
  if (!left.includes(placeId)) left.push(placeId);
  savePlaces(dir, { ...f, left } as PlacesFile);
  return { ok: true, res };
}
registerPlaceHandler(PLACE_LEAVE_TYPE, (node, dir, t) => {
  const p = t.payload as { place?: unknown } | null;
  if (!p || typeof p.place !== 'string' || !PLACE_ID_RE.test(p.place)) return;
  const f = loadPlaces(dir);
  const ent = f.places[p.place] as PlaceEntry | undefined;
  if (!ent || typeof ent.def !== 'object' || ent.def === null) return;
  const def = ent.def, me = myShort(node), from = t.peer.slice(0, 16);
  if (def.owner !== me || from === me || !def.members.some((m) => m.short === from)) return;
  const order = orderWithout(def, from, node.nowSec());
  if (order.length === 0) return;
  const members = def.members.length - 1 >= MIN_PLACE_MEMBERS ? def.members.filter((m) => m.short !== from) : def.members;
  if (order.length === def.order.length && members.length === def.members.length) return;
  ent.def = { ...def, rev: def.rev + 1, members, order };
  savePlaces(dir, f);
  inviteMembers(node, dir, p.place);
});

export function addPlaceTurn(node: PlaceNode, dir: string, placeId: string, email: string, o: { now?: number; send?: PlaceSend } = {}): { ok: true; place: PlaceDef; res: InviteResult } | PlaceFail {
  const f = loadPlaces(dir);
  const ent = f.places[placeId] as PlaceEntry | undefined;
  if (!ent || typeof ent.def !== 'object' || ent.def === null) return { ok: false, code: 'P_NO_PLACE', why: PLACE_TEXT.P_NO_PLACE };
  const em = normalizeEmail(email);
  if (!em) return { ok: false, code: 'P_BAD_EMAIL', why: PLACE_TEXT.P_BAD_EMAIL };
  const m = ent.def.members.find((x) => x.email === em);
  if (!m) return { ok: false, code: 'P_NOT_MEMBER', why: PLACE_TEXT.P_NOT_MEMBER };
  const order = turnOrderWith(ent.def, m.short, o.now ?? node.nowSec());
  if (!order) return { ok: false, code: 'P_IN_TURN', why: PLACE_TEXT.P_IN_TURN };
  ent.def = { ...ent.def, rev: ent.def.rev + 1, order };
  savePlaces(dir, f);
  const inv = o.send ? inviteMembers(node, dir, placeId, o.send) : inviteMembers(node, dir, placeId);
  return { ok: true, place: ent.def, res: inv.ok ? inv.res : { sent: [], unreachable: [] } };
}


export interface GiftCandidate { text: string; seed_by?: string }
export interface GiftCtx { entry: PlaceEntry; node: PeerNode }
type GiftProvider = (dir: string, placeId: string, ctx?: GiftCtx) => GiftCandidate | null;
let giftProvider: GiftProvider = () => null;
export function setGiftCandidateProvider(fn: GiftProvider): void { giftProvider = fn; }
export function takeGiftCandidate(dir: string, placeId: string, ctx?: GiftCtx): GiftCandidate | null { return giftProvider(dir, placeId, ctx); }
const lineHooks: ((dir: string, placeId: string, n: number, entry?: PlaceEntry) => RecordLine[])[] = [];
export function registerRecordLines(fn: (dir: string, placeId: string, n: number, entry?: PlaceEntry) => RecordLine[]): void { lineHooks.push(fn); }
const receivedHooks: ((dir: string, placeId: string, round: RoundState) => void)[] = [];
export function onRecordReceived(fn: (dir: string, placeId: string, round: RoundState) => void): void { receivedHooks.push(fn); }

export function setSeed(dir: string, placeId: string, text: string, seed_by?: string, nowSec: number = Math.floor(Date.now() / 1000)): void {
  const f = loadPlaces(dir);
  const e = f.places[placeId];
  if (!e) throw perr('P_NO_PLACE', '場が見つかりません');
  if (typeof text !== 'string' || text.trim() === '' || [...text].length > MAX_SEED_CHARS) throw perr('P_TEXT', `種は空でなく ${MAX_SEED_CHARS} 文字までです`);
  if (seed_by !== undefined && !SHORT_RE.test(seed_by)) throw perr('P_TEXT', '贈った人の ID の形が違います');
  e.seed = { text, ...(seed_by ? { seed_by } : {}), at: nowSec };
  savePlaces(dir, f);
}

interface Peer { short: string; sig: string; email: string }
function mutualMembers(node: PeerNode, def: PlaceDef, me: string): Peer[] {
  const out: Peer[] = [];
  for (const m of def.members) {
    if (m.short === me) continue;
    const p = mutualPeer(node, m.short);
    if (p) out.push({ short: m.short, sig: p.sig, email: p.email });
  }
  return out;
}
const cut = (s: string, n: number): string => [...s].slice(0, n).join('');
const hoursOf = (def: PlaceDef): number => Math.max(1, Math.min(72, Math.floor(def.interval_days * 24 / 2)));

export interface TickResult { opened: { place: string; n: number; kind: RoundKind }[]; rested: { place: string; n: number }[]; closed: { place: string; n: number }[]; passed: { place: string; n: number }[]; missed: { place: string; n: number }[] }
export interface TickOpts { book?: RengaBook }
const books = new WeakMap<PeerNode, RengaBook>();
const bookOf = (node: PeerNode, dir: string, o: TickOpts): RengaBook => o.book ?? books.get(node) ?? (books.set(node, new RengaBook(RengaBook.file(dir), { node: node.name })), books.get(node)!);

function placeRef(entry: PlaceEntry, n: number, kind: RoundKind, seed_by?: string): PlaceRef {
  return { id: entry.def.id, round: n, kind, ...(seed_by ? { seed_by } : {}) };
}

function recordTo(node: PeerNode, def: PlaceDef, me: string, n: number, status: 'closed' | 'rest', lines: RecordLine[]): void {
  const payload = { type: PLACE_RECORD_TYPE, place: { id: def.id, round: n }, status, lines } as { [k: string]: Json };
  for (const m of def.members) if (m.short !== me) { try { sendPlaceNotice(node, m.short, payload); } catch { /* 送れなかった相手は飛ばす（記録は補助） */ } }
}

function applyFirst(def: PlaceDef, lines: RecordLine[], n: number): void {
  for (const l of lines) {
    if (!FIRST_DIDS.includes(l.did)) continue;
    const m = def.members.find((x) => x.short === l.who);
    if (m && m.first_round === null) m.first_round = n;
  }
}
function markFirst(def: PlaceDef, lines: RecordLine[]): void {
  for (const l of lines) {
    if (!FIRST_DIDS.includes(l.did)) continue;
    const m = def.members.find((x) => x.short === l.who);
    if (m && m.first_round === null && m.since >= 1) l.first = true;
  }
}

function openRound(node: PeerNode, dir: string, entry: PlaceEntry, n: number, now: number, book: RengaBook): 'opened' | 'rested' | null {
  const def = entry.def;
  if (entry.rounds.some((r) => r.n === n)) return null;
  const me = myShort(node);
  const kind = kindOf(def, n);
  const peers = mutualMembers(node, def, me);
  let seed: { text: string; seed_by?: string } | null = entry.seed ? { text: entry.seed.text, ...(entry.seed.seed_by ? { seed_by: entry.seed.seed_by } : {}) } : null;
  if (!seed && entry.auto_from_gifts && peers.length > 0) seed = takeGiftCandidate(dir, def.id, { entry, node });
  if (!seed || peers.length === 0) {
    const r: RoundState = { n, opener: me, kind, status: 'rest', opened_at: now, closed_at: now, lines: [] };
    entry.rounds.push(r);
    recordTo(node, def, me, n, 'rest', []);
    return 'rested';
  }
  const ref = placeRef(entry, n, kind, seed.seed_by);
  const title = cut(`${def.name} 第${n}回`, 200);
  const body = cut(seed.text, MAX_ASK_BODY_CHARS);
  const r: RoundState = { n, opener: me, kind, status: 'open', opened_at: now, task_ids: [], ...(seed.seed_by ? { seed_by: seed.seed_by } : {}) };
  if (kind === 'council') {
    const bundle = newBundleId();
    const payload = { ...makeAskRequest({ title, body }), bundle, place: ref } as { [k: string]: Json };
    const ids: string[] = [];
    for (const p of peers.slice(0, MAX_COUNCIL)) {
      try { ids.push(node.draftRequest(p.sig, payload, hoursOf(def) * 3600)); } catch { /* 1 人だけ出せなかった：残りは出す */ }
    }
    if (ids.length === 0) return null;
    r.bundle = bundle; r.task_ids = ids;
  } else {
    const ord = def.order.filter((s) => peers.some((p) => p.short === s));
    const at = ord.indexOf(me);
    const rotated = at >= 0 ? [...ord.slice(at + 1), ...ord.slice(0, at)] : ord;
    const chain = [...rotated, ...peers.map((p) => p.short).filter((s) => !rotated.includes(s))].slice(0, MAX_RENGA_STEPS);
    const first = peers.find((p) => p.short === chain[0])!;
    const payload = {
      type: RENGA_REQUEST_TYPE,
      prev: { type: 'saikaku.place.seed', text: cut(seed.text, 4000), ai_generated: false },
      lineage: [{ asker: me, answerer: me, at: now }],
      place: ref,
    } as { [k: string]: Json };
    const res = requestRenga(node, book, first.email, payload, hoursOf(def));
    if (!res.ok) return null;
    r.task_ids = [res.id]; r.chain = chain; r.asked = [first.short]; r.cur = payload; r.results = [];
  }
  entry.rounds.push(r);
  if (entry.seed) entry.seed = null;
  return 'opened';
}

const addRound = (entry: PlaceEntry, r: RoundState): void => { entry.rounds.push(r); entry.rounds.sort((a, b) => a.n - b.n); };
function askedIn(node: PeerNode, placeId: string): Set<number> {
  const out = new Set<number>();
  for (const q of node.receivedRequests()) {
    try { const p = (JSON.parse(q.payload) as { place?: { id?: unknown; round?: unknown } }).place; if (p && p.id === placeId && Number.isInteger(p.round)) out.add(p.round as number); } catch { /* 読めない依頼は数えない */ }
  }
  return out;
}
function markMissed(node: PeerNode, entry: PlaceEntry, cur: number, now: number): { ns: number[]; dirty: boolean } {
  const def = entry.def, me = myShort(node);
  const ms = new Set(def.members.map((m) => m.short));
  const order = def.order.filter((s) => ms.has(s));
  const ns: number[] = [];
  let w = entry.watch, dirty = false;
  if (!w || !Number.isInteger(w.done) || !Array.isArray(w.order)) {
    w = def.rev === 1 ? { done: 0, order } : { done: Math.max(0, cur - 1), order };
    dirty = true;
  }
  if (cur - 1 > w.done) {
    const since = def.members.find((m) => m.short === me)?.since ?? 0;
    const lost: number[] = [];
    for (let n = Math.max(w.done + 1, since, cur - MAX_MISSED); n < cur; n++) if (!entry.rounds.some((r) => r.n === n)) lost.push(n);
    const asked = lost.length > 0 ? askedIn(node, def.id) : new Set<number>();
    const own: number[] = [];
    for (const n of lost) {
      const opener = w.order.length > 0 ? w.order[(n - 1) % w.order.length] : openerOf(def, n);
      if (!opener) continue;
      const mine = opener === me && openerOf(def, n) === me;
      if (!mine && asked.has(n)) continue;
      addRound(entry, { n, opener, kind: kindOf(def, n), status: 'rest', opened_at: roundAt(def, n), closed_at: now, lines: [], missed: mine ? 'not_opened' : 'no_record' });
      ns.push(n);
      if (mine) own.push(n);
    }
    for (const n of own.slice(-MAX_MISSED_SEND)) recordTo(node, def, me, n, 'rest', []);
    w = { done: cur - 1, order: w.order }; dirty = true;
  }
  if (JSON.stringify(w.order) !== JSON.stringify(order)) { w = { done: w.done, order }; dirty = true; }
  if (dirty) entry.watch = w;
  return { ns, dirty };
}

function closeRound(node: PeerNode, dir: string, entry: PlaceEntry, r: RoundState, now: number, lines: RecordLine[]): void {
  const def = entry.def, me = myShort(node);
  const all: RecordLine[] = [];
  all.push({ who: me, did: 'seed' });
  if (typeof r.seed_by === 'string' && r.seed_by !== me) all.push({ who: r.seed_by, did: 'seed' });
  all.push(...lines);
  for (const fn of lineHooks) { try { all.push(...fn(dir, def.id, r.n, entry)); } catch { /* 補助の行が読めなくても結ぶ */ } }
  markFirst(def, all);
  const text = `第${r.n}回、${cut(def.name, 80)}に寄せてくださって、ありがとうございます。`;
  const thanked = new Set<string>();
  for (const l of all) if (l.did === 'answer' && l.who !== me && !thanked.has(l.who)) { thanked.add(l.who); try { sendPlaceNotice(node, l.who, thanksPayload(text)); } catch { /* 飛ばす */ } }
  recordTo(node, def, me, r.n, 'closed', all);
  applyFirst(def, all, r.n);
  r.status = 'closed'; r.closed_at = now; r.lines = all;
}

type Outcome = { kind: 'answered'; answerId: string } | { kind: 'declined'; code: string } | { kind: 'dead' } | { kind: 'pending' };
function outcomeOf(node: PeerNode, id: string): Outcome {
  const t = node.tasks.get(id);
  if (!t) return { kind: 'pending' };
  const dc = declineCodeFromWhy(t.history.at(-1)?.why);
  if (dc) return { kind: 'declined', code: dc };
  const a = node.receivedAnswer(id);
  if (t.state === 'completed' && a) {
    try { const p = JSON.parse(a.payload) as { type?: unknown }; if (p && p.type === 'saikaku.answer.deferred') return { kind: 'dead' }; } catch { /* 読めない本文は答えとして数える */ }
    return { kind: 'answered', answerId: id };
  }
  if (['expired', 'canceled', 'failed', 'rejected'].includes(t.state)) return { kind: 'dead' };
  return { kind: 'pending' };
}

function tickCouncil(node: PeerNode, dir: string, entry: PlaceEntry, r: RoundState, now: number): boolean {
  const c = r.bundle ? node.council(r.bundle)[0] : undefined;
  const late = now >= deadlineOf(entry.def, r.n);
  if (c && c.counts.pending > 0 && !late) return false;
  if (!c && !late) return false;
  const lines: RecordLine[] = [];
  for (const it of c?.items ?? []) {
    const who = shortKey(it.peer);
    if (it.kind === 'answered') lines.push({ who, did: 'answer' });
    else if (it.kind === 'declined') lines.push({ who, did: 'decline', code: (it.code ?? 'unknown').slice(0, 40) });
  }
  closeRound(node, dir, entry, r, now, lines);
  return true;
}

function tickRenga(node: PeerNode, dir: string, entry: PlaceEntry, r: RoundState, now: number, book: RengaBook): 'passed' | 'closed' | null {
  const def = entry.def;
  const ids = (r.task_ids ?? []) as string[];
  const results = (r.results ?? []) as RecordLine[];
  const late = now >= deadlineOf(def, r.n);
  const last = ids.at(-1);
  const out = last ? outcomeOf(node, last) : ({ kind: 'dead' } as Outcome);
  if (out.kind === 'pending') {
    if (!late) return null;
    closeRound(node, dir, entry, r, now, results); return 'closed';
  }
  const who = (() => { const t = node.tasks.get(last!); return t ? shortKey(t.peer) : null; })();
  if (who && !results.some((x) => x.who === who)) {
    if (out.kind === 'answered') results.push({ who, did: 'answer' });
    else if (out.kind === 'declined') results.push({ who, did: 'decline', code: out.code.slice(0, 40) });
  }
  r.results = results;
  if (late) { closeRound(node, dir, entry, r, now, results); return 'closed'; }
  const asked = (r.asked ?? []) as string[];
  const chain = (r.chain ?? []) as string[];
  for (const next of chain.filter((s) => !asked.includes(s))) {
    const p = mutualPeer(node, next);
    asked.push(next);
    if (!p) continue;
    let payload: { [k: string]: Json };
    try {
      if (out.kind === 'answered') {
        const ans = node.receivedAnswer(out.answerId)!;
        payload = { ...buildRengaPayload({ answerPayload: ans.payload, answerPeerSig: ans.peer, answerAt: ans.at, mySig: node.identity.pub.sig, prevLineage: book.lineageOfSent(out.answerId) }), place: (r.cur as { place: Json }).place } as { [k: string]: Json };
      } else payload = r.cur as { [k: string]: Json };
    } catch (e) {
      if (e instanceof RengaError && e.code === 'R_STEPS') break;
      continue;
    }
    if (!parseRenga(payload)) continue;
    const res = requestRenga(node, book, p.email, payload, hoursOf(def));
    if (res.ok) { ids.push(res.id); r.task_ids = ids; r.asked = asked; r.cur = payload; return 'passed'; }
  }
  r.asked = asked;
  closeRound(node, dir, entry, r, now, results);
  return 'closed';
}

export interface Cmd { cmd: string; place: string; text?: string; about?: number }
type CmdFn = (node: PeerNode, dir: string, entry: PlaceEntry, c: Cmd, now: number) => void;
const cmdFns = new Map<string, CmdFn>();
export function registerCmd(name: string, fn: CmdFn): void { cmdFns.set(name, fn); }
function takeCmds(dir: string): Cmd[] {
  const d = join(dir, CMD_DIR);
  if (!existsSync(d)) return [];
  const out: Cmd[] = [];
  for (const name of readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
    const f = join(d, name), t = join(d, `${name.slice(0, -5)}.taking`);
    try { renameSync(f, t); } catch { continue; }
    try { const j = JSON.parse(readFileSync(t, 'utf8')) as Cmd; if ((j.cmd === 'open' || j.cmd === 'close' || cmdFns.has(j.cmd)) && typeof j.place === 'string') out.push(j); } catch { /* 読めない指示は捨てる */ }
    try { rmSync(t); } catch { /* 残っても拾わない */ }
  }
  return out;
}
type PreTick = (node: PeerNode, dir: string, now: number) => void;
const preTicks: PreTick[] = [];
export function registerPreTick(fn: PreTick): void { if (!preTicks.includes(fn)) preTicks.push(fn); }
export function queueCmd(dir: string, cmd: Cmd): void {
  const d = join(dir, CMD_DIR); mkdirSync(d, { recursive: true });
  const f = join(d, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify(cmd)); renameSync(`${f}.tmp`, f);
}

export function placeTick(node: PeerNode, dir: string, now: number, opts: TickOpts = {}): TickResult {
  const res: TickResult = { opened: [], rested: [], closed: [], passed: [], missed: [] };
  for (const fn of preTicks) { try { fn(node, dir, now); } catch (e) { try { node.reportError('place_write', e); } catch { /* 握る */ } } }
  const f: PlacesFile = loadPlaces(dir);
  const ids = Object.keys(f.places);
  const cmds = takeCmds(dir);
  if (ids.length === 0) return res;
  const book = bookOf(node, dir, opts);
  const me = myShort(node);
  let dirty = false;
  for (const id of ids) {
    const entry = f.places[id];
    if (!entry || !PLACE_ID_RE.test(id) || !entry.def || !Array.isArray(entry.rounds)) continue;
    const def = entry.def;
    const cur = currentRound(def, now);
    const forced = cmds.filter((c) => c.place === id);
    for (const c of forced) { const fn = cmdFns.get(c.cmd); if (fn) { try { fn(node, dir, entry, c, now); dirty = true; } catch (e) { try { node.reportError('place_cmd', e); } catch { /* 握る */ } } } }
    if (forced.some((c) => c.cmd === 'close')) {
      for (const r of entry.rounds.filter((x) => x.status === 'open' && x.opener === me)) {
        const lines = r.kind === 'council' ? councilLines(node, r) : ((r.results ?? []) as RecordLine[]);
        closeRound(node, dir, entry, r, now, lines); res.closed.push({ place: id, n: r.n }); dirty = true;
      }
    }
    try { const k = markMissed(node, entry, cur, now); for (const m of k.ns) res.missed.push({ place: id, n: m }); if (k.dirty) dirty = true; }
    catch (e) { try { node.reportError('place_missed', e); } catch { /* 握る */ } }
    const n = forced.some((c) => c.cmd === 'open') ? Math.max(cur, 1) : cur;
    if (n >= 1 && !entry.rounds.some((r) => r.n === n) && (forced.some((c) => c.cmd === 'open') || openerOf(def, n) === me)) {
      const k = openRound(node, dir, entry, n, now, book);
      if (k === 'opened') { res.opened.push({ place: id, n, kind: kindOf(def, n) }); dirty = true; }
      else if (k === 'rested') { res.rested.push({ place: id, n }); dirty = true; }
    }
    for (const r of entry.rounds.filter((x) => x.status === 'open' && x.opener === me)) {
      try {
        if (r.kind === 'council') { if (tickCouncil(node, dir, entry, r, now)) { res.closed.push({ place: id, n: r.n }); dirty = true; } }
        else { const k = tickRenga(node, dir, entry, r, now, book); if (k === 'passed') { res.passed.push({ place: id, n: r.n }); dirty = true; } else if (k === 'closed') { res.closed.push({ place: id, n: r.n }); dirty = true; } }
      } catch (e) { try { node.reportError('place_round', e); } catch { /* 握る */ } }
    }
  }
  if (dirty) savePlaces(dir, f);
  return res;
}
function councilLines(node: PeerNode, r: RoundState): RecordLine[] {
  const c = r.bundle ? node.council(r.bundle)[0] : undefined;
  const lines: RecordLine[] = [];
  for (const it of c?.items ?? []) {
    const who = shortKey(it.peer);
    if (it.kind === 'answered') lines.push({ who, did: 'answer' });
    else if (it.kind === 'declined') lines.push({ who, did: 'decline', code: (it.code ?? 'unknown').slice(0, 40) });
  }
  return lines;
}

function parseLines(v: unknown, def: PlaceDef): RecordLine[] | null {
  if (!Array.isArray(v) || v.length > 40) return null;
  const out: RecordLine[] = [];
  for (const x of v) {
    if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (typeof o.who !== 'string' || !SHORT_RE.test(o.who) || typeof o.did !== 'string' || !LINE_DIDS.includes(o.did)) return null;
    const l: RecordLine = { who: o.who, did: o.did as RecordLine['did'] };
    if (Number.isInteger(o.about) && (o.about as number) >= 1) l.about = o.about as number;
    if (typeof o.code === 'string' && o.code.length <= 40) l.code = o.code;
    if (o.first === true) l.first = true;
    out.push(l);
  }
  void def;
  return out;
}

registerPlaceHandler(PLACE_RECORD_TYPE, (node, dir, t) => {
  const p = t.payload as { [k: string]: unknown } | null;
  if (!p || typeof p !== 'object') return;
  const pl = p.place as { id?: unknown; round?: unknown } | undefined;
  if (!pl || typeof pl.id !== 'string' || !PLACE_ID_RE.test(pl.id) || !Number.isInteger(pl.round) || (pl.round as number) < 1 || (pl.round as number) > 100000) return;
  if (p.status !== 'closed' && p.status !== 'rest') return;
  const f = loadPlaces(dir);
  const entry = f.places[pl.id];
  if (!entry) return;
  const def = entry.def, n = pl.round as number;
  const sender = shortKey(t.peer);
  if (!def.members.some((m) => m.short === sender)) return;
  if (openerOf(def, n) !== sender) {
    try { node.reportError(`place_record_not_opener:${sender.slice(0, 8)}`, { name: 'PlaceRecord', code: 'not_opener' }); } catch { /* 補助 */ }
    return;
  }
  const lines = parseLines(p.lines, def);
  if (!lines) return;
  const known = lines.filter((l) => def.members.some((m) => m.short === l.who));
  const old = entry.rounds.find((r) => r.n === n);
  const guess = old?.missed === 'no_record';
  if (old && !guess && old.opener !== sender) return;
  if (old && !guess && (old.status === 'closed' || old.status === 'rest')) return;
  const r: RoundState = { ...(old && !guess ? old : {}), n, opener: sender, kind: kindOf(def, n), status: p.status, opened_at: old?.opened_at ?? roundAt(def, n), closed_at: t.at, lines: known };
  if (old) entry.rounds[entry.rounds.indexOf(old)] = r; else addRound(entry, r);
  applyFirst(def, known, n);
  savePlaces(dir, f);
  for (const h of receivedHooks) { try { h(dir, pl.id, r); } catch { /* 補助 */ } }
});
