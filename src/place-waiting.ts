import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowedList } from './allow.ts';
import { currentRound, deadlineOf, openerOf } from './place-round.ts';
import type { PlaceDef, PlaceEntry, RoundState } from './place-types.ts';

const SHORT_LEN = 16;
export type AllowState = 'self' | 'allowed' | 'pending' | 'none' | 'revoked' | 'other_key';
export const ALLOW_TEXT: Record<AllowState, string> = {
  self: '（自分）',
  allowed: 'あなたは許可しています',
  pending: '互いの許可がまだです（相手がまだあなたを許可していないか、名簿に登録していません）',
  none: 'あなたがこの人をまだ許可していません（place allow で許可できます）',
  revoked: 'あなたが許可を取り消しています',
  other_key: 'あなたが許可した鍵と、場の案内の鍵が違います',
};
export const ALLOW_NOTE = 'ここに出るのは、あなたの側の許可です。相手が今もあなたを許可しているかは、この PC には届きません。';

export function allowStates(dir: string, def: PlaceDef, self: string | null): Map<string, AllowState> | null {
  let list; try { list = allowedList(dir); } catch { return null; }
  const out = new Map<string, AllowState>();
  for (const m of def.members) {
    const key = list.find((x) => x.sig.startsWith(m.short)), mail = list.find((x) => x.email === m.email);
    out.set(m.short, m.short === self ? 'self' : key?.allowed ? 'allowed' : mail?.pending ? 'pending' : key ? 'revoked' : mail ? (mail.allowed ? 'other_key' : 'revoked') : 'none');
  }
  return out;
}

export type WaitCode = 'no_answer' | 'not_sent' | 'relay_refused' | 'not_asked' | 'unknown';
export const WAIT_TEXT: Record<WaitCode, string> = {
  no_answer: '答えがまだです。依頼は中継に届いています。相手があなたを許可していない・相手のノードが止まっている・答えを作っている途中、のどれかは、この PC からは分かりません',
  not_sent: '依頼をまだ送れていません（動いている run が送ります）',
  relay_refused: '中継が、互いの許可が無いので依頼を断りました。この回では、この人の答えを待ちません',
  not_asked: 'この回の依頼は出していません。この回では、この人の答えを待ちません',
  unknown: '依頼の状態を、この PC の記録から読めません',
};
export interface Wait { who: string; code: WaitCode; allow: AllowState | null }
export interface OpenRound { n: number; deadline: number; waits: Wait[]; idle: boolean }
export interface Unseen { n: number; opener: string; mine: boolean; asked: boolean; allow: AllowState | null }
export interface PlaceWaiting { allow: Map<string, AllowState> | null; open: OpenRound[]; unseen: Unseen | null }

interface TaskView { peer: string; state: string; why: string }
function readTasks(dir: string, ids: string[]): Map<string, TaskView> | null {
  const file = join(dir, 'state.sqlite');
  if (!existsSync(file)) return null;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const q = db.prepare('SELECT peer, state, history FROM tasks WHERE id = ?'), out = new Map<string, TaskView>();
      for (const id of ids) {
        const r = q.get(id) as { peer: string; state: string; history: string } | undefined;
        if (r) out.set(id, { peer: r.peer.slice(0, SHORT_LEN), state: r.state, why: String((JSON.parse(r.history) as { why?: string }[]).at(-1)?.why ?? '') });
      }
      return out;
    } finally { db.close(); }
  } catch { return null; }
}

function requestArrived(dir: string, placeId: string, n: number, opener: string): boolean {
  const file = join(dir, 'state.sqlite');
  if (!existsSync(file)) return false;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare('SELECT payload FROM requests WHERE substr(peer, 1, 16) = ? AND instr(payload, ?) > 0').all(opener, placeId) as { payload: string }[]).some((r) => {
        const p = (JSON.parse(r.payload) as { place?: { id?: unknown; round?: unknown } }).place;
        return p?.id === placeId && p.round === n;
      });
    } finally { db.close(); }
  } catch { return false; }
}

function openRoundOf(dir: string, def: PlaceDef, r: RoundState, self: string | null, allow: Map<string, AllowState> | null): OpenRound {
  const ids = r.task_ids ?? [], tasks = readTasks(dir, ids);
  const waits: Wait[] = [];
  const add = (who: string, code: WaitCode): void => { waits.push({ who, code, allow: allow?.get(who) ?? null }); };
  const reached = new Set<string>([r.opener, ...(self ? [self] : [])]);
  let lost = !tasks;
  for (const id of ids) {
    const t = tasks?.get(id);
    if (!t) { lost = true; continue; }
    reached.add(t.peer);
    if (t.state === 'submitted') add(t.peer, 'no_answer');
    else if (t.state === 'drafted' || t.state === 'approved') add(t.peer, 'not_sent');
    else if (t.state === 'canceled' && t.why.endsWith(':R_EDGE_NOT_ALLOWED')) add(t.peer, 'relay_refused');
  }
  if (lost) add('', 'unknown');
  else {
    const chain = Array.isArray(r.chain) ? (r.chain as string[]) : [], asked = Array.isArray(r.asked) ? (r.asked as string[]) : [];
    for (const m of def.members) if (!reached.has(m.short) && m.since <= r.n && !(chain.includes(m.short) && !asked.includes(m.short))) add(m.short, 'not_asked');
  }
  return { n: r.n, deadline: deadlineOf(def, r.n), waits, idle: !waits.some((x) => x.code === 'no_answer' || x.code === 'not_sent' || x.code === 'unknown') };
}

export function placeWaiting(dir: string, entry: PlaceEntry, self: string | null, now: number): PlaceWaiting {
  const def = entry.def, rounds = Array.isArray(entry.rounds) ? entry.rounds : [];
  const allow = allowStates(dir, def, self);
  const cur = currentRound(def, now), opener = cur >= 1 ? openerOf(def, cur) : null;
  return {
    allow,
    open: rounds.filter((r) => r.status === 'open').map((r) => openRoundOf(dir, def, r, self, allow)),
    unseen: opener && !rounds.some((r) => r.n === cur) ? { n: cur, opener, mine: opener === self, asked: opener !== self && requestArrived(dir, def.id, cur, opener), allow: allow?.get(opener) ?? null } : null,
  };
}

const blocked = (a: AllowState | null): boolean => a !== null && a !== 'allowed' && a !== 'self';
export const waitText = (w: Wait): string => `${WAIT_TEXT[w.code]}${blocked(w.allow) ? `。${ALLOW_TEXT[w.allow!]}` : ''}`;
export function unseenText(u: Unseen, name: string): string {
  if (u.mine) return `第 ${u.n} 回：あなたが開く番です。まだ開いていません（動いている run が開きます）`;
  if (u.asked) return `第 ${u.n} 回：開く人 ${name} からの依頼は、この PC に届いています。結ばれると、回の記録が届きます`;
  const base = `第 ${u.n} 回：開く人 ${name} の記録は、まだこの PC に届いていません`;
  return blocked(u.allow) ? `${base}。${ALLOW_TEXT[u.allow!]}。互いに許可するまで、この人からの依頼も記録も受け取れません` : `${base}（まだ開いていないか、開いて答えを待っているかは分かりません）`;
}
export function roundText(r: RoundState): string {
  if (r.status === 'open') return '開いています';
  if (r.status === 'closed') return '結びました';
  if (r.missed === 'not_opened') return '休み（あなたの番でしたが、この PC がその回の間に開きませんでした）';
  if (r.missed === 'no_record') return '休み（この PC には、開かれた記録が届いていません。開かれなかったか、記録が届かなかったかは分かりません）';
  return '休み';
}
export function selfShortOf(dir: string): string | null {
  try { const s = (JSON.parse(readFileSync(join(dir, 'peer-card.json'), 'utf8')) as { sig?: unknown }).sig; return typeof s === 'string' && s.length === 43 ? s.slice(0, SHORT_LEN) : null; } catch { return null; }
}
