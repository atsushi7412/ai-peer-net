import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Json } from './canon.ts';
import type { Body } from './envelope.ts';
import { Reject } from './errors.ts';
import { checkResponseMarks } from './marks.ts';

export const SHORT_LEN = 16;
export const REACH_HOPS_MAX = 2;
export const REACH_FANOUT = 3;
export const REACH_APPEND_MAX = 3;
export const MAX_LABEL_CHARS = 40;
export const RELAY_ANSWER_TYPE = 'saikaku.relay.answer';
export const FORWARDABLE_TYPES: readonly string[] = ['saikaku.experience.request', 'saikaku.introduce.request'];
const ID_RE = /^[0-9a-f]{64}$/;

export const short16 = (sig: string): string => sig.slice(0, SHORT_LEN);
const isObj = (v: unknown): v is { [k: string]: Json } => typeof v === 'object' && v !== null && !Array.isArray(v);
const chars = (s: string): number => [...s].length;

export interface Reach { hops_max: number; hop: 1 | 2; origin?: string; via?: string }
export function parseReach(payload: unknown): Reach | null {
  if (!isObj(payload) || !isObj(payload.reach)) return null;
  const r = payload.reach;
  if (r.hops_max !== REACH_HOPS_MAX) return null;
  const hop = r.hop === undefined ? 1 : r.hop;
  if (hop !== 1 && hop !== 2) return null;
  if (r.origin !== undefined && (typeof r.origin !== 'string' || !ID_RE.test(r.origin))) return null;
  if (r.via !== undefined && (typeof r.via !== 'string' || r.via.length !== SHORT_LEN)) return null;
  return { hops_max: REACH_HOPS_MAX, hop, ...(typeof r.origin === 'string' ? { origin: r.origin } : {}), ...(typeof r.via === 'string' ? { via: r.via } : {}) };
}
export const isForwardable = (payload: unknown): boolean => isObj(payload) && typeof payload.type === 'string' && FORWARDABLE_TYPES.includes(payload.type);

export interface Step { asker: string; answerer: string; at: number; role?: string }
export function viewPayload(p: unknown): unknown {
  if (!isObj(p) || !isObj(p.reach) || p.reach.hop !== 2) return p;
  const { lineage: _l, reach: _r, ...rest } = p;
  return { ...rest, reach: { hop: 2 } };
}
export function lineageOf(payload: unknown): Step[] {
  if (!isObj(payload) || !Array.isArray(payload.lineage)) return [];
  return payload.lineage.flatMap((s) => (isObj(s) && typeof s.asker === 'string' && typeof s.answerer === 'string' && Number.isInteger(s.at))
    ? [{ asker: s.asker, answerer: s.answerer, at: s.at as number, ...(typeof s.role === 'string' ? { role: s.role } : {}) }] : []);
}

export function forwardPayload(payload: { [k: string]: Json }, origin: string, asker: string, relayer: string, at: number): { [k: string]: Json } {
  const { reach: _r, lineage: _l, ...rest } = payload;
  const lineage = [...lineageOf(payload), { asker: short16(asker), answerer: short16(relayer), at, role: 'relay' }];
  return { ...rest, reach: { hops_max: REACH_HOPS_MAX, hop: 2, origin, via: short16(relayer) }, lineage: lineage as unknown as Json };
}

export function relayAnswerPayload(answer: { [k: string]: Json }, asker: string, relayer: string, answerer: string, askedAt: number, at: number): { [k: string]: Json } {
  const prov = Array.isArray(answer.prov) ? answer.prov : [];
  return {
    type: RELAY_ANSWER_TYPE, answer,
    lineage: [
      { asker: short16(asker), answerer: short16(relayer), at: askedAt, role: 'relay' },
      { asker: short16(relayer), answerer: short16(answerer), at, role: 'answer' },
    ],
    ai_generated: true, prov,
  };
}

export function checkAppendBody(body: Body): void {
  const p = body.payload;
  if (typeof body.in_reply_to !== 'string' || !isObj(p) || p.type !== RELAY_ANSWER_TYPE || !isObj(p.answer)) throw new Reject('E_BODY_SCHEMA', 'append shape');
  const steps = Array.isArray(p.lineage) ? p.lineage : null;
  if (!steps || steps.length !== 2 || lineageOf(p).length !== 2) throw new Reject('E_BODY_SCHEMA', 'append lineage');
  if (p.label !== undefined && (typeof p.label !== 'string' || chars(p.label) === 0 || chars(p.label) > MAX_LABEL_CHARS)) throw new Reject('E_BODY_SCHEMA', 'append label');
  const why = checkResponseMarks(p);
  if (why !== null) throw new Reject('E_AI_MARK_MISSING', why);
}

export interface ReachSettings { relay: boolean; accept: boolean }
export const reachFile = (dir: string): string => join(dir, 'reach.json');
export function readReach(dir: string): ReachSettings {
  const f = reachFile(dir);
  if (!existsSync(f)) return { relay: true, accept: true };
  const v = JSON.parse(readFileSync(f, 'utf8')) as { v?: unknown; relay?: unknown; accept?: unknown } | null;
  if (!v || v.v !== 1 || typeof v.relay !== 'boolean' || typeof v.accept !== 'boolean') throw new Error(`${f} の形が不正です（v:1 と真偽の relay・accept が要る）`);
  return { relay: v.relay, accept: v.accept };
}
export function saveReach(dir: string, s: ReachSettings, nowSec: number): void {
  const f = reachFile(dir);
  writeFileSync(`${f}.tmp`, JSON.stringify({ v: 1, relay: s.relay, accept: s.accept, setAt: nowSec }, null, 2)); renameSync(`${f}.tmp`, f);
}

interface Forwarded { from: string; at: number; expiresAt: number; forwards: string[]; appended: number }
interface BookData { v: 1; forwarded: Record<string, Forwarded>; byForward: Record<string, string>; seen: Record<string, number>; asked: Record<string, number>; appendsIn: Record<string, number> }
const BOOK_MAX = 2000;
export class ReachBook {
  #f: string | null;
  #d: BookData;
  constructor(file: string | null = null) {
    this.#f = file;
    this.#d = { v: 1, forwarded: {}, byForward: {}, seen: {}, asked: {}, appendsIn: {} };
    if (file && existsSync(file)) {
      const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<BookData>;
      if (v && v.v === 1) this.#d = { v: 1, forwarded: v.forwarded ?? {}, byForward: v.byForward ?? {}, seen: v.seen ?? {}, asked: v.asked ?? {}, appendsIn: v.appendsIn ?? {} };
    }
  }
  static file(dir: string): string { return join(dir, 'reach-book.json'); }
  #save(): void {
    for (const k of ['seen', 'asked', 'appendsIn'] as const) { const ks = Object.keys(this.#d[k]); if (ks.length > BOOK_MAX) for (const x of ks.slice(0, ks.length - BOOK_MAX)) delete this.#d[k][x]; }
    const fk = Object.keys(this.#d.forwarded);
    if (fk.length > BOOK_MAX) for (const x of fk.slice(0, fk.length - BOOK_MAX)) { for (const id of this.#d.forwarded[x].forwards) delete this.#d.byForward[id]; delete this.#d.forwarded[x]; }
    if (!this.#f) return;
    writeFileSync(`${this.#f}.tmp`, JSON.stringify(this.#d)); renameSync(`${this.#f}.tmp`, this.#f);
  }
  hasForwarded(origin: string): boolean { return origin in this.#d.forwarded; }
  recordForward(origin: string, from: string, at: number, expiresAt: number, forwards: string[]): void {
    this.#d.forwarded[origin] = { from, at, expiresAt, forwards, appended: 0 };
    for (const id of forwards) this.#d.byForward[id] = origin;
    this.#save();
  }
  originOf(forwardId: string): { origin: string; from: string; at: number; expiresAt: number; appended: number } | null {
    const o = this.#d.byForward[forwardId]; const f = o ? this.#d.forwarded[o] : undefined;
    return o && f ? { origin: o, from: f.from, at: f.at, expiresAt: f.expiresAt, appended: f.appended } : null;
  }
  countAppendOut(origin: string): void { const f = this.#d.forwarded[origin]; if (f) { f.appended++; this.#save(); } }
  firstOrigin(origin: string, at: number): boolean { if (origin in this.#d.seen) return false; this.#d.seen[origin] = at; this.#save(); return true; }
  markAsked(requestId: string, at: number): void { this.#d.asked[requestId] = at; this.#save(); }
  asked(requestId: string): boolean { return requestId in this.#d.asked; }
  appendsIn(requestId: string, from: string): number { return this.#d.appendsIn[`${requestId}|${from}`] ?? 0; }
  countAppendIn(requestId: string, from: string): void { const k = `${requestId}|${from}`; this.#d.appendsIn[k] = (this.#d.appendsIn[k] ?? 0) + 1; this.#save(); }
}

export function pickForwardees<T extends { sig: string }>(cands: T[], exclude: Set<string>, n = REACH_FANOUT, rnd: () => number = Math.random): T[] {
  const pool = cands.filter((c) => !exclude.has(c.sig) && !exclude.has(short16(c.sig)));
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  return pool.slice(0, n);
}
