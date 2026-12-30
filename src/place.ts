import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Json } from './canon.ts';
import type { PeerNode } from './node.ts';
import { THANKS_TTL_SEC } from './thanks.ts';
import { allowedList, allowEmail, readMyEmail, syncAllowed } from './allow.ts';
import { normalizeEmail, type EmailDirectory } from './email-directory.ts';
import {
  MAX_PLACE_MEMBERS, MIN_PLACE_MEMBERS, PLACES_FILE, PLACE_ID_RE, PLACE_INVITE_TYPE,
  type PlaceDef, type PlaceEntry, type PlaceMember, type PlacesFile, type RoundKind,
} from './place-types.ts';

export type PlaceNode = Pick<PeerNode, 'identity' | 'ledger' | 'nowSec'>;
const SHORT_LEN = 16;
const SHORT_RE = /^[A-Za-z0-9_-]{16}$/;
const isObj = (v: unknown): v is Record<string, Json> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function loadPlaces(dir: string): PlacesFile {
  const f = join(dir, PLACES_FILE);
  if (!existsSync(f)) return { v: 1, places: {} };
  const j = JSON.parse(readFileSync(f, 'utf8')) as unknown;
  if (!isObj(j)) throw new Error('places.json が不正です');
  const places = isObj(j.places) ? j.places : {};
  return { ...j, v: 1, places } as PlacesFile;
}
export function savePlaces(dir: string, f: PlacesFile): void {
  mkdirSync(dir, { recursive: true });
  const dst = join(dir, PLACES_FILE), tmp = `${dst}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n');
  renameSync(tmp, dst);
}
export function watchFrom(def: PlaceDef, now: number): { done: number; order: string[] } {
  const cur = now < def.start_at ? 0 : Math.floor((now - def.start_at) / (def.interval_days * 86400)) + 1;
  return { done: Math.max(0, cur - 1), order: [...def.order] };
}
export const newPlaceId = (): string => `p-${randomBytes(8).toString('hex')}`;
export const myShort = (node: PlaceNode): string => node.identity.pub.sig.slice(0, SHORT_LEN);

export function mutualPeer(node: PlaceNode, short: string): { sig: string; email: string } | null {
  if (typeof short !== 'string' || short.length < SHORT_LEN) return null;
  const now = node.nowSec();
  const e = node.ledger.list().find((x) => x.sig.startsWith(short) && !x.revoked && x.verified && (x.expires === null || now < x.expires));
  return e ? { sig: e.sig, email: e.label } : null;
}

type PlaceFn = (node: PeerNode, dir: string, t: { id: string; peer: string; at: number; payload: Json }) => void;
const handlers = new Map<string, PlaceFn>();
export function registerPlaceHandler(type: string, fn: PlaceFn): void { handlers.set(type, fn); }
const attached = new WeakSet<PeerNode>();
export function attachPlaces(node: PeerNode, dir: string, outboxMs: number | null = 1000): void {
  if (attached.has(node)) return;
  attached.add(node);
  if (outboxMs !== null) { const t = setInterval(() => { try { drainPlaceOutbox(node, dir); } catch { /* 次の周期で */ } }, outboxMs); t.unref(); }
  node.addThanksListener((t) => {
    const p = t.payload;
    if (!isObj(p) || typeof p.type !== 'string' || !p.type.startsWith('saikaku.place.')) return;
    const fn = handlers.get(p.type);
    if (!fn) return;
    try { fn(node, dir, { id: t.id, peer: t.peer, at: t.at, payload: t.payload }); } catch { /* 場の知らせの不具合で、受け取りを止めない */ }
  });
}
export const placeOutboxDir = (dir: string): string => join(dir, 'place-outbox');
export function queuePlaceNotice(node: PlaceNode, dir: string, short: string, payload: { [k: string]: Json }): boolean {
  if (!mutualPeer(node, short)) return false;
  const d = placeOutboxDir(dir); mkdirSync(d, { recursive: true });
  const f = join(d, `${Date.now()}-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify({ short, payload })); renameSync(`${f}.tmp`, f);
  return true;
}
export function drainPlaceOutbox(node: PeerNode, dir: string): number {
  const d = placeOutboxDir(dir);
  if (!existsSync(d)) return 0;
  let n = 0;
  for (const name of readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
    const f = join(d, name);
    try {
      const j = JSON.parse(readFileSync(f, 'utf8')) as { short?: unknown; payload?: unknown };
      if (typeof j.short === 'string' && isObj(j.payload) && typeof j.payload.type === 'string' && j.payload.type.startsWith('saikaku.place.') && sendPlaceNotice(node, j.short, j.payload)) n++;
    } catch { /* 壊れた物は捨てる */ }
    try { rmSync(f); } catch { /* 次の周期で */ }
  }
  return n;
}
export function sendPlaceNotice(node: PeerNode, short: string, payload: { [k: string]: Json }): string | null {
  const m = mutualPeer(node, short);
  if (!m) return null;
  try { return node.draftThanksPayload(m.sig, payload, null, THANKS_TTL_SEC); } catch { return null; }
}

export type PlaceFail = { ok: false; code: string; why: string };
const fail = (code: string, why: string): PlaceFail => ({ ok: false, code, why });
export const PLACE_TEXT: Record<string, string> = {
  P_NO_SELF_EMAIL: '自分のメールアドレスが分かりません（run --email で登録してください）',
  P_BAD_EMAIL: 'メールアドレスの形が違います',
  P_MEMBER_COUNT: `場の人は自分を含めて ${MIN_PLACE_MEMBERS}〜${MAX_PLACE_MEMBERS} 人です`,
  P_NOT_ALLOWED: '許可していない（または取り消した）相手は、場のメンバーにできません',
  P_BAD_ORDER: '番の順は、メンバーの中から選んでください',
  P_BAD_KINDS: '回の種類は council・renga の並びです',
  P_BAD_INTERVAL: '間隔（日）は 1 以上の整数です',
  P_BAD_START: '1回目の時刻が読めません',
  P_NO_PLACE: 'その場がありません',
  P_ALREADY: 'すでにメンバーです',
  P_NOT_MEMBER: '場のメンバーではありません（先に place add で足してください）',
  P_IN_TURN: 'すでに番の順にいます',
};
const KINDS: readonly string[] = ['council', 'renga'];

export interface NewPlaceOpts { name: string; members: string[]; order?: string[]; intervalDays: number; kinds: string[]; startAt: number; selfEmail?: string }
export type NewPlaceResult = { ok: true; place: PlaceDef } | PlaceFail;
export function createPlace(node: PlaceNode, dir: string, o: NewPlaceOpts): NewPlaceResult {
  const selfEmail = readMyEmail(dir) ?? normalizeEmail(o.selfEmail ?? '');
  if (!selfEmail) return fail('P_NO_SELF_EMAIL', PLACE_TEXT.P_NO_SELF_EMAIL);
  const name = String(o.name ?? '').trim();
  if (name === '' || [...name].length > 60) return fail('P_BAD_NAME', '場の名前は 1〜60 文字です');
  if (!Array.isArray(o.kinds) || o.kinds.length === 0 || o.kinds.some((k) => !KINDS.includes(k))) return fail('P_BAD_KINDS', PLACE_TEXT.P_BAD_KINDS);
  if (!Number.isInteger(o.intervalDays) || o.intervalDays < 1 || o.intervalDays > 366) return fail('P_BAD_INTERVAL', PLACE_TEXT.P_BAD_INTERVAL);
  if (!Number.isInteger(o.startAt) || o.startAt <= 0) return fail('P_BAD_START', PLACE_TEXT.P_BAD_START);
  const me = myShort(node);
  const members: PlaceMember[] = [{ email: selfEmail, short: me, since: 0, first_round: null }];
  for (const raw of o.members) {
    const em = normalizeEmail(raw);
    if (!em) return fail('P_BAD_EMAIL', PLACE_TEXT.P_BAD_EMAIL);
    if (em === selfEmail || members.some((m) => m.email === em)) continue;
    const e = node.ledger.list().find((x) => x.label === em && !x.revoked && x.verified);
    if (!e) return fail('P_NOT_ALLOWED', `${PLACE_TEXT.P_NOT_ALLOWED}：${em}`);
    members.push({ email: em, short: e.sig.slice(0, SHORT_LEN), since: 0, first_round: null });
  }
  if (members.length < MIN_PLACE_MEMBERS || members.length > MAX_PLACE_MEMBERS) return fail('P_MEMBER_COUNT', PLACE_TEXT.P_MEMBER_COUNT);
  let order = members.map((m) => m.short);
  if (o.order) {
    order = [];
    for (const raw of o.order) {
      const em = normalizeEmail(raw);
      const m = members.find((x) => x.email === em);
      if (!m || order.includes(m.short)) return fail('P_BAD_ORDER', PLACE_TEXT.P_BAD_ORDER);
      order.push(m.short);
    }
    if (order.length === 0) return fail('P_BAD_ORDER', PLACE_TEXT.P_BAD_ORDER);
  }
  const def: PlaceDef = { id: newPlaceId(), name, rev: 1, owner: me, members, order, interval_days: o.intervalDays, kinds: o.kinds as RoundKind[], start_at: o.startAt };
  const f = loadPlaces(dir);
  f.places[def.id] = { def, rounds: [], seed: null, auto_from_gifts: true, watch: watchFrom(def, node.nowSec()) };
  savePlaces(dir, f);
  return { ok: true, place: def };
}

export function getPlace(dir: string, id: string): PlaceEntry | null {
  const e = loadPlaces(dir).places[id];
  return isObj(e) && isObj((e as PlaceEntry).def) ? (e as PlaceEntry) : null;
}

export type PlaceSend = (short: string, payload: { [k: string]: Json }) => boolean;
export interface InviteResult { sent: string[]; unreachable: string[] }
export function inviteMembers(node: PlaceNode, dir: string, placeId: string, send: PlaceSend = (s, p) => sendPlaceNotice(node as PeerNode, s, p) !== null): { ok: true; res: InviteResult } | PlaceFail {
  const ent = getPlace(dir, placeId);
  if (!ent) return fail('P_NO_PLACE', PLACE_TEXT.P_NO_PLACE);
  const me = myShort(node), res: InviteResult = { sent: [], unreachable: [] };
  for (const m of ent.def.members) {
    if (m.short === me) continue;
    const ok = send(m.short, { type: PLACE_INVITE_TYPE, place: ent.def });
    (ok ? res.sent : res.unreachable).push(m.short);
  }
  return { ok: true, res };
}

export function parsePlaceDef(x: unknown): PlaceDef | null {
  if (!isObj(x)) return null;
  const d = x as Record<string, Json>;
  if (typeof d.id !== 'string' || !PLACE_ID_RE.test(d.id)) return null;
  if (typeof d.name !== 'string' || d.name.trim() === '' || [...d.name].length > 60) return null;
  if (!Number.isInteger(d.rev) || (d.rev as number) < 1) return null;
  if (typeof d.owner !== 'string' || !SHORT_RE.test(d.owner)) return null;
  if (!Array.isArray(d.members) || d.members.length < MIN_PLACE_MEMBERS || d.members.length > MAX_PLACE_MEMBERS) return null;
  const shorts = new Set<string>();
  for (const m of d.members) {
    if (!isObj(m) || typeof m.email !== 'string' || !normalizeEmail(m.email) || typeof m.short !== 'string' || !SHORT_RE.test(m.short) || shorts.has(m.short)) return null;
    if (!Number.isInteger(m.since) || (m.since as number) < 0) return null;
    if (m.first_round !== null && m.first_round !== undefined && !Number.isInteger(m.first_round)) return null;
    shorts.add(m.short);
  }
  if (!shorts.has(d.owner)) return null;
  if (!Array.isArray(d.order) || d.order.length === 0 || d.order.some((s) => typeof s !== 'string' || !shorts.has(s)) || new Set(d.order).size !== d.order.length) return null;
  if (!Number.isInteger(d.interval_days) || (d.interval_days as number) < 1 || (d.interval_days as number) > 366) return null;
  if (!Array.isArray(d.kinds) || d.kinds.length === 0 || d.kinds.some((k) => typeof k !== 'string' || !KINDS.includes(k))) return null;
  if (!Number.isInteger(d.start_at) || (d.start_at as number) <= 0) return null;
  return d as PlaceDef;
}

function onInvite(node: PeerNode, dir: string, t: { peer: string; payload: Json }): void {
  const p = t.payload;
  if (!isObj(p)) return;
  const def = parsePlaceDef(p.place);
  if (!def) return;
  const me = myShort(node), from = t.peer.slice(0, SHORT_LEN);
  if (!def.members.some((m) => m.short === me)) return;
  if (!def.members.some((m) => m.short === from)) return;
  const f = loadPlaces(dir);
  if (Array.isArray((f as { left?: unknown }).left) && ((f as { left: unknown[] }).left).includes(def.id)) return;
  const old = f.places[def.id] as PlaceEntry | undefined;
  if (old && isObj(old.def)) {
    if (old.def.rev >= def.rev) return;
    if (!old.def.members.some((m) => m.short === from)) return;
    for (const m of def.members) { const om = old.def.members.find((x) => x.short === m.short); m.first_round = om ? (om.first_round ?? null) : null; }
    f.places[def.id] = { ...old, def };
  } else {
    for (const m of def.members) m.first_round = null;
    f.places[def.id] = { def, rounds: [], seed: null, auto_from_gifts: true, watch: watchFrom(def, node.nowSec()) };
  }
  savePlaces(dir, f);
}
registerPlaceHandler(PLACE_INVITE_TYPE, (node, dir, t) => onInvite(node, dir, t));

export function addPlaceMember(node: PlaceNode, dir: string, placeId: string, email: string, o: { since?: number; send?: PlaceSend } = {}): { ok: true; place: PlaceDef; res: InviteResult } | PlaceFail {
  const f = loadPlaces(dir);
  const ent = f.places[placeId] as PlaceEntry | undefined;
  if (!ent || !isObj(ent.def)) return fail('P_NO_PLACE', PLACE_TEXT.P_NO_PLACE);
  const em = normalizeEmail(email);
  if (!em) return fail('P_BAD_EMAIL', PLACE_TEXT.P_BAD_EMAIL);
  if (ent.def.members.some((m) => m.email === em)) return fail('P_ALREADY', PLACE_TEXT.P_ALREADY);
  if (ent.def.members.length >= MAX_PLACE_MEMBERS) return fail('P_MEMBER_COUNT', PLACE_TEXT.P_MEMBER_COUNT);
  const e = node.ledger.list().find((x) => x.label === em && !x.revoked && x.verified);
  if (!e) return fail('P_NOT_ALLOWED', `${PLACE_TEXT.P_NOT_ALLOWED}：${em}`);
  const lastRound = (Array.isArray(ent.rounds) ? ent.rounds : []).reduce((n, r) => Math.max(n, Number(r?.n) || 0), 0);
  const since = Number.isInteger(o.since) && (o.since as number) >= 0 ? (o.since as number) : lastRound + 1;
  ent.def = { ...ent.def, rev: ent.def.rev + 1, members: [...ent.def.members, { email: em, short: e.sig.slice(0, SHORT_LEN), since, first_round: null }] };
  savePlaces(dir, f);
  const inv = inviteMembers(node, dir, placeId, o.send);
  return { ok: true, place: ent.def, res: inv.ok ? inv.res : { sent: [], unreachable: [] } };
}

export interface AllowRow { email: string; short: string; status: 'allowed' | 'already' | 'self' | 'pending' | 'failed'; code?: string }
export interface AllowPlaceOpts { directory: EmailDirectory; relay: string; selfEmail?: string | null; selfSig?: string }
export async function allowPlaceMembers(node: PlaceNode, dir: string, placeId: string, o: AllowPlaceOpts): Promise<{ ok: true; rows: AllowRow[] } | PlaceFail> {
  const ent = getPlace(dir, placeId);
  if (!ent) return fail('P_NO_PLACE', PLACE_TEXT.P_NO_PLACE);
  const me = myShort(node), selfSig = o.selfSig ?? node.identity.pub.sig;
  const selfEmail = o.selfEmail ?? readMyEmail(dir);
  const rows: AllowRow[] = [];
  const now = (): number => node.nowSec();
  for (const m of ent.def.members) {
    const email = normalizeEmail(m.email);
    if (m.short === me || (email && selfEmail && email === selfEmail)) { rows.push({ email: m.email, short: m.short, status: 'self' }); continue; }
    if (!email) { rows.push({ email: m.email, short: m.short, status: 'failed', code: 'A_BAD_EMAIL' }); continue; }
    const listed = allowedList(dir).some((x) => x.email === email && x.allowed && !x.pending);
    const inLedger = node.ledger.list().some((x) => x.label === email && !x.revoked && x.verified);
    if (listed || inLedger) { rows.push({ email, short: m.short, status: 'already' }); continue; }
    const r = await allowEmail(dir, email, o.directory, { selfSig, selfEmail: selfEmail ?? null, relay: o.relay, nowSec: now() });
    if (!r.ok) rows.push({ email, short: m.short, status: 'failed', code: r.code });
    else rows.push({ email, short: m.short, status: r.pending ? 'pending' : 'allowed' });
  }
  try { syncAllowed(node.ledger, dir, { selfSig, relay: o.relay, nowSec: now() }); } catch { /* run が1秒ごとに反映する */ }
  return { ok: true, rows };
}
