import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Json } from './canon.ts';
import { LOCK_FILE, parseHolder, pidAlive, startedBeforeBoot, systemBootMs } from './node-lock.ts';
import { addPlaceMember, createPlace, type NewPlaceOpts, type PlaceNode, type PlaceSend } from './place.ts';
import { addPlaceTurn, leavePlace, PlaceRoundError, registerPreTick, setSeed } from './place-round.ts';
import { seedFromGift, setAutoFromGifts } from './place-seat.ts';

export const WRITE_QUEUE_DIR = 'place-write-queue';
export const WRITE_RESULT_DIR = 'place-write-results';

export type WriteOp =
  | { op: 'new'; opts: NewPlaceOpts }
  | { op: 'add'; place: string; email: string; since?: number }
  | { op: 'turn'; place: string; email: string }
  | { op: 'leave'; place: string }
  | { op: 'seed'; place: string; text: string }
  | { op: 'seed-gift'; place: string; gift: string }
  | { op: 'auto'; place: string; on: boolean };
export type WriteResult = { ok: true; [k: string]: Json } | { ok: false; code: string; why: string };

export function runAlive(dir: string, o: { alive?: (pid: number) => boolean; bootTimeMs?: () => number } = {}): boolean {
  let t: string;
  try { t = readFileSync(join(dir, LOCK_FILE), 'utf8'); } catch { return false; }
  const h = parseHolder(t);
  if (!h || h.cmd !== 'run') return false;
  return (o.alive ?? pidAlive)(h.pid) && !startedBeforeBoot(h.startedAt, (o.bootTimeMs ?? systemBootMs)());
}

export function applyWrite(node: PlaceNode, dir: string, w: WriteOp, now: number, send?: PlaceSend): WriteResult {
  try {
    switch (w.op) {
      case 'new': {
        const r = createPlace(node, dir, w.opts);
        return r.ok ? { ok: true, place: r.place.id, name: r.place.name, n: r.place.members.length } : r;
      }
      case 'add': {
        const r = addPlaceMember(node, dir, w.place, w.email, { ...(w.since !== undefined ? { since: w.since } : {}), ...(send ? { send } : {}) });
        return r.ok ? { ok: true, place: w.place, rev: r.place.rev, queued: r.res.sent, unreachable: r.res.unreachable } : r;
      }
      case 'turn': {
        const r = addPlaceTurn(node, dir, w.place, w.email, { now, ...(send ? { send } : {}) });
        return r.ok ? { ok: true, place: w.place, rev: r.place.rev, order: r.place.order, queued: r.res.sent, unreachable: r.res.unreachable } : r;
      }
      case 'leave': {
        const r = leavePlace(node, dir, w.place, send);
        return r.ok ? { ok: true, place: w.place, queued: r.res.sent, unreachable: r.res.unreachable } : r;
      }
      case 'seed': setSeed(dir, w.place, w.text, undefined, now); return { ok: true, place: w.place };
      case 'seed-gift': { const r = seedFromGift(dir, w.place, w.gift); return { ok: true, place: w.place, seed_by: r.who }; }
      case 'auto': setAutoFromGifts(dir, w.place, w.on); return { ok: true, place: w.place, auto_from_gifts: w.on };
    }
  } catch (e) {
    if (e instanceof PlaceRoundError) return { ok: false, code: e.code, why: e.message };
    const c = (e as { code?: unknown }).code;
    return { ok: false, code: typeof c === 'string' && /^P_[A-Z_]+$/.test(c) ? c : 'P_WRITE', why: e instanceof Error ? e.message : String(e) };
  }
  return { ok: false, code: 'P_WRITE', why: '知らない操作です' };
}

const isOp = (j: unknown): j is WriteOp => typeof j === 'object' && j !== null && typeof (j as { op?: unknown }).op === 'string' && ['new', 'add', 'turn', 'leave', 'seed', 'seed-gift', 'auto'].includes((j as { op: string }).op);
export function applyQueuedWrites(node: PlaceNode, dir: string, now: number, send?: PlaceSend): number {
  const d = join(dir, WRITE_QUEUE_DIR);
  if (!existsSync(d)) return 0;
  let n = 0;
  for (const name of readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
    const f = join(d, name), t = join(d, `${name.slice(0, -5)}.taking`);
    try { renameSync(f, t); } catch { continue; }
    let res: WriteResult;
    try { const j = JSON.parse(readFileSync(t, 'utf8')) as unknown; res = isOp(j) ? applyWrite(node, dir, j, now, send) : { ok: false, code: 'P_WRITE', why: '読めない指示です' }; }
    catch { res = { ok: false, code: 'P_WRITE', why: '読めない指示です' }; }
    try { rmSync(t); } catch { /* 残っても拾わない（.taking は拾わない） */ }
    const rd = join(dir, WRITE_RESULT_DIR); mkdirSync(rd, { recursive: true });
    const out = join(rd, name);
    try { writeFileSync(`${out}.tmp`, JSON.stringify(res)); renameSync(`${out}.tmp`, out); } catch { /* 結果を置けなくても、書いた物は残る */ }
    n++;
  }
  return n;
}

export function queueWrite(dir: string, w: WriteOp): string {
  const d = join(dir, WRITE_QUEUE_DIR); mkdirSync(d, { recursive: true });
  const name = `${Date.now()}-${randomBytes(4).toString('hex')}.json`;
  const f = join(d, name);
  writeFileSync(`${f}.tmp`, JSON.stringify(w)); renameSync(`${f}.tmp`, f);
  return name;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function writePlaces(dir: string, w: WriteOp, direct: () => WriteResult, o: { alive?: () => boolean; waitMs?: number; pollMs?: number } = {}): Promise<WriteResult | { queued: true }> {
  const alive = o.alive ?? (() => runAlive(dir));
  if (!alive()) return direct();
  const name = queueWrite(dir, w);
  const out = join(dir, WRITE_RESULT_DIR, name);
  const until = Date.now() + (o.waitMs ?? 20_000);
  while (Date.now() < until) {
    await sleep(o.pollMs ?? 250);
    if (existsSync(out)) {
      try { const r = JSON.parse(readFileSync(out, 'utf8')) as WriteResult; try { rmSync(out); } catch { /* 次に消す */ } return r; } catch { /* 書いている途中：もう一度 */ }
    }
  }
  return { queued: true };
}

registerPreTick((node, dir, now) => { applyQueuedWrites(node, dir, now); });
