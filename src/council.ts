import { randomBytes } from 'node:crypto';
import type { AnswerRow, OutRow, TaskRow } from './state.ts';
import { declineCodeFromWhy } from './decline.ts';

export const BUNDLE_RE = /^c-[0-9a-f]{16}$/;
export const MIN_COUNCIL = 2;
export const MAX_COUNCIL = 8;
export const newBundleId = (): string => `c-${randomBytes(8).toString('hex')}`;

export type CouncilKind = 'answered' | 'deferred' | 'declined' | 'pending' | 'expired' | 'canceled';
export interface CouncilItem {
  request: string; peer: string; kind: CouncilKind;
  code?: string;
  at: number | null;
  model?: string | null; text?: string; truncated?: boolean;
}
export interface Council { bundle: string; createdAt: number; items: CouncilItem[]; counts: Record<CouncilKind, number> }

const MAX_TEXT = 2000;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function buildCouncils(tasks: TaskRow[], outs: Pick<OutRow, 'taskId' | 'bodyBytes' | 'supersededBy'>[], answers: AnswerRow[], bundle?: string): Council[] {
  const answerOf = new Map(answers.map((a) => [a.taskId, a]));
  const taskOf = new Map(tasks.filter((t) => t.role === 'requester').map((t) => [t.id, t]));
  const groups = new Map<string, CouncilItem[]>();
  const created = new Map<string, number>();
  for (const o of outs) {
    if (o.supersededBy) continue;
    const t = taskOf.get(o.taskId);
    if (!t) continue;
    let b: unknown;
    try { b = (JSON.parse(Buffer.from(o.bodyBytes).toString('utf8')) as { payload?: { bundle?: unknown } }).payload?.bundle; } catch { continue; }
    const id = str(b);
    if (!id || !BUNDLE_RE.test(id) || (bundle && id !== bundle)) continue;
    const a = answerOf.get(t.id);
    const item: CouncilItem = { request: t.id, peer: t.peer, kind: 'pending', at: null };
    const dc = declineCodeFromWhy(t.history.at(-1)?.why);
    if (dc) { item.kind = 'declined'; item.code = dc; item.at = t.history.at(-1)!.at; }
    else if (t.state === 'completed' && a) {
      let p: Record<string, unknown> = {};
      try { const v = JSON.parse(a.payload); if (v && typeof v === 'object' && !Array.isArray(v)) p = v; } catch { /* 読めない本文は空の答えとして数える */ }
      item.at = a.at;
      if (p.type === 'saikaku.answer.deferred') { item.kind = 'deferred'; item.text = str(p.text)?.slice(0, MAX_TEXT); }
      else {
        item.kind = 'answered'; item.model = str(p.model) ?? null;
        const text = str(p.text) ?? str(p.summary) ?? JSON.stringify(p).slice(0, MAX_TEXT);
        item.text = text.slice(0, MAX_TEXT);
        if (p.truncated === true) item.truncated = true;
      }
    } else if (t.state === 'expired') item.kind = 'expired';
    else if (t.state === 'canceled' || t.state === 'failed' || t.state === 'rejected') item.kind = 'canceled';
    (groups.get(id) ?? groups.set(id, []).get(id)!).push(item);
    created.set(id, Math.min(created.get(id) ?? Infinity, t.history[0]?.at ?? 0));
  }
  return [...groups].map(([id, items]) => {
    const counts: Record<CouncilKind, number> = { answered: 0, deferred: 0, declined: 0, pending: 0, expired: 0, canceled: 0 };
    for (const i of items) counts[i.kind]++;
    return { bundle: id, createdAt: created.get(id) ?? 0, items, counts };
  }).sort((x, y) => x.createdAt - y.createdAt);
}

export function splitRecipients(to: string): string[] {
  return [...new Set(to.split(/[\s,;、]+/).map((x) => x.trim()).filter(Boolean))];
}
