import { appendFileSync, closeSync, openSync } from 'node:fs';

const FORBIDDEN_KEYS = new Set(['body', 'payload', 'text', 'plaintext', 'content', 'bytes', 'secret', 'private']);
const MAX_VALUE = 128;
export type LogValue = string | number | boolean | null;
export interface LogEntry { seq: number; t: number; ev: string; node: string; [k: string]: LogValue }

export const short = (s: string): string => s.slice(0, 8);

export function logSafe(fields: Record<string, LogValue>): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = typeof v === 'string' && v.length > MAX_VALUE ? `${v.slice(0, MAX_VALUE - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : v;
  }
  return out;
}

const FS_REASON: Record<string, string> = {
  EACCES: '権限がありません。読み取り専用になっていないか、持ち主や権限が変わっていないか', EPERM: '権限がありません。読み取り専用になっていないか、持ち主や権限が変わっていないか',
  EBUSY: 'ほかのプログラムがファイルを使っています', ENOSPC: 'ディスクの空きがありません', EROFS: '読み取り専用の場所です',
  EISDIR: '台帳の場所がフォルダになっています', ENOENT: 'ファイルかフォルダが見つかりません', ENOTDIR: '置き場所のフォルダの途中がファイルになっています',
  EMFILE: '開いているファイルが多すぎます', ENFILE: '開いているファイルが多すぎます', EIO: 'ディスクの読み書きの誤りです',
};
export function fsReason(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  const code = typeof c === 'string' && /^[A-Z0-9_]{2,20}$/.test(c) ? c : null;
  return `${(code && FS_REASON[code]) ?? 'ファイルを扱えません'}${code ? `。${code}` : ''}`;
}

export const BUSY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);
export const BUSY_WAITS_MS: readonly number[] = [50, 100, 200, 400];
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
export function retryBusy<T>(op: () => T, waits: readonly number[] = BUSY_WAITS_MS): T {
  for (let k = 0; ; k++) {
    try { return op(); }
    catch (e) { if (k >= waits.length || !BUSY_CODES.has(String((e as { code?: unknown } | null)?.code))) throw e; sleepSync(waits[k]); }
  }
}

const HINT_LOG = '手がかり：記録のファイルとフォルダが読み取り専用になっていないか、ほかのプログラム（表計算・エディタ・同期やウイルス対策のソフトなど）が記録のファイルを開いていないか、ディスクに空きがあるかを確かめ、直したら起動し直してください（起動し直すまでは、直っても止まったままです）';
export class LogUnwritable extends Error {
  readonly why = 'log_unwritable' as const;
  readonly code = 'log_unwritable';
  readonly file: string;
  readonly error: unknown;
  constructor(file: string, error: unknown) {
    super(`記録のファイル（${file}）に書き込めません（${fsReason(error)}）。記録を残せないので、回答係は AI を呼ばず、自分から出す依頼と回答案の承認・送信も止めます。${HINT_LOG}。`);
    this.name = 'LogUnwritable'; this.file = file; this.error = error;
  }
}

export class EventLog {
  entries: LogEntry[] = [];
  writeErrors = 0;
  onUnwritable?: (e: LogUnwritable) => void;
  onEmit?: (e: LogEntry) => void;
  #seq = 0;
  #file: string | null;
  #clock: () => number;
  #busyWaits: readonly number[];
  #unwritable: LogUnwritable | null = null;
  constructor(opts: { file?: string; clock?: () => number; busyWaitsMs?: readonly number[] } = {}) {
    this.#file = opts.file ?? null;
    this.#clock = opts.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#busyWaits = opts.busyWaitsMs ?? BUSY_WAITS_MS;
  }
  get unwritable(): LogUnwritable | null { return this.#unwritable; }
  #fail(e: unknown): LogUnwritable {
    if (!this.#unwritable) {
      this.#unwritable = new LogUnwritable(this.#file ?? '', e);
      try { this.onUnwritable?.(this.#unwritable); } catch { /* 表示の失敗で止めない */ }
    }
    return this.#unwritable;
  }
  checkWritable(): LogUnwritable | null {
    if (!this.#file) return null;
    if (this.#unwritable) return this.#unwritable;
    const f = this.#file;
    try { retryBusy(() => closeSync(openSync(f, 'a')), this.#busyWaits); return null; }
    catch (e) { return this.#fail(e); }
  }
  emit(ev: string, node: string, fields: Record<string, LogValue> = {}): number {
    const seq = this.#record(ev, node, fields);
    const entry = this.entries[this.entries.length - 1];
    try { this.onEmit?.(entry); } catch { /* 聞き手の失敗で記録を止めない */ }
    return seq;
  }
  #record(ev: string, node: string, fields: Record<string, LogValue>): number {
    const entry: LogEntry = { seq: ++this.#seq, t: this.#clock(), ev, node };
    for (const [k, v] of Object.entries(fields)) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error(`log field not allowed: ${k}`);
      if (typeof v === 'string' && v.length > MAX_VALUE) throw new Error(`log value too long: ${k}`);
      entry[k] = v;
    }
    this.entries.push(entry);
    if (this.#file) {
      if (this.#unwritable) { this.writeErrors++; return entry.seq; }
      const f = this.#file;
      try { retryBusy(() => appendFileSync(f, JSON.stringify(entry) + '\n'), this.#busyWaits); }
      catch (e) { this.writeErrors++; this.#fail(e); }
    }
    return entry.seq;
  }
  lines(): string[] { return this.entries.map((e) => JSON.stringify(e)); }
}
