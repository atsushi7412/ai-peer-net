import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Ledger } from './keys.ts';
import { defaultStateDir } from './ledger.ts';
import { RelayInbox } from './inbox-relay.ts';
import { allowedList, directoryOf, readMyEmail, syncAllowed } from './allow.ts';
import { loadIdentity } from './keystore.ts';
import {
  allowPlaceMembers, getPlace, inviteMembers, loadPlaces, PLACE_TEXT, queuePlaceNotice, type PlaceNode,
} from './place.ts';
import { PLACE_ID_RE } from './place-types.ts';
import { currentRound, openerOf, roundAt } from './place-round.ts';
import { applyWrite, writePlaces, type WriteOp, type WriteResult } from './place-write.ts';

const say = (s: string): void => { console.log(s); };
const out = (o: Record<string, unknown>): void => { console.log(JSON.stringify(o)); };
const secure = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '?');
const OPTS = {
  dir: { type: 'string' }, name: { type: 'string' }, place: { type: 'string' }, members: { type: 'string' }, order: { type: 'string' },
  'interval-days': { type: 'string' }, kinds: { type: 'string' }, start: { type: 'string' }, email: { type: 'string' }, since: { type: 'string' },
} as const;
export const PLACE_USAGE = '使い方: place new --dir D --name N --members e1,e2,.. [--order e1,e2,..] --interval-days 14 --kinds council,renga --start <ISO か UNIX 秒> | place invite --dir D --place ID | place allow --dir D --place ID | place add --dir D --place ID --email E [--since 回の番号] | place turn --dir D --place ID --email E | place leave --dir D --place ID | place list --dir D | place show --dir D --place ID';

const csv = (s: string | undefined): string[] => (s ?? '').split(/[,\s]+/).map((x) => x.trim()).filter((x) => x !== '');
export function parseStart(s: string | undefined): number {
  if (!s) throw new Error('--start（1回目の時刻。ISO か UNIX 秒）が必要');
  if (/^\d{9,11}$/.test(s)) return Number(s);
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`--start が読めません: ${secure(s.slice(0, 40))}`);
  return Math.floor(t / 1000);
}
function dirOf(v: { dir?: string; name?: string }): string {
  if (v.dir) return resolve(v.dir);
  if (v.name && /^[A-Za-z0-9_-]{1,40}$/.test(v.name)) return join(defaultStateDir(), 'nodes', v.name);
  throw new Error('--dir（またはinit したときの --name）が必要');
}
function nodeFiles(dir: string): { relay: string; sig: string; enc: string } {
  const nf = join(dir, 'node.json'), cf = join(dir, 'peer-card.json');
  const lost = existsSync(dir) ? [nf, cf].filter((f) => !existsSync(f)).map((f) => basename(f)) : null;
  if (!lost) throw new Error(`先に init してください（見たフォルダ：${secure(dir)}。このフォルダがありません）。--dir か --name が、run を動かしているノードと同じか確かめてください`);
  if (lost.length > 0) throw new Error(`先に init してください（見たフォルダ：${secure(dir)}。${lost.join('・')} がありません）。--dir か --name が、run を動かしているノードと同じか確かめてください`);
  let nj: { relay?: unknown } | null = null, card: { sig?: unknown; enc?: unknown } | null = null;
  try { nj = JSON.parse(readFileSync(nf, 'utf8')); card = JSON.parse(readFileSync(cf, 'utf8')); } catch { /* 下で止める */ }
  if (typeof card?.sig !== 'string' || typeof card.enc !== 'string' || card.sig.length !== 43 || card.enc.length !== 43 || typeof nj?.relay !== 'string') throw new Error(`node.json・peer-card.json が不正です（見たフォルダ：${secure(dir)}）`);
  return { relay: nj.relay, sig: card.sig, enc: card.enc };
}
interface Ctx { dir: string; node: PlaceNode; relay: string; sig: string }
function ctxOf(dir: string): Ctx {
  const card = nodeFiles(dir), nj = card;
  const ledger = new Ledger({ autoVerify: false });
  const now = (): number => Math.floor(Date.now() / 1000);
  syncAllowed(ledger, dir, { selfSig: card.sig, relay: nj.relay, nowSec: now() });
  const node = { identity: { pub: { sig: card.sig, enc: card.enc } }, ledger, nowSec: now } as unknown as PlaceNode;
  return { dir, node, relay: nj.relay, sig: card.sig };
}
function needPlace(v: { place?: string }): string {
  if (!v.place || !PLACE_ID_RE.test(v.place)) throw new Error('--place（場の ID。p-…）が必要');
  return v.place;
}
const fail = (code: string, why: string): never => { out({ ev: 'place', ok: false, code }); throw new Error(`${why}`); };

async function write(c: Ctx, dir: string, w: WriteOp): Promise<WriteResult | { queued: true }> {
  return writePlaces(dir, w, () => applyWrite(c.node, dir, w, c.node.nowSec(), (s, p) => queuePlaceNotice(c.node, dir, s, p)));
}
const QUEUED = '置きました。動いている run が、次の周期で書きます（place show で確かめてください）。';
export async function placeMain(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { values: v } = parseArgs({ args: argv.slice(1), options: OPTS, strict: true, allowPositionals: false });
  const dir = dirOf(v);
  if (sub === 'list') {
    nodeFiles(dir);
    const f = loadPlaces(dir);
    const ids = Object.keys(f.places);
    if (ids.length === 0) say(`場はまだありません（見たフォルダ：${secure(dir)}）。`);
    for (const id of ids) { const d = f.places[id].def; say(`${id}  ${secure(String(d.name))}  メンバー ${d.members.length} 人  版 ${d.rev}`); }
    out({ ev: 'place-list', n: ids.length });
    return;
  }
  const c = ctxOf(dir);
  switch (sub) {
    case 'new': {
      if (!v.name) throw new Error('--name（場の名前）が必要');
      const opts = {
        name: v.name, members: csv(v.members), ...(v.order ? { order: csv(v.order) } : {}), intervalDays: Number(v['interval-days'] ?? 14),
        kinds: csv(v.kinds ?? 'council,renga'), startAt: parseStart(v.start), ...(readMyEmail(dir) ? { selfEmail: readMyEmail(dir) as string } : {}),
      };
      const r = await write(c, dir, { op: 'new', opts });
      if ('queued' in r) { say(QUEUED); out({ ev: 'place-new-queued', ok: true }); return; }
      if (!r.ok) return fail(r.code, r.why);
      say(`場を作りました：${r.place}（${secure(String(r.name))}。メンバー ${r.n} 人）。案内を出すには place invite --place ${r.place}。`);
      out({ ev: 'place-new', ok: true, place: r.place, n: r.n });
      return;
    }
    case 'invite': {
      const id = needPlace(v);
      const r = inviteMembers(c.node, dir, id, (s, p) => queuePlaceNotice(c.node, dir, s, p));
      if (!r.ok) return fail(r.code, r.why);
      const em = (s: string): string => secure(getPlace(dir, id)?.def.members.find((m) => m.short === s)?.email ?? s);
      say(`案内を置きました（動いている run が送ります。run が止まっていれば、次に起動した時に送ります）：${r.res.sent.map(em).join('、') || 'なし'}`);
      if (r.res.unreachable.length > 0) say(`届かない人（まだ互いに許可していない・取り消した）：${r.res.unreachable.map(em).join('、')}。place allow で許可してから、もう一度 invite してください。`);
      out({ ev: 'place-invite', ok: true, place: id, queued: r.res.sent, unreachable: r.res.unreachable });
      return;
    }
    case 'allow': {
      const id = needPlace(v);
      const identity = loadIdentity(dir, 'os');
      if (identity.pub.sig !== c.sig) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
      const directory = directoryOf(new RelayInbox(c.relay, { identity, idlePollMs: 0 }));
      const r = await allowPlaceMembers(c.node, dir, id, { directory, relay: c.relay, selfEmail: readMyEmail(dir), selfSig: c.sig });
      if (!r.ok) return fail(r.code, r.why);
      const T = { allowed: '許可しました', already: 'すでに許可しています', self: '自分', pending: '相手の許可を待っています', failed: '許可できませんでした' } as const;
      for (const x of r.rows) say(`${secure(x.email)}：${T[x.status]}${x.code ? `（${x.code}）` : ''}`);
      out({ ev: 'place-allow', ok: true, place: id, rows: r.rows.map((x) => ({ who: x.short, status: x.status, ...(x.code ? { code: x.code } : {}) })) });
      return;
    }
    case 'add': {
      const id = needPlace(v);
      if (!v.email) throw new Error('--email（足す人のメールアドレス）が必要');
      const r = await write(c, dir, { op: 'add', place: id, email: v.email, ...(v.since !== undefined ? { since: Number(v.since) } : {}) });
      if ('queued' in r) { say(QUEUED); out({ ev: 'place-add-queued', ok: true, place: id }); return; }
      if (!r.ok) return fail(r.code, r.why);
      const sent = (r.queued as string[]).length, unr = (r.unreachable as string[]).length;
      say(`メンバーを足しました（版 ${r.rev}）。案内を置きました：${sent} 人。届かない人：${unr} 人。`);
      out({ ev: 'place-add', ok: true, place: id, rev: r.rev, queued: r.queued, unreachable: r.unreachable });
      return;
    }
    case 'turn': {
      const id = needPlace(v);
      if (!v.email) throw new Error('--email（番に足す人のメールアドレス）が必要');
      const r = await write(c, dir, { op: 'turn', place: id, email: v.email });
      if ('queued' in r) { say(QUEUED); out({ ev: 'place-turn-queued', ok: true, place: id }); return; }
      if (!r.ok) return fail(r.code, r.why);
      const d = getPlace(dir, id)!.def, from = Math.max(1, currentRound(d, c.node.nowSec()));
      const em = (s: string | null): string => secure(d.members.find((m) => m.short === s)?.email ?? String(s));
      const next = Array.from({ length: d.order.length + 1 }, (_, k) => from + k);
      say(`番の順に足しました（版 ${d.rev}）。案内を置きました：${(r.queued as string[]).length} 人。届かない人：${(r.unreachable as string[]).length} 人。`);
      say('これからの開く人：' + next.map((n) => `第${n}回 ${em(openerOf(d, n))}（${new Date(roundAt(d, n) * 1000).toISOString()}）`).join('、'));
      out({ ev: 'place-turn', ok: true, place: id, rev: d.rev, next: next.map((n) => ({ n, opener: openerOf(d, n) })), queued: r.queued, unreachable: r.unreachable });
      return;
    }
    case 'leave': {
      const id = needPlace(v);
      const r = await write(c, dir, { op: 'leave', place: id });
      if ('queued' in r) { say(QUEUED); out({ ev: 'place-leave-queued', ok: true, place: id }); return; }
      if (!r.ok) return fail(r.code, r.why);
      say(`場から抜けました。メンバーへの知らせを置きました：${(r.queued as string[]).length} 人。届かない人：${(r.unreachable as string[]).length} 人。許可（やり取り）はそのままです。止めるなら revoke。`);
      out({ ev: 'place-leave', ok: true, place: id, queued: r.queued, unreachable: r.unreachable });
      return;
    }
    case 'show': {
      const id = needPlace(v);
      const e = getPlace(dir, id);
      if (!e) return fail('P_NO_PLACE', PLACE_TEXT.P_NO_PLACE);
      const d = e.def;
      say(`${d.id}  ${secure(d.name)}  版 ${d.rev}  間隔 ${d.interval_days} 日  種類 ${d.kinds.join(' → ')}  1回目 ${new Date(d.start_at * 1000).toISOString()}`);
      say('番の順：' + d.order.map((s) => secure(d.members.find((m) => m.short === s)?.email ?? s)).join(' → '));
      for (const m of d.members) say(`  ${secure(m.email)}  加わった回 ${m.since}${m.short === c.sig.slice(0, 16) ? '（自分）' : ''}`);
      out({ ev: 'place-show', ok: true, place: id, rev: d.rev, members: d.members.length });
      return;
    }
    default: throw new Error(PLACE_USAGE);
  }
}

