import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowedList, readMyEmail } from './allow.ts';
import { makeAskRequest } from './ask.ts';
import { makeCardRequest } from './card.ts';
import type { Json } from './canon.ts';
import { MAX_COUNCIL, MIN_COUNCIL, splitRecipients } from './council.ts';
import { normalizeEmail } from './email-directory.ts';
import { makeExperienceRequest } from './experience.ts';
import { makeIntroduceRequest } from './introduce.ts';
import { DEFAULT_REQUEST_HOURS, MAX_REQUEST_TTL_SEC } from './resident.ts';
import { makeReviewRequest } from './review.ts';
import { MAX_THANKS_CHARS, THANKS_TTL_SEC, thanksPayload } from './thanks.ts';

export const draftsDir = (dir: string): string => join(dir, 'drafts');
export interface DraftFile { to: string; ttlSec: number; payload: { [k: string]: Json }; forTask?: string }
export const REQUEST_KINDS = ['card', 'review', 'ask', 'experience', 'introduce'] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

const secure = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '?');
const arg = (cli: boolean, name: string): string => (cli ? `--${name}` : name);
const lazy = (v: string | (() => string)): string => (typeof v === 'function' ? v() : v);

function checkAllowed(dir: string, to: string): void {
  const p = allowedList(dir).find((x) => x.email === to);
  if (!p) throw new Error(`「${to}」は許可していません（先に allow ${to}）`);
  if (p.pending) throw new Error(`「${to}」は相手の許可を待っています（相手があなたを許可すると、送れるようになります）`);
  if (!p.allowed) throw new Error(`「${to}」は許可を取り消しています（送るなら allow ${to} で許可し直す）`);
}

function writeDraftFile(dir: string, d: DraftFile): string {
  const dd = draftsDir(dir); mkdirSync(dd, { recursive: true });
  const f = join(dd, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify(d)); renameSync(`${f}.tmp`, f);
  return f;
}

export interface QueueOpts { cli?: boolean }
export interface RequestInput {
  to: string | string[];
  kind?: RequestKind | string;
  title?: string;
  body?: string | (() => string);
  artifact?: string | (() => string);
  focus?: string[];
  reach?: string;                              // experience：'2' だけ（縁の縁まで）
  hours?: number | string;
}
export interface QueuedRequest { to: string; tos: string[]; kind: string; ttlSec: number; council: boolean; file: string }

export function queueRequest(dir: string, input: RequestInput, o: QueueOpts = {}): QueuedRequest {
  const cli = o.cli === true;
  const A = (n: string): string => arg(cli, n);
  const rawTo = Array.isArray(input.to) ? input.to.join(',') : input.to;
  if (!rawTo) throw new Error(`${A('to')}（宛先のメールアドレス）が必要`);
  const list = splitRecipients(rawTo);
  if (list.length > MAX_COUNCIL) throw new Error(`評議の宛先は ${MAX_COUNCIL} 人までです`);
  const tos: string[] = [];
  for (const raw of list) {
    const to1 = normalizeEmail(raw);
    if (!to1) throw new Error(`${A('to')} のメールアドレスの形が違います: ${secure(raw.slice(0, 80))}`);
    checkAllowed(dir, to1);
    tos.push(to1);
  }
  if (tos.length === 0) throw new Error(`${A('to')} のメールアドレスが空です`);
  if (new Set(tos).size !== tos.length) throw new Error(`${A('to')} に同じ宛先が重なっています`);
  const to = tos.join(',');
  const maxHours = MAX_REQUEST_TTL_SEC / 3600;
  let hours = DEFAULT_REQUEST_HOURS;
  if (input.hours !== undefined) {
    const n = Number(input.hours);
    if (!Number.isInteger(n) || n < 1 || n > maxHours) throw new Error(`${A('hours')} は 1〜${maxHours} の整数`);
    hours = n;
  }
  const ttlSec = hours * 3600;
  const kind = input.kind ?? 'card';
  let payload: { [k: string]: Json };
  if (kind === 'card') payload = makeCardRequest();
  else if (kind === 'review') {
    if (!input.title || input.artifact === undefined || !input.focus) throw new Error(cli ? 'review には --title・--artifact-file・--focus（「|」で区切る）が要る' : 'review には title（件名）・artifact（見てほしい物）・focus（見てほしい点）が要る');
    payload = makeReviewRequest({ title: input.title, artifact: lazy(input.artifact), focus: input.focus.map((x) => x.trim()).filter(Boolean) });
  } else if (kind === 'ask') {
    if (!input.title || input.body === undefined) throw new Error(cli ? 'ask には --title（件名）と --body-file（本文のファイル）が要る（--focus "a|b" で求めることを足せる）' : 'ask には title（件名）と body（本文）が要る（focus で求めることを足せる）');
    const body = lazy(input.body);
    try { payload = makeAskRequest({ title: input.title, body, ...(input.focus ? { focus: input.focus.map((x) => x.trim()).filter(Boolean) } : {}) }); }
    catch (e) { throw new Error(`ask の ${(e as Error).message} の長さ・数が上限を越えています（件名 200 文字・本文 8000 文字・求めること 8 つ×300 文字まで。空は不可）`); }
  } else if (kind === 'experience') {
    if (input.body === undefined) throw new Error(cli ? 'experience には --body-file（置かれた状況と問いのファイル）が要る（--reach 2 で縁の縁まで）' : 'experience には body（置かれた状況と問い）が要る（reach2 で縁の縁まで）');
    if (input.reach !== undefined && input.reach !== '2') throw new Error(cli ? '--reach は 2 だけ（縁の縁まで）' : 'reach は 2 だけ（縁の縁まで）');
    try { payload = makeExperienceRequest({ text: lazy(input.body), reach: input.reach === '2' }); }
    catch { throw new Error('experience の本文は空でない 4000 文字まで'); }
  } else if (kind === 'introduce') {
    if (input.body === undefined) throw new Error(cli ? 'introduce には --body-file（求める才覚のファイル）が要る' : 'introduce には body（求める才覚）が要る');
    let mine: string | null = null; try { mine = readMyEmail(dir); } catch { mine = null; }
    if (!mine) throw new Error('introduce には自分のメールアドレスが要る（run --email で置く）');
    try { payload = makeIntroduceRequest({ text: lazy(input.body), email: mine }); }
    catch { throw new Error('introduce の本文は空でない 2000 文字まで'); }
  } else throw new Error(cli ? '--kind は card・review・ask・experience・introduce のどれか' : 'kind は card・review・ask・experience・introduce のどれか');
  if (input.reach !== undefined && kind !== 'experience') throw new Error(cli ? '--reach を付けられるのは --kind experience だけ（introduce はいつも縁の縁まで）' : 'reach を付けられるのは kind experience だけ（introduce はいつも縁の縁まで）');
  const file = writeDraftFile(dir, { to, ttlSec, payload });
  return { to, tos, kind, ttlSec, council: tos.length >= MIN_COUNCIL, file };
}

export interface ThanksInput { to: string; text?: string; forTask?: string }
export interface QueuedThanks { to: string; size: number; file: string; forTask?: string }

export function queueThanks(dir: string, input: ThanksInput, o: QueueOpts = {}): QueuedThanks {
  const A = (n: string): string => arg(o.cli === true, n);
  if (!input.to) throw new Error(`${A('to')}（宛先のメールアドレス）が必要`);
  const to = normalizeEmail(input.to);
  if (!to) throw new Error(`${A('to')} のメールアドレスの形が違います: ${secure(input.to.slice(0, 80))}`);
  checkAllowed(dir, to);
  const text = input.text ?? '';
  const payload = (() => { try { return thanksPayload(text); } catch { throw new Error(text.trim() === '' ? `${A('text')}（祝いの短い言葉）が必要` : `${A('text')} は ${MAX_THANKS_CHARS} 文字までです`); } })();
  const file = writeDraftFile(dir, { to, ttlSec: THANKS_TTL_SEC, payload, ...(input.forTask ? { forTask: input.forTask } : {}) });
  return { to, size: Buffer.byteLength(text, 'utf8'), file, ...(input.forTask ? { forTask: input.forTask } : {}) };
}

export const readDraft = (file: string): DraftFile => JSON.parse(readFileSync(file, 'utf8')) as DraftFile;
