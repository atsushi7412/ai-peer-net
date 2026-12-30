import { createHash, randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { fsReason } from './ledger.ts';

export const LOCK_FILE = 'node.lock';
export interface LockHolder { pid: number; startedAt: string; cmd: string }

export class NodeBusy extends Error {
  readonly holder: LockHolder | null;
  constructor(file: string, holder: LockHolder | null, why?: string) {
    const tail = `動いていないのにこの表示が出るときは、ほかの窓で run と startup-check が動いていないことを確かめてから（分からなければ PC を再起動してから）、${file} を消して打ち直してください。`;
    super(holder && why
      ? `このノードの使用中の印（${file}）を、前に動いた ${holder.cmd}（PID ${holder.pid}。もう動いていません）から引き継げませんでした（${why}）。少し待って打ち直してください。${tail}`
      : why
      ? `このノードの使用中の印（${file}）を置けませんでした（${why}）。ノードのフォルダの権限、ほかのプログラム（同期やウイルス対策のソフトなど）が開いていないか、ディスクの空きを確かめ、少し待って打ち直してください。${tail}`
      : holder
      ? `このノードは、別の ${holder.cmd}（PID ${holder.pid}、${holder.startedAt} に起動）が使っています。同じノードで run と startup-check を同時には動かしません。先に動いているほうを止めて（その窓で Ctrl+C）から、打ち直してください。${tail}`
      : `このノードの使用中の印（${file}）が読めません。別の run か startup-check が起動している途中かもしれません。少し待って打ち直してください。${tail}`);
    this.holder = holder; this.name = 'NodeBusy';
  }
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as { code?: string }).code !== 'ESRCH'; }
}

export function parseHolder(t: string): LockHolder | null {
  try {
    const x = JSON.parse(t) as { pid?: unknown; startedAt?: unknown; cmd?: unknown };
    if (!Number.isSafeInteger(x.pid) || (x.pid as number) < 1) return null;
    const startedAt = typeof x.startedAt === 'string' && /^[0-9TZ:.+-]{1,40}$/.test(x.startedAt) ? x.startedAt : '?';
    const cmd = typeof x.cmd === 'string' && /^[a-z-]{1,20}$/.test(x.cmd) ? x.cmd : '?';
    return { pid: x.pid as number, startedAt, cmd };
  } catch { return null; }
}
const readOr = (f: string): string | null => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

export interface LockOptions { pid?: number; now?: () => Date; alive?: (pid: number) => boolean; onClaim?: () => void; open?: (file: string, flags: 'wx') => number; beforeReplace?: () => void;
  bootTimeMs?: () => number }

export const BOOT_MARGIN_MS = 30_000;
export const systemBootMs = (): number => Date.now() - uptime() * 1000;
export function startedBeforeBoot(startedAt: string, bootMs: number): boolean {
  if (startedAt === '?') return false;
  const t = Date.parse(startedAt);
  return Number.isFinite(t) && t < bootMs - BOOT_MARGIN_MS;
}

const CLAIM_STALE_MS = 10000;
const nap = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const claimAge = (text: string, claim: string): number => {
  try { const at = Number((JSON.parse(text) as { at?: unknown }).at); if (Number.isFinite(at)) return Date.now() - at; } catch { /* 下で、ファイルの時刻 */ }
  try { return Date.now() - statSync(claim).mtimeMs; } catch { return 0; }
};
export function sweepClaim(claim: string, afterRead?: () => void): void {
  const text = readOr(claim);
  if (text === null || Math.abs(claimAge(text, claim)) <= CLAIM_STALE_MS) return;
  afterRead?.();
  const moved = `${claim}.sweep-${randomBytes(4).toString('hex')}`;
  try { renameSync(claim, moved); } catch { return; }
  if (readOr(moved) !== text) { try { linkSync(moved, claim); } catch { /* 別の札がある */ } }
  try { rmSync(moved, { force: true }); } catch { /* 消せなければ、印を取れたときの掃除（sweepLeftovers）で消す */ }
}
const LEFTOVER_RE = /^node\.lock\.(?:[0-9]+-[0-9a-f]{8}\.tmp|takeover-[0-9a-f]{12}\.sweep-[0-9a-f]{8})$/;
const CLAIM_RE = /^node\.lock\.takeover-[0-9a-f]{12}$/;
export function sweepLeftovers(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (CLAIM_RE.test(n)) sweepClaim(p);
      else if (LEFTOVER_RE.test(n) && Math.abs(Date.now() - statSync(p).mtimeMs) > CLAIM_STALE_MS) rmSync(p, { force: true });
    } catch { /* 消せなければ、次に印を取れたときにまた試す */ }
  }
}
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_TRIES = 5, RENAME_NAP_MS = 20;
type Takeover = { ok: true } | { ok: false; err?: unknown };
function takeover(file: string, stale: string, mine: string, tag: string, onClaim?: () => void, open: (f: string, flags: 'wx') => number = openSync, beforeReplace?: () => void): Takeover {
  const claim = `${file}.takeover-${createHash('sha256').update(stale).digest('hex').slice(0, 12)}`;
  const myClaim = JSON.stringify({ at: Date.now(), tag }) + '\n';
  let fd: number;
  try { fd = open(claim, 'wx'); }
  catch (e) {
    if ((e as { code?: string }).code !== 'EEXIST') return { ok: false, err: e };
    sweepClaim(claim);
    return { ok: false };
  }
  try { writeSync(fd, myClaim); }
  catch (e) { try { closeSync(fd); rmSync(claim, { force: true }); } catch { /* 古い札として、印を取れたときの掃除（sweepLeftovers）で消す */ } return { ok: false, err: e }; }
  closeSync(fd);
  const tmp = `${file}.${tag}.tmp`;
  try {
    onClaim?.();
    if (readOr(file) !== stale) return { ok: false };
    beforeReplace?.();
    writeFileSync(tmp, mine, { flag: 'wx' });
    let err: unknown = null;
    for (let k = 0; k < RENAME_TRIES; k++) {
      if (readOr(claim) !== myClaim || readOr(file) !== stale) return { ok: false };
      try { renameSync(tmp, file); return { ok: true }; }
      catch (e) { if (!RETRYABLE.has(String((e as { code?: string }).code))) return { ok: false, err: e }; err = e; nap(RENAME_NAP_MS); }
    }
    return { ok: false, err };
  } catch (e) { return { ok: false, err: e }; }
  finally {
    try { rmSync(tmp, { force: true }); } catch { /* 消せなければ、印を取れたときの掃除（sweepLeftovers）で消す */ }
    try { if (readOr(claim) === myClaim) rmSync(claim, { force: true }); } catch { /* 古い札として、印を取れたときの掃除（sweepLeftovers）か、次の取り手の sweepClaim で消す */ }
  }
}

export function acquireNodeLock(dir: string, cmd: string, o: LockOptions = {}): () => void {
  const file = join(dir, LOCK_FILE);
  const pid = o.pid ?? process.pid;
  const mine = JSON.stringify({ pid, startedAt: (o.now?.() ?? new Date()).toISOString(), cmd }) + '\n';
  const alive = o.alive ?? pidAlive;
  const startedBeforeBootNow = (startedAt: string): boolean => { const b = bootMs(); return b !== null && startedBeforeBoot(startedAt, b); };
  const bootMs = (): number | null => o.bootTimeMs ? o.bootTimeMs() : o.now ? null : systemBootMs();
  const tag = `${pid}-${randomBytes(4).toString('hex')}`;
  const release = (): void => { try { if (readOr(file) === mine) rmSync(file, { force: true }); } catch { /* 消せなくても、次の起動が死んだ印として引き継ぐ */ } };
  const got = (): (() => void) => { sweepLeftovers(dir); return release; };
  let renameErr: unknown = null;
  const open = o.open ?? openSync;
  for (let i = 0; ; i++) {
    let fd: number;
    try { fd = open(file, 'wx'); }
    catch (e) {
      const code = (e as { code?: string }).code;
      if (code !== 'EEXIST') {
        if (RETRYABLE.has(String(code)) && i < 5) { nap(50); continue; }
        throw new NodeBusy(file, null, fsReason(e));
      }
      const text = readOr(file);
      if (text === null && i < 5) continue;
      const holder = text === null ? null : parseHolder(text);
      const dead = holder !== null && (holder.pid === pid || !alive(holder.pid) || startedBeforeBootNow(holder.startedAt));
      if (!dead || i >= 5) throw new NodeBusy(file, holder, dead && renameErr ? fsReason(renameErr) : undefined);
      const t = takeover(file, text!, mine, tag, o.onClaim, open, o.beforeReplace);
      if (t.ok) return got();
      if (t.err) renameErr = t.err;
      nap(50);
      continue;
    }
    try { writeSync(fd, mine); }
    catch (e) { try { closeSync(fd); rmSync(file, { force: true }); } catch { /* 消せなければ、空の印は「読めない印」として出る */ } throw new NodeBusy(file, null, fsReason(e)); }
    closeSync(fd);
    return got();
  }
}
