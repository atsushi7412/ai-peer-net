import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readAnswerRow } from './renga.ts';
import { StateStore } from './state.ts';
import type { EventLog } from './log.ts';

export const USEFUL_VIA = ['ui', 'mcp', 'cli'] as const;
export type UsefulVia = (typeof USEFUL_VIA)[number];
export const isUsefulVia = (v: unknown): v is UsefulVia => typeof v === 'string' && (USEFUL_VIA as readonly string[]).includes(v);
export const USEFUL_EVENT = 'useful.marked';

export type UsefulCode = 'U_SHORT' | 'U_NONE' | 'U_MANY' | 'U_NOT_COMPLETED';
export const USEFUL_TEXT: Record<UsefulCode, string> = {
  U_SHORT: '件の ID は 8 文字以上で指定してください',
  U_NONE: 'その ID の届いた答えはありません',
  U_MANY: 'その ID に合う答えが複数あります（もっと長く指定してください）',
  U_NOT_COMPLETED: 'その件は答えでなく辞退・失敗で閉じています（「役に立った」は、届いた答えにだけ付けられます）',
};
export type MarkUsefulResult =
  | { ok: true; taskId: string; peer: string; at: number; first: boolean }
  | { ok: false; code: UsefulCode; why: string };

export interface MarkUsefulOpts {
  via: UsefulVia;
  now: number;
  log?: EventLog | null;
  node?: string;
  state?: StateStore;
}

export function markUseful(dir: string, idOrPrefix: string, o: MarkUsefulOpts): MarkUsefulResult {
  const id = String(idOrPrefix ?? '').trim();
  if (id.length < 8) return { ok: false, code: 'U_SHORT', why: USEFUL_TEXT.U_SHORT };
  const row = readAnswerRow(dir, id);
  if ('error' in row) { const code = row.error === 'many' ? 'U_MANY' : 'U_NONE'; return { ok: false, code, why: USEFUL_TEXT[code] }; }
  if (row.state !== 'completed') return { ok: false, code: 'U_NOT_COMPLETED', why: USEFUL_TEXT.U_NOT_COMPLETED };
  const st = o.state ?? new StateStore(join(dir, 'state.sqlite'));
  let first: boolean;
  try { first = st.saveUseful({ taskId: row.taskId, at: o.now, via: o.via }); }
  finally { if (!o.state) st.close(); }
  if (first && o.log) { try { o.log.emit(USEFUL_EVENT, o.node ?? '', { task: row.taskId.slice(0, 8), via: o.via }); } catch { /* 記録に書けなくても、useful の表には残っている */ } }
  return { ok: true, taskId: row.taskId, peer: row.peer, at: o.now, first };
}

export function listUseful(dir: string): { taskId: string; at: number; via: UsefulVia }[] {
  const f = join(dir, 'state.sqlite');
  if (!existsSync(f)) return [];
  const st = new StateStore(f);
  try { return st.loadUseful(); } finally { st.close(); }
}
