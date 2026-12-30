import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { RELAY_ORIGINS } from './inbox-relay.ts';
import { isWeakEd25519 } from './keys.ts';
import { pidAlive } from './node-lock.ts';

export interface PeerRecord {
  label: string; sig: string; enc: string; inbox: string;
  introducedBy: string | null;
  source: 'card' | 'invite' | 'email';
  addedAt: number;
  revoked: boolean; revokedAt: number | null;
  email?: string | null;
  allowedAt?: number | null;
}
export interface CardInput { label: string; sig: string; enc: string; inbox: string }
export const LABEL_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const peersFile = (dir: string): string => join(dir, 'peers.json');

export const PEER_CODES = ['P_FILE', 'P_CARD', 'P_RELAY', 'P_SELF', 'P_KEY_MISMATCH', 'P_LABEL_TAKEN', 'P_PEER_REVOKED', 'P_NOT_FOUND'] as const;
export type PeerCode = (typeof PEER_CODES)[number];
export class PeerError extends Error {
  readonly code: PeerCode;
  constructor(code: PeerCode, detail: string) { super(`${code}: ${detail}`); this.code = code; this.name = 'PeerError'; }
}

export function loadPeers(dir: string): PeerRecord[] {
  const f = peersFile(dir);
  if (!existsSync(f)) return [];
  const v = JSON.parse(readFileSync(f, 'utf8')) as unknown;
  if (!Array.isArray(v)) throw new PeerError('P_FILE', 'peers.json の形が不正（配列ではない）');
  return v as PeerRecord[];
}
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const napSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
export function replaceFile(tmp: string, target: string, io: { rename?: (from: string, to: string) => void } = {}): void {
  const mv = io.rename ?? renameSync;
  try {
    for (let k = 0; ; k++) {
      try { mv(tmp, target); return; }
      catch (e) { if (k >= 4 || !BUSY.has(String((e as { code?: string }).code))) throw e; napSync(20 * (k + 1)); }
    }
  } finally { try { rmSync(tmp, { force: true }); } catch { /* 置き換えた後は、もう無い */ } }
}
export function savePeers(dir: string, recs: PeerRecord[]): void {
  const f = peersFile(dir);
  const tmp = `${f}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(recs, null, 2), { flag: 'wx' }); }
  catch (e) { try { rmSync(tmp, { force: true }); } catch { /* 作れていない */ } throw e; }
  replaceFile(tmp, f);
}

export const PEERS_LOCK_WAIT_MS = 3000;
export const PEERS_LOCK_STALE_MS = 30000;
export class PeersBusy extends Error {
  readonly detail: string;
  constructor(detail: string) { super(`peers.json の書き込みの印（peers.json.lock）を取れませんでした（${detail}）`); this.detail = detail; this.name = 'PeersBusy'; }
}
export interface PeersLockOptions { waitMs?: number; staleMs?: number; alive?: (pid: number) => boolean }
const readOr = (f: string): string | null => { try { return readFileSync(f, 'utf8'); } catch { return null; } };
const idOf = (f: string): string | null => { try { const s = statSync(f, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };
function readLock(lock: string): { text: string; id: string; mtimeMs: number } | null {
  let fd: number;
  try { fd = openSync(lock, 'r'); } catch { return null; }
  try { const s = fstatSync(fd, { bigint: true }); return { text: readFileSync(fd, 'utf8'), id: `${s.dev}:${s.ino}`, mtimeMs: Number(s.mtimeMs) }; }
  catch { return null; }
  finally { try { closeSync(fd); } catch { /* 読み終えている */ } }
}
function sweepStaleLock(lock: string, staleMs: number, alive: (pid: number) => boolean): boolean {
  const seen = readLock(lock);
  if (seen === null) return true;
  const { text } = seen;
  let pid = NaN, at = NaN;
  try { const j = JSON.parse(text) as { pid?: unknown; at?: unknown }; pid = Number(j.pid); at = Number(j.at); } catch { /* 下で、ファイルの時刻 */ }
  if (!Number.isFinite(at)) at = seen.mtimeMs;
  const old = Math.abs(Date.now() - at) > staleMs;
  const dead = Number.isSafeInteger(pid) && pid > 0 && (pid === process.pid || !alive(pid));
  if (!old && !dead) return false;
  if (idOf(lock) !== seen.id) return true;
  const moved = `${lock}.stale-${randomBytes(4).toString('hex')}`;
  try { renameSync(lock, moved); } catch { return false; }
  if (idOf(moved) !== seen.id) { try { linkSync(moved, lock); } catch { /* 別の印がある */ } }
  try { rmSync(moved, { force: true }); } catch { /* 残っても、名前が印と違うので害は無い */ }
  return true;
}
export function withPeersLock<T>(dir: string, f: () => T, o: PeersLockOptions = {}): T {
  const lock = `${peersFile(dir)}.lock`;
  const token = randomBytes(6).toString('hex');
  let mine = '';
  const deadline = Date.now() + (o.waitMs ?? PEERS_LOCK_WAIT_MS);
  for (let sweeps = 0; ;) {
    let fd: number;
    try { fd = openSync(lock, 'wx'); }
    catch (e) {
      const code = String((e as { code?: string }).code);
      if (code === 'EEXIST' && sweeps < 20 && sweepStaleLock(lock, o.staleMs ?? PEERS_LOCK_STALE_MS, o.alive ?? pidAlive)) { sweeps++; continue; }
      if (code !== 'EEXIST' && !BUSY.has(code)) throw e;
      if (Date.now() >= deadline) throw new PeersBusy(code === 'EEXIST' ? 'ほかの操作が書いています' : code);
      napSync(15 + Math.floor(Math.random() * 20));
      continue;
    }
    mine = JSON.stringify({ pid: process.pid, at: Date.now(), token });
    try { writeSync(fd, mine); }
    catch (e) { try { closeSync(fd); rmSync(lock, { force: true }); } catch { /* 空の印は、時刻で古い印になる */ } throw e; }
    closeSync(fd);
    try { return f(); }
    finally { try { if (readOr(lock) === mine) rmSync(lock, { force: true }); } catch { /* 消せなければ、次の取り手が古い印として消す */ } }
  }
}
export function updatePeers<T>(dir: string, f: (recs: PeerRecord[]) => { save: PeerRecord[] | null; result: T }, o: PeersLockOptions = {}): T {
  return withPeersLock(dir, () => { const r = f(loadPeers(dir)); if (r.save) savePeers(dir, r.save); return r.result; }, o);
}

export function checkCard(c: unknown, allowedRelay: string): asserts c is CardInput {
  const o = c as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || typeof o.label !== 'string' || typeof o.sig !== 'string' || typeof o.enc !== 'string' || typeof o.inbox !== 'string') throw new PeerError('P_CARD', '名刺の形が違う（label・sig・enc・inbox が要る）');
  if (!LABEL_RE.test(o.label)) throw new PeerError('P_CARD', '名刺の名前は英数字と _- の 1〜40 文字');
  for (const [k, v] of [['sig', o.sig], ['enc', o.enc]] as const) {
    const raw = Buffer.from(v, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== v) throw new PeerError('P_CARD', `名刺の ${k} が 32 バイトの鍵の形ではない`);
  }
  if (isWeakEd25519(Buffer.from(o.sig, 'base64url'))) throw new PeerError('P_CARD', '名刺の署名用の鍵が弱い（小さい位数）');
  if (!RELAY_ORIGINS.includes(o.inbox)) throw new PeerError('P_RELAY', `名刺の受信箱が、許可された中継ではない: ${o.inbox.slice(0, 80)}`);
  if (o.inbox !== allowedRelay) throw new PeerError('P_RELAY', `名刺の受信箱が、自分の中継（${allowedRelay}）と違う`);
}

export function addPeer(dir: string, card: CardInput, relay: string, o: { introducedBy?: string | null; source: 'card' | 'invite'; nowSec: number; selfSig?: string }): { record: PeerRecord; added: boolean } {
  checkCard(card, relay);
  if (o.selfSig && card.sig === o.selfSig) throw new PeerError('P_SELF', '自分の名刺は縁に入れられない');
  return updatePeers(dir, (recs) => {
    const bySig = recs.find((r) => r.sig === card.sig);
    if (bySig) {
      if (bySig.revoked) throw new PeerError('P_PEER_REVOKED', `縁（${bySig.label}）は切ってある。名刺を取り込み直しても戻らない（結び直すなら新しい鍵・読み合わせから）`);
      if (bySig.enc !== card.enc) throw new PeerError('P_KEY_MISMATCH', `既にある縁（${bySig.label}）と暗号用の鍵が違う。名刺の差し替えの疑いがあるので取り込まない`);
      return { save: null, result: { record: bySig, added: false } };
    }
    const byLabel = recs.find((r) => r.label === card.label);
    if (byLabel) throw new PeerError('P_LABEL_TAKEN', `名前「${card.label}」は別の鍵の縁が使っている。名刺の差し替えの疑いがあるので取り込まない`);
    const record: PeerRecord = { label: card.label, sig: card.sig, enc: card.enc, inbox: card.inbox, introducedBy: o.introducedBy ?? null, source: o.source, addedAt: o.nowSec, revoked: false, revokedAt: null };
    recs.push(record);
    return { save: recs, result: { record, added: true } };
  });
}

export function findPeer(dir: string, labelOrSig: string): PeerRecord | undefined {
  return loadPeers(dir).find((r) => r.label === labelOrSig || r.sig === labelOrSig);
}

export function revokePeer(dir: string, label: string, nowSec: number): PeerRecord {
  return updatePeers(dir, (recs) => {
    const r = recs.find((x) => x.label === label);
    if (!r) throw new PeerError('P_NOT_FOUND', `縁「${label}」がありません`);
    if (r.revoked) return { save: null, result: r };
    r.revoked = true; r.revokedAt = nowSec;
    return { save: recs, result: r };
  });
}
