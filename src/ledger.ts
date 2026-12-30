import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BUSY_WAITS_MS, fsReason, retryBusy } from './log.ts';

export type LedgerKind = 'gate' | 'daily' | 'dryrun' | 'measure';
export const LEDGER_KINDS: readonly LedgerKind[] = ['gate', 'daily', 'dryrun', 'measure'];
export const KEY_CONSOLE_NAME = 'unknown';

export interface LedgerRow {
  ts: string; peer: string; kind: LedgerKind; ok: boolean; error?: string | null;
  ms_total: number | null; ms_api: number | null;
  tok_in: number | null; tok_out: number | null; tok_cache_w: number | null; tok_cache_r: number | null;
  model: string | null; cost_usd: number | null; key: string; node: string;
  count_usd?: number; count_by?: 'worst' | 'fixed';
}

export const defaultStateDir = (): string => join(homedir(), '.local', 'state', 'ai-peer-net');
export const defaultLedgerFile = (): string => join(defaultStateDir(), 'ledger', 'cost-ledger.jsonl');

export function localIso(nowSec: number): string {
  const d = new Date(nowSec * 1000);
  const off = -d.getTimezoneOffset();
  const p = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? '+' : '-'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}
export const localDate = (nowSec: number): string => localIso(nowSec).slice(0, 10);

export type LedgerProblem = 'ledger_corrupt' | 'ledger_missing' | 'ledger_unreadable' | 'ledger_unwritable';
export class LedgerUnreadable extends Error {
  readonly why: LedgerProblem;
  constructor(why: LedgerProblem, message: string) { super(message); this.why = why; this.name = 'LedgerUnreadable'; }
}
function rowOk(x: unknown): x is LedgerRow {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const r = x as Record<string, unknown>, c = r.cost_usd, n = r.count_usd;
  return typeof r.ts === 'string' && LEDGER_KINDS.includes(r.kind as LedgerKind) && (c === undefined || c === null || (typeof c === 'number' && Number.isFinite(c) && c >= 0))
    && (n === undefined || (typeof n === 'number' && Number.isFinite(n) && n >= 0));
}
const STOP_TEXT = '使った額が分からないので、回答係は AI を呼びません（0円とは数えません）';
const HINT_CORRUPT = '手がかり：PC が書き込みの途中で止まると、行が途中で切れることがあります。台帳は1行が1回分のテキストです。直す前に台帳の写しを取り、出た行の番号を運営に知らせてください（行を消すと、その回の費用が数えられなくなります）';
const HINT_MISSING = '手がかり：台帳を消したり動かしたりしていないか、ごみ箱やバックアップに無いかを確かめ、あれば元の場所に戻してください。バックアップから戻したときは、戻したファイルが読み取り専用になっていないかも確かめてください。見つからなければ、運営に知らせてください（空の台帳を作り直すと、使った額が 0円 に戻ってしまうので、作り直しません）';
const HINT_UNREADABLE = '手がかり：ほかのプログラム（表計算・エディタ・同期やウイルス対策のソフトなど）が台帳を開いていないか、台帳のファイルとフォルダの権限が変わっていないかを確かめてください';
const HINT_UNWRITABLE = '手がかり：台帳のファイルとフォルダが読み取り専用になっていないか、ほかのプログラム（表計算・エディタ・同期やウイルス対策のソフトなど）が台帳を開いていないか、ディスクに空きがあるかを確かめ、直したら起動し直してください（起動し直すまでは、直っても AI を呼びません）。AI を呼んだ後に書けなかった回があれば、その回の費用は台帳に入っていないので、運営に知らせてください';
export { BUSY_WAITS_MS, fsReason };
function present(f: string): boolean {
  try { return statSync(f, { throwIfNoEntry: false }) !== undefined; }
  catch (e) { if ((e as { code?: string }).code === 'ENOTDIR') return false; throw e; }
}
const openForAppend = (file: string, waits: readonly number[]): void => { retryBusy(() => closeSync(openSync(file, 'a')), waits); };

export class CostLedger {
  readonly file: string;
  readonly #busyWaits: readonly number[];
  constructor(file: string = defaultLedgerFile(), opts: { busyWaitsMs?: readonly number[] } = {}) { this.file = file; this.#busyWaits = opts.busyWaitsMs ?? BUSY_WAITS_MS; }
  get markFile(): string { return `${this.file}.created`; }
  #unwritable: LedgerUnreadable | null = null;
  onUnwritable?: (e: LedgerUnreadable) => void;
  get unwritable(): LedgerUnreadable | null { return this.#unwritable; }
  #opened = false;
  #markSeen = false;
  #goneWhy(): string | null {
    if (present(this.markFile)) { this.#markSeen = true; return `台帳を作った印 ${basename(this.markFile)} はあります`; }
    if (this.#opened) return 'このプロセスで一度開いた台帳です';
    return this.#markSeen ? `台帳を作った印 ${basename(this.markFile)} を、このプロセスで一度見ています（今は印も消えています）` : null;
  }
  #fail(e: unknown, hint = HINT_UNWRITABLE, lost?: string): LedgerUnreadable {
    if (!this.#unwritable) {
      const why = typeof e === 'string' ? e : fsReason(e);
      this.#unwritable = new LedgerUnreadable('ledger_unwritable', `費用の台帳（${this.file}）に書き込めません（${why}）。${lost ? `${lost}。` : ''}使った額を台帳に残せないので、回答係は AI を呼びません。${hint}。`);
      try { this.onUnwritable?.(this.#unwritable); } catch { /* 表示の失敗で止めない */ }
    }
    return this.#unwritable;
  }
  append(row: LedgerRow): void {
    if (this.#unwritable) throw this.#unwritable;
    const lost = `この回の費用（${typeof row.cost_usd === 'number' ? `${row.cost_usd} USD` : '額は分かりません'}）は、台帳にも上限の計算にも入っていません`;
    try {
      const gone = present(this.file) ? null : this.#goneWhy();
      if (gone) throw this.#fail(`台帳が見つかりません。${gone}。新しい台帳は作りません`, `${HINT_MISSING}。戻したら、起動し直してください（起動し直すまでは AI を呼びません）。この回の費用は台帳に入っていないので、運営に知らせてください`, lost);
      mkdirSync(dirname(this.file), { recursive: true });
      const line = JSON.stringify(row) + '\n';
      retryBusy(() => appendFileSync(this.file, line), this.#busyWaits);
    } catch (e) { throw e instanceof LedgerUnreadable ? e : this.#fail(e, HINT_UNWRITABLE, lost); }
    this.#opened = true;
    try { this.#mark(); } catch { /* 行は書けた。印は open() で必ず置く */ }
  }
  checkWritable(): void {
    if (this.#unwritable) throw this.#unwritable;
    try {
      if (!present(this.file)) {
        const gone = this.#goneWhy();
        if (gone) throw this.#fail(`台帳が見つかりません。${gone}。新しい台帳は作りません`, `${HINT_MISSING}。戻したら、起動し直してください（起動し直すまでは AI を呼びません）`);
        return;
      }
      openForAppend(this.file, this.#busyWaits);
    } catch (e) { throw e instanceof LedgerUnreadable ? e : this.#fail(e); }
  }
  open(): void {
    if (this.#unwritable) throw this.#unwritable;
    try {
      if (!present(this.file)) {
        if (this.#goneWhy()) this.strictRows();
        mkdirSync(dirname(this.file), { recursive: true });
      }
      openForAppend(this.file, this.#busyWaits);
      this.#mark();
    } catch (e) { throw e instanceof LedgerUnreadable ? e : this.#fail(e); }
    this.#opened = true;
    this.strictRows();
  }
  #mark(): void { if (!present(this.markFile)) writeFileSync(this.markFile, JSON.stringify({ created: new Date().toISOString() }) + '\n'); }
  strictRows(): LedgerRow[] {
    if (this.#unwritable) throw this.#unwritable;
    let text: string;
    try {
      if (!present(this.file)) {
        const gone = this.#goneWhy();
        if (gone) throw new LedgerUnreadable('ledger_missing', `費用の台帳が見つかりません（${this.file}。${gone}）。${STOP_TEXT}。${HINT_MISSING}。`);
        return [];
      }
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e instanceof LedgerUnreadable) throw e;
      throw new LedgerUnreadable('ledger_unreadable', `費用の台帳（${this.file}）を読めません（${fsReason(e)}）。${STOP_TEXT}。${HINT_UNREADABLE}。`);
    }
    const out: LedgerRow[] = [], bad: number[] = [];
    text.split('\n').forEach((l, i) => {
      if (!l.trim()) return;
      let x: unknown;
      try { x = JSON.parse(l); } catch { bad.push(i + 1); return; }
      if (rowOk(x)) out.push(x); else bad.push(i + 1);
    });
    if (bad.length > 0) throw new LedgerUnreadable('ledger_corrupt', `費用の台帳（${this.file}）に読めない行があります（${bad.slice(0, 5).join('・')} 行目${bad.length > 5 ? `ほか。計 ${bad.length} 行` : ''}）。${STOP_TEXT}。${HINT_CORRUPT}。`);
    return out;
  }
  rows(): LedgerRow[] {
    if (!existsSync(this.file)) return [];
    const out: LedgerRow[] = [];
    for (const l of readFileSync(this.file, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { out.push(JSON.parse(l) as LedgerRow); } catch { /* 壊れた行は数えない */ }
    }
    return out;
  }
  totalUsd(unknownCostUsd = 0): number {
    let s = 0;
    for (const r of this.strictRows()) {
      if (!LEDGER_KINDS.includes(r.kind)) continue;
      if (typeof r.cost_usd === 'number') s += r.cost_usd;
      else if (r.error !== 'spawn_error' && unknownCostUsd > 0) s += Math.max(unknownCostUsd, typeof r.count_usd === 'number' ? r.count_usd : 0);
    }
    return s;
  }
  countOnDate(date: string, kind?: LedgerKind): number {
    return this.strictRows().filter((r) => r.ts.slice(0, 10) === date && (!kind || r.kind === kind)).length;
  }
  daily(): Record<string, { n: number; ok: number; ng: number; cost_usd: number; tok_in: number; tok_out: number }> {
    const m: Record<string, { n: number; ok: number; ng: number; cost_usd: number; tok_in: number; tok_out: number }> = {};
    for (const r of this.rows()) {
      const d = (m[r.ts.slice(0, 10)] ??= { n: 0, ok: 0, ng: 0, cost_usd: 0, tok_in: 0, tok_out: 0 });
      d.n++; if (r.ok) d.ok++; else d.ng++;
      d.cost_usd += r.cost_usd ?? 0; d.tok_in += r.tok_in ?? 0; d.tok_out += r.tok_out ?? 0;
    }
    return m;
  }
}
