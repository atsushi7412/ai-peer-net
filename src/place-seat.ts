import type { Json } from './canon.ts';
import type { PeerNode } from './node.ts';
import { loadPlaces, mutualPeer, myShort, registerPlaceHandler, savePlaces, sendPlaceNotice } from './place.ts';
import {
  PLACE_GIFT_TYPE, PLACE_ID_RE, PLACE_REPORT_TYPE, type PlaceDef, type PlaceEntry, type RecordLine,
} from './place-types.ts';
import { currentRound, onRecordReceived, registerCmd, registerRecordLines, setGiftCandidateProvider, setSeed, PlaceRoundError, type Cmd } from './place-round.ts';
import { shortKey } from './renga.ts';

export const MAX_GIFT_CHARS = 500;
export const MAX_REPORT_CHARS = 2000;
export const MAX_STORED = 50;
const SHORT_RE = /^[A-Za-z0-9_-]{16}$/;
const chars = (s: string): number => [...s].length;

export interface StoredGift { id: string; who: string; round: number; at: number; text: string; used?: true; lined?: true }
export interface StoredReport { id: string; who: string; about: number; round: number; at: number; text: string; lined?: true }
const giftsOf = (e: PlaceEntry): StoredGift[] => (Array.isArray(e.gifts) ? e.gifts : (e.gifts = [])) as unknown as StoredGift[];
const reportsOf = (e: PlaceEntry): StoredReport[] => (Array.isArray(e.reports) ? e.reports : (e.reports = [])) as unknown as StoredReport[];

export function isNewcomer(def: PlaceDef, short: string): boolean {
  const m = def.members.find((x) => x.short === short);
  return !!m && m.since >= 1 && m.first_round === null;
}
export interface SeatState { newcomer: boolean; roles: ('answer' | 'gift' | 'report')[]; reachable: string[]; unreachable: string[]; lastRecordRound: number | null }
export function seatState(node: PeerNode, dir: string, placeId: string): SeatState | null {
  const e = loadPlaces(dir).places[placeId];
  if (!e) return null;
  const me = myShort(node);
  const reachable: string[] = [], unreachable: string[] = [];
  for (const m of e.def.members) if (m.short !== me) (mutualPeer(node, m.short) ? reachable : unreachable).push(m.short);
  const done = e.rounds.filter((r) => (r.status === 'closed' || r.status === 'rest') && r.missed !== 'no_record').map((r) => r.n);
  return { newcomer: isNewcomer(e.def, me), roles: ['answer', 'gift', 'report'], reachable, unreachable, lastRecordRound: done.length ? Math.max(...done) : null };
}

function roundForSend(e: PlaceEntry, now: number): number {
  const cur = currentRound(e.def, now);
  if (cur < 1) return 1;
  const r = e.rounds.find((x) => x.n === cur);
  return r && r.status === 'open' ? cur : cur + 1;
}

export type SeatSend = { ok: true; sent: string[]; unreachable: string[] } | { ok: false; code: string; why: string };
const SEAT_TEXT: Record<string, string> = {
  P_NO_PLACE: '場が見つかりません', P_NOT_MEMBER: 'この場のメンバーではありません', P_TEXT: '本文が空か、長すぎます', P_NO_PEER: '届く相手がいません（互いに許可した人がいません）', P_NO_ROUND: 'その回はありません',
};
const fail = (code: string): SeatSend => ({ ok: false, code, why: SEAT_TEXT[code] ?? code });

function sendToMembers(node: PeerNode, e: PlaceEntry, payload: { [k: string]: Json }): SeatSend {
  const me = myShort(node);
  const sent: string[] = [], unreachable: string[] = [];
  for (const m of e.def.members) {
    if (m.short === me) continue;
    let ok = false;
    try { ok = sendPlaceNotice(node, m.short, payload) !== null; } catch { ok = false; }
    (ok ? sent : unreachable).push(m.short);
  }
  if (sent.length === 0) return fail('P_NO_PEER');
  return { ok: true, sent, unreachable };
}
function entryFor(node: PeerNode, e: PlaceEntry | undefined): SeatSend | null {
  if (!e) return fail('P_NO_PLACE');
  if (!e.def.members.some((m) => m.short === myShort(node))) return fail('P_NOT_MEMBER');
  return null;
}

export function sendGift(node: PeerNode, dir: string, placeId: string, text: string, now: number, entry?: PlaceEntry): SeatSend {
  const e = entry ?? loadPlaces(dir).places[placeId];
  const bad = entryFor(node, e); if (bad) return bad;
  if (typeof text !== 'string' || text.trim() === '' || chars(text) > MAX_GIFT_CHARS) return fail('P_TEXT');
  return sendToMembers(node, e!, { type: PLACE_GIFT_TYPE, place: { id: placeId, round: roundForSend(e!, now) }, text });
}
export function sendReport(node: PeerNode, dir: string, placeId: string, about: number, text: string, now: number, entry?: PlaceEntry): SeatSend {
  const e = entry ?? loadPlaces(dir).places[placeId];
  const bad = entryFor(node, e); if (bad) return bad;
  if (typeof text !== 'string' || text.trim() === '' || chars(text) > MAX_REPORT_CHARS) return fail('P_TEXT');
  if (!Number.isInteger(about) || about < 1) return fail('P_NO_ROUND');
  return sendToMembers(node, e!, { type: PLACE_REPORT_TYPE, place: { id: placeId, about }, text });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
type T = { id: string; peer: string; at: number; payload: Json };
function receive(node: PeerNode, dir: string, t: T, kind: 'gift' | 'report'): void {
  const p = t.payload;
  if (!isObj(p) || !isObj(p.place) || typeof p.place.id !== 'string' || !PLACE_ID_RE.test(p.place.id) || typeof p.text !== 'string') return;
  const f = loadPlaces(dir);
  const e = f.places[p.place.id];
  if (!e) return;
  const who = shortKey(t.peer);
  if (!e.def.members.some((m) => m.short === who) || who === myShort(node)) return;
  if (!mutualPeer(node, who)) return;
  const text = p.text;
  if (text.trim() === '' || chars(text) > (kind === 'gift' ? MAX_GIFT_CHARS : MAX_REPORT_CHARS)) return;
  if (kind === 'gift') {
    const round = p.place.round;
    if (!Number.isInteger(round) || (round as number) < 1 || (round as number) > 100000) return;
    const list = giftsOf(e);
    if (list.some((g) => g.who === who && g.round === round)) return;
    list.push({ id: t.id, who, round: round as number, at: t.at, text });
    if (list.length > MAX_STORED) list.splice(0, list.length - MAX_STORED);
  } else {
    const about = p.place.about;
    if (!Number.isInteger(about) || (about as number) < 1 || (about as number) > 100000) return;
    const list = reportsOf(e);
    if (list.some((g) => g.who === who && g.about === about)) return;
    list.push({ id: t.id, who, about: about as number, round: 0, at: t.at, text });
    if (list.length > MAX_STORED) list.splice(0, list.length - MAX_STORED);
  }
  savePlaces(dir, f);
}
registerPlaceHandler(PLACE_GIFT_TYPE, (node, dir, t) => receive(node, dir, t, 'gift'));
registerPlaceHandler(PLACE_REPORT_TYPE, (node, dir, t) => receive(node, dir, t, 'report'));

setGiftCandidateProvider((dir, placeId, ctx) => {
  const f = ctx ? null : loadPlaces(dir);
  const e = ctx ? ctx.entry : f!.places[placeId];
  if (!e) return null;
  const g = giftsOf(e).filter((x) => !x.used && (!ctx || mutualPeer(ctx.node, x.who))).sort((a, b) => a.at - b.at)[0];
  if (!g) return null;
  g.used = true;
  if (f) savePlaces(dir, f);
  return { text: g.text, seed_by: g.who };
});

registerRecordLines((_dir, _placeId, _n, entry) => {
  if (!entry) return [];
  const out: RecordLine[] = [];
  for (const g of giftsOf(entry)) if (!g.lined) { g.lined = true; if (!g.used) out.push({ who: g.who, did: 'gift' }); }
  for (const r of reportsOf(entry)) if (!r.lined) { r.lined = true; out.push({ who: r.who, did: 'report', about: r.about }); }
  return out;
});

onRecordReceived((dir, placeId, round) => {
  const f = loadPlaces(dir);
  const e = f.places[placeId];
  if (!e) return;
  let dirty = false;
  for (const l of (round.lines ?? []) as RecordLine[]) {
    if (l.did === 'seed' && l.who !== round.opener) { const g = giftsOf(e).filter((x) => x.who === l.who && !x.used).sort((p, q) => p.at - q.at)[0]; if (g) { g.used = true; g.lined = true; dirty = true; } continue; }
    if (l.did === 'gift') { const g = giftsOf(e).find((x) => x.who === l.who && !x.lined); if (g) { g.lined = true; dirty = true; } }
    else if (l.did === 'report') { const r = reportsOf(e).find((x) => x.who === l.who && x.about === l.about && !x.lined); if (r) { r.lined = true; dirty = true; } }
  }
  if (dirty) savePlaces(dir, f);
});

export function setAutoFromGifts(dir: string, placeId: string, on: boolean): void {
  const f = loadPlaces(dir);
  const e = f.places[placeId];
  if (!e) throw new PlaceRoundError('P_NO_PLACE', '場が見つかりません');
  e.auto_from_gifts = on;
  savePlaces(dir, f);
}
export function seedFromGift(dir: string, placeId: string, idPrefix: string): { who: string } {
  const f = loadPlaces(dir);
  const e = f.places[placeId];
  if (!e) throw new PlaceRoundError('P_NO_PLACE', '場が見つかりません');
  const hit = giftsOf(e).filter((g) => !g.used && idPrefix.length >= 8 && g.id.startsWith(idPrefix));
  if (hit.length !== 1) throw new PlaceRoundError('P_NO_GIFT', hit.length > 1 ? '候補が複数に当たります（もう少し長く）' : '候補が見つかりません（先頭 8 文字以上）');
  const g = hit[0];
  setSeed(dir, placeId, g.text, g.who);
  g.used = true;
  const f2 = loadPlaces(dir);
  const g2 = giftsOf(f2.places[placeId]).find((x) => x.id === g.id);
  if (g2) g2.used = true;
  savePlaces(dir, f2);
  return { who: g.who };
}

export const SEAT_RESULT_FILE = 'place-seat-result.json';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const note = (dir: string, o: Record<string, Json>): void => { try { writeFileSync(join(dir, SEAT_RESULT_FILE), JSON.stringify(o)); } catch { /* 補助 */ } };
registerCmd('gift', (node, dir, entry, c: Cmd, now) => {
  const r = sendGift(node, dir, entry.def.id, c.text ?? '', now, entry);
  note(dir, { at: now, cmd: 'gift', place: entry.def.id, ok: r.ok, ...(r.ok ? { sent: r.sent.length, unreachable: r.unreachable.length } : { code: r.code }) });
});
registerCmd('report', (node, dir, entry, c: Cmd, now) => {
  const r = sendReport(node, dir, entry.def.id, c.about ?? 0, c.text ?? '', now, entry);
  note(dir, { at: now, cmd: 'report', place: entry.def.id, ok: r.ok, ...(r.ok ? { sent: r.sent.length, unreachable: r.unreachable.length } : { code: r.code }) });
});
