import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Json } from './canon.ts';
import { normalizeEmail } from './email-directory.ts';
import { REACH_HOPS_MAX } from './reach.ts';

export const INTRODUCE_REQUEST_TYPE = 'saikaku.introduce.request';
export const INTRODUCE_ACCEPT_TYPE = 'saikaku.introduce.accept';
export const MAX_INTRODUCE_CHARS = 2000;
const ID_RE = /^[0-9a-f]{64}$/;

export function makeIntroduceRequest(i: { text: string; email: string }): { [k: string]: Json } {
  if (typeof i.text !== 'string' || !i.text.trim() || [...i.text].length > MAX_INTRODUCE_CHARS) throw new RangeError('text');
  const email = normalizeEmail(i.email);
  if (!email) throw new RangeError('email');
  return { type: INTRODUCE_REQUEST_TYPE, text: i.text, email, reach: { hops_max: REACH_HOPS_MAX } };
}
export function introduceAcceptPayload(email: string, request: string): { [k: string]: Json } {
  const e = normalizeEmail(email);
  if (!e || !ID_RE.test(request)) throw new RangeError('introduce accept');
  return { type: INTRODUCE_ACCEPT_TYPE, email: e, request };
}
export function parseIntroduceAccept(p: { [k: string]: Json }): { email: string; request: string } | null {
  if (p.type !== INTRODUCE_ACCEPT_TYPE) return null;
  if (Object.keys(p).some((k) => !['type', 'email', 'request'].includes(k))) return null;
  if (typeof p.email !== 'string' || typeof p.request !== 'string' || !ID_RE.test(p.request)) return null;
  const e = normalizeEmail(p.email);
  return e && e === p.email ? { email: e, request: p.request } : null;
}

export function readIntroduceRequest(dir: string, idOrPrefix: string): { taskId: string; peer: string; email: string } | { error: 'none' | 'many' | 'kind' } {
  const f = join(dir, 'state.sqlite');
  if (!existsSync(f)) return { error: 'none' };
  const db = new DatabaseSync(f, { readOnly: true });
  try {
    const rows = db.prepare('SELECT task_id, peer, payload FROM requests WHERE task_id = ? OR (length(?) >= 8 AND task_id LIKE ? ESCAPE \'\\\')').all(idOrPrefix, idOrPrefix, idOrPrefix.replace(/[\\%_]/g, '\\$&') + '%') as any[];
    if (rows.length === 0) return { error: 'none' };
    if (rows.length > 1) return { error: 'many' };
    let p: { type?: unknown; email?: unknown } = {};
    try { p = JSON.parse(String(rows[0].payload)); } catch { return { error: 'kind' }; }
    if (p.type !== INTRODUCE_REQUEST_TYPE || typeof p.email !== 'string' || !normalizeEmail(p.email)) return { error: 'kind' };
    return { taskId: String(rows[0].task_id), peer: String(rows[0].peer), email: normalizeEmail(p.email)! };
  } finally { db.close(); }
}
