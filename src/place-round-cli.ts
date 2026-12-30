import { resolve } from 'node:path';
import { loadPlaces } from './place.ts';
import { PLACE_ID_RE } from './place-types.ts';
import { currentRound, kindOf, queueCmd, roundAt } from './place-round.ts';
import { applyWrite, writePlaces, type WriteOp, type WriteResult } from './place-write.ts';
import type { PlaceNode } from './place.ts';
import { ALLOW_NOTE, ALLOW_TEXT, placeWaiting, roundText, selfShortOf, unseenText, waitText } from './place-waiting.ts';

export type RoundArgs = Record<string, string | undefined>;
const secure = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '?');
const say = (s: string): void => { console.log(s); };
const out = (o: Record<string, unknown>): void => { console.log(JSON.stringify(o)); };

async function write(dir: string, w: WriteOp): Promise<WriteResult | { queued: true }> {
  const now = Math.floor(Date.now() / 1000);
  return writePlaces(dir, w, () => applyWrite({ nowSec: () => now } as unknown as PlaceNode, dir, w, now));
}
const failOf = (r: WriteResult | { queued: true }): void => { if ('ok' in r && !r.ok) throw new Error(`${r.why}（${r.code}）`); };
const QUEUED = '置きました。動いている run が、次の周期で書きます（round list で確かめてください）。';
export async function roundCmd(a: RoundArgs, positionals: string[], dirOf: (a: RoundArgs) => string): Promise<void> {
  const sub = positionals[0];
  if (positionals.length !== 1 || !['seed', 'list', 'open', 'close', 'gift', 'report', 'auto'].includes(sub)) throw new Error('使い方: round seed|list|open|close --dir D --place ID [--text T]');
  const dir = dirOf(a);
  const id = a.place;
  if (!id || !PLACE_ID_RE.test(id)) throw new Error('--place（場の ID。p-…）が必要');
  const f = loadPlaces(resolve(dir));
  const e = f.places[id];
  if (!e) throw new Error('その場はこの PC にありません');
  if (sub === 'seed' && a['from-gift']) {
    const r = await write(dir, { op: 'seed-gift', place: id, gift: a['from-gift'] });
    failOf(r);
    if ('queued' in r) { say(QUEUED); out({ ev: 'round-seed-queued', place: id, from_gift: true }); return; }
    say('贈られた問いを種に置きました。'); out({ ev: 'round-seed', place: id, from_gift: true, seed_by: r.ok ? r.seed_by : null });
    return;
  }
  if (sub === 'auto') {
    const on = (a as Record<string, unknown>).on === true, off = (a as Record<string, unknown>).off === true;
    if (on === off) throw new Error('--on か --off のどちらか1つが必要');
    const r = await write(dir, { op: 'auto', place: id, on });
    failOf(r);
    if ('queued' in r) { say(QUEUED); out({ ev: 'round-auto-queued', place: id, auto_from_gifts: on }); return; }
    say(on ? '種が無い番は、贈られた問いの候補で開きます（既定）。' : '種が無い番は、候補があっても休みにします。');
    out({ ev: 'round-auto', place: id, auto_from_gifts: on });
    return;
  }
  if (sub === 'gift' || sub === 'report') {
    if (!a.text || a.text.trim() === '') throw new Error('--text が必要');
    const about = a.about === undefined ? 0 : Number(a.about);
    if (sub === 'report' && (!Number.isInteger(about) || about < 1)) throw new Error('--about（試した回の番号）が必要');
    queueCmd(dir, { cmd: sub, place: id, text: a.text, ...(sub === 'report' ? { about } : {}) });
    say(sub === 'gift' ? '問いを置きました。動いている run が、互いに許可した場の人へ送ります（回答係は使いません）。' : '試した報告を置きました。動いている run が、互いに許可した場の人へ送ります（回答係は使いません）。');
    out({ ev: `round-${sub}-queued`, place: id, size: Buffer.byteLength(a.text, 'utf8') });
    return;
  }
  if (sub === 'seed') {
    if (!a.text) throw new Error('--text（種）が必要');
    const r = await write(dir, { op: 'seed', place: id, text: a.text });
    failOf(r);
    if ('queued' in r) { say(QUEUED); out({ ev: 'round-seed-queued', place: id, size: Buffer.byteLength(a.text, 'utf8') }); return; }
    say('種を置きました。自分の番が来たら、動いている run が人の承認なしで開きます。');
    out({ ev: 'round-seed', place: id, size: Buffer.byteLength(a.text, 'utf8') });
    return;
  }
  if (sub === 'open' || sub === 'close') {
    queueCmd(dir, { cmd: sub, place: id });
    say(sub === 'open' ? '今すぐ開く指示を置きました。動いている run が拾って開きます（run が止まっていれば、次の起動で）。' : '結ぶ指示を置きました。動いている run が拾って結びます。');
    out({ ev: `round-${sub}-queued`, place: id });
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const cur = currentRound(e.def, now);
  say(`場 ${e.def.name}：今は第 ${cur} 回（${cur >= 1 ? kindOf(e.def, cur) : '開始前'}）。種：${e.seed ? 'あり' : 'なし'}。`);
  const nameOf = (s: string): string => secure(e.def.members.find((m) => m.short === s)?.email ?? s);
  const self = selfShortOf(resolve(dir)), wt = placeWaiting(resolve(dir), e, self, now);
  for (const r of e.rounds) {
    say(`  第 ${r.n} 回\t${r.kind}\t${r.status}\t${new Date(roundAt(e.def, r.n) * 1000).toISOString()}${r.missed ? `\t${roundText(r)}` : ''}`);
    const o = r.status === 'open' ? wt.open.find((x) => x.n === r.n) : undefined;
    if (!o) continue;
    say(o.idle ? '    待っている答えはありません（動いている run が、次の周期で進めます）。' : `    待っています（${new Date(o.deadline * 1000).toISOString()} を過ぎれば、そろわなくても結びます）。`);
    for (const x of o.waits) say(`    ${x.who ? `${nameOf(x.who)}：` : ''}${waitText(x)}。`);
  }
  if (wt.unseen) say(`  ${unseenText(wt.unseen, nameOf(wt.unseen.opener))}。`);
  const notYet = wt.allow ? [...wt.allow].filter(([, s]) => s !== 'self' && s !== 'allowed') : [];
  if (!wt.allow) say('許可の一覧（peers.json）を読めません。');
  if (notYet.length > 0) { say('互いの許可がそろっていないメンバー：'); for (const [s, st] of notYet) say(`  ${nameOf(s)}：${ALLOW_TEXT[st]}`); }
  say(ALLOW_NOTE);
  out({ ev: 'round-list', place: id, current: cur, seed: e.seed !== null, rounds: e.rounds.map((r) => ({ n: r.n, kind: r.kind, status: r.status, opener: r.opener, opened_at: r.opened_at, ...(r.closed_at !== undefined ? { closed_at: r.closed_at } : {}), ...(r.missed ? { missed: r.missed } : {}) })),
    waiting: wt.open.flatMap((o) => o.waits.map((x) => ({ n: o.n, who: x.who || null, why: x.code, allow: x.allow }))),
    unseen: wt.unseen ? { n: wt.unseen.n, opener: wt.unseen.opener, asked: wt.unseen.asked, allow: wt.unseen.allow } : null,
    not_allowed: notYet.map(([who, state]) => ({ who, state })) });
}
