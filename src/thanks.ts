import type { Json } from './canon.ts';
import { Reject } from './errors.ts';
import type { Body } from './envelope.ts';
import { normalizeEmail } from './email-directory.ts';
import type { PeerNode } from './node.ts';
import { INTRODUCE_ACCEPT_TYPE, introduceAcceptPayload, parseIntroduceAccept } from './introduce.ts';
import { PLACE_TYPES } from './place-types.ts';

export const THANKS_TYPE = 'saikaku.thanks';
export const FIND_TYPE = 'saikaku.find';
export interface FindInput { to: string; text: string; source?: string; title?: string }
export function findPayload(text: string, source?: string, title?: string): { [k: string]: Json } {
  if (typeof text !== 'string' || !text.trim() || chars(text) > 4000 || (source !== undefined && (typeof source !== 'string' || chars(source) > 500)) || (title !== undefined && (typeof title !== 'string' || chars(title) > 100))) throw new Reject('E_BODY_SCHEMA', 'find shape');
  return { type: FIND_TYPE, text, ...(source !== undefined ? { source } : {}), ...(title !== undefined ? { title } : {}) };
}
export function findByEmail(node: PeerNode, r: FindInput): ThanksResult {
  const stopped = node.outgoingStopped(true);
  if (stopped) return { ok: false, code: 'UI_OUTGOING_STOPPED', why: stopped };
  const to = normalizeEmail(r.to);
  if (!to) return { ok: false, code: 'A_BAD_EMAIL' };
  const e = node.ledger.list().find(x => x.label === to && !x.revoked && x.verified);
  if (!e) return { ok: false, code: 'A_NOT_ALLOWED' };
  try { return { ok: true, id: node.draftFind(e.sig, r.text, r.source, r.title) }; }
  catch (err) { return { ok: false, code: String((err as { code?: string }).code ?? 'error').slice(0, 40) }; }
}
export const MAX_THANKS_CHARS = 500;
export const THANKS_TTL_SEC = 24 * 3600;
export const THANKS_ID_MIN = 8;

const isObj = (v: unknown): v is Record<string, Json> => v !== null && typeof v === 'object' && !Array.isArray(v);
const chars = (s: string): number => [...s].length;

export function thanksPayload(text: string): { [k: string]: Json } {
  if (typeof text !== 'string' || text.trim() === '') throw new Reject('E_BODY_SCHEMA', 'thanks text empty');
  if (chars(text) > MAX_THANKS_CHARS) throw new Reject('E_BODY_SCHEMA', 'thanks text too long');
  return { type: THANKS_TYPE, text };
}
export const THANKS_TYPE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
export const THANKS_UNKNOWN_TEXT = '知らない種類の知らせが届きました（新しい版で読めます）';
export function checkThanksBody(body: Body): { type: string; text: string; known: boolean } {
  const p = body.payload;
  if (!isObj(p) || typeof p.type !== 'string') throw new Reject('E_BODY_SCHEMA', 'thanks shape');
  if (p.type === FIND_TYPE) {
    if (body.in_reply_to !== null || Object.keys(p).some(k => !['type', 'text', 'source', 'title'].includes(k))) throw new Reject('E_BODY_SCHEMA', 'find shape');
    findPayload(p.text as string, p.source as string | undefined, p.title as string | undefined);
    return { type: p.type, text: JSON.stringify(p), known: true };
  }
  if (p.type === INTRODUCE_ACCEPT_TYPE) {
    if (body.in_reply_to !== null || !parseIntroduceAccept(p)) throw new Reject('E_BODY_SCHEMA', 'introduce accept shape');
    return { type: p.type, text: JSON.stringify(p), known: true };
  }
  if (PLACE_TYPES.includes(p.type)) return { type: p.type, text: JSON.stringify(p), known: true };
  if (p.type !== THANKS_TYPE) {
    if (!THANKS_TYPE_RE.test(p.type)) throw new Reject('E_BODY_SCHEMA', 'thanks type');
    return { type: p.type, text: JSON.stringify(p), known: false };
  }
  if (Object.keys(p).sort().join() !== 'text,type' || typeof p.text !== 'string') throw new Reject('E_BODY_SCHEMA', 'thanks shape');
  if (p.text.trim() === '' || chars(p.text) > MAX_THANKS_CHARS) throw new Reject('E_BODY_SCHEMA', 'thanks text');
  return { type: p.type, text: p.text, known: true };
}

export interface ThanksInput { to: string; text: string; forTask?: string }
export type ThanksResult = { ok: true; id: string } | { ok: false; code: string; why?: string };

export function thanksByEmail(node: PeerNode, r: ThanksInput): ThanksResult {
  const stopped = node.outgoingStopped(true);
  if (stopped) return { ok: false, code: 'UI_OUTGOING_STOPPED', why: stopped };
  const to = normalizeEmail(r.to);
  if (!to) return { ok: false, code: 'A_BAD_EMAIL', why: 'メールアドレスの形が違います' };
  const e = node.ledger.list().find((x) => x.label === to && !x.revoked && x.verified);
  if (!e) return { ok: false, code: 'A_NOT_ALLOWED', why: 'その相手は許可していません（先に許可してください）' };
  if (typeof r.text !== 'string' || r.text.trim() === '') return { ok: false, code: 'T_EMPTY', why: '祝いの言葉が空です' };
  if (chars(r.text) > MAX_THANKS_CHARS) return { ok: false, code: 'T_TOO_LONG', why: `祝いの言葉は ${MAX_THANKS_CHARS} 文字までです（今 ${chars(r.text)} 文字）` };
  let inReplyTo: string | null = null;
  if (r.forTask) {
    const f = r.forTask.trim();
    const hit = f.length < THANKS_ID_MIN ? [] : node.receivedAnswers().filter((a) => a.taskId.startsWith(f));
    if (hit.length !== 1) return { ok: false, code: 'T_BAD_FOR', why: hit.length > 1 ? '届いた答えの ID が複数に当たります（もう少し長く）' : `届いた答えの ID が見つかりません（先頭 ${THANKS_ID_MIN} 文字以上）` };
    if (hit[0].peer !== e.sig) return { ok: false, code: 'T_BAD_FOR', why: 'その答えは、宛先の相手から届いたものではありません' };
    inReplyTo = hit[0].responseId;
  }
  try { return { ok: true, id: node.draftThanks(e.sig, r.text, inReplyTo, THANKS_TTL_SEC) }; }
  catch (err) { return { ok: false, code: String((err as { code?: string }).code ?? 'error').slice(0, 40) }; }
}

export function introduceAcceptByEmail(node: PeerNode, r: { to: string; email: string; request: string }): ThanksResult {
  const stopped = node.outgoingStopped(true);
  if (stopped) return { ok: false, code: 'UI_OUTGOING_STOPPED', why: stopped };
  const to = normalizeEmail(r.to);
  if (!to) return { ok: false, code: 'A_BAD_EMAIL' };
  const e = node.ledger.list().find((x) => x.label === to && !x.revoked && x.verified);
  if (!e) return { ok: false, code: 'A_NOT_ALLOWED' };
  try { return { ok: true, id: node.draftThanksPayload(e.sig, introduceAcceptPayload(r.email, r.request), null, THANKS_TTL_SEC) }; }
  catch (err) { return { ok: false, code: String((err as { code?: string }).code ?? 'error').slice(0, 40) }; }
}
