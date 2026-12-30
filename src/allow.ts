import { INVITE_NEEDED_TEXT } from './invite.ts';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { normalizeEmail, type EmailDirectory, type RegisterResult } from './email-directory.ts';
import { isWeakEd25519, type Ledger } from './keys.ts';
import { loadPeers, PeersBusy, replaceFile, updatePeers, withPeersLock, type PeerRecord, type PeersLockOptions } from './peers.ts';

export const ALLOW_CODES = ['A_BAD_EMAIL', 'A_SELF', 'A_NOT_FOUND', 'A_DIRECTORY', 'A_BAD_KEY', 'A_NOT_ALLOWED', 'A_CONFLICT'] as const;
export type AllowCode = (typeof ALLOW_CODES)[number];
export const ALLOW_TEXT: Record<AllowCode, string> = {
  A_BAD_EMAIL: 'メールアドレスの形が違います',
  A_SELF: '自分自身のメールアドレス（自分の鍵）は許可できません',
  A_NOT_FOUND: 'そのメールアドレスは名簿にありません（相手がまだ自分のメールアドレスで起動していないか、中継で相手とつながっていません）',
  A_DIRECTORY: '名簿（中継）に問い合わせられませんでした。時間をおいて、もう一度試してください',
  A_BAD_KEY: '名簿から返った相手の鍵の形が正しくありません。許可しません',
  A_NOT_ALLOWED: 'そのメールアドレスは許可していません',
  A_CONFLICT: '同じ時に、許可の一覧がほかの操作（別の窓の allow・revoke、画面）で変わった（または書き込み中だった）ので、書きませんでした。許可の一覧（peers）を確かめて、もう一度試してください',
};
export const KEY_CHANGED_TEXT = '名簿の鍵が変わっていたので、新しい鍵にしました';
export const replacedText = (replaced: readonly string[], email: string): string => `同じ鍵で許可していた ${replaced.join('、')} を、${email} に替えました（相手がメールアドレスを付け替えた）`;
export const PENDING_TEXT = '中継に同意を記録しました。相手があなたを許可すると、動いている run が自動でやり取りを始めます（run が止まっているときは、次に起動した後）';
export type AllowFail = { ok: false; code: AllowCode; detail?: string };
export type AllowResult = { ok: true; email: string; sig: string; added: boolean; reallowed: boolean; keyChanged: boolean; replaced: string[]; pending: boolean } | AllowFail;
export type RevokeResult = { ok: true; email: string; already: boolean } | AllowFail;

const isKey = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const raw = Buffer.from(v, 'base64url');
  return raw.length === 32 && raw.toString('base64url') === v;
};
const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? (e as Error | null)?.name ?? 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40);
const isEmailRecord = (r: PeerRecord): r is PeerRecord & { email: string } => r.source === 'email' && typeof r.email === 'string';

export const myEmailFile = (dir: string): string => join(dir, 'email.json');
export function readMyEmail(dir: string): string | null {
  const f = myEmailFile(dir);
  if (!existsSync(f)) return null;
  const v = JSON.parse(readFileSync(f, 'utf8')) as { v?: unknown; email?: unknown } | null;
  const e = v && v.v === 1 ? normalizeEmail(v.email) : null;
  if (!e) throw new Error(`${f} の形が不正です（v:1 と正しいメールアドレスが要る）`);
  return e;
}
export function saveMyEmail(dir: string, input: string, nowSec: number): { email: string; previous: string | null } {
  const email = normalizeEmail(input);
  if (!email) throw new Error(`--email の形が違います: ${String(input).slice(0, 80)}`);
  let previous: string | null = null;
  try { previous = readMyEmail(dir); } catch { previous = null; }
  if (previous !== email) {
    const f = myEmailFile(dir);
    writeFileSync(`${f}.tmp`, JSON.stringify({ v: 1, email, setAt: nowSec }, null, 2)); renameSync(`${f}.tmp`, f);
  }
  return { email, previous };
}

const stampOf = (recs: PeerRecord[], email: string): string => {
  const r = recs.find((x) => isEmailRecord(x) && x.email === email);
  return JSON.stringify(r ? [r.sig, r.enc, r.revoked, r.revokedAt ?? null, r.allowedAt ?? null] : null);
};
const busyFail = (e: unknown): AllowFail => { if (e instanceof PeersBusy) return { ok: false, code: 'A_CONFLICT', detail: 'peers_locked' }; throw e; };
export async function allowEmail(dir: string, input: string, directory: EmailDirectory, o: { selfSig: string; selfEmail: string | null; relay: string; nowSec: number; lock?: PeersLockOptions }): Promise<AllowResult> {
  const email = normalizeEmail(input);
  if (!email) return { ok: false, code: 'A_BAD_EMAIL' };
  if (o.selfEmail && email === o.selfEmail) return { ok: false, code: 'A_SELF' };
  const before = stampOf(loadPeers(dir), email);
  let found: { sig: string; enc: string } | null = null, consented = false;
  if (typeof directory.allowPeer === 'function') {
    let c;
    try { c = await directory.allowPeer(email); } catch (e) { return { ok: false, code: 'A_DIRECTORY', detail: codeOf(e) }; }
    if (c && c.ok === true) {
      if (normalizeEmail(c.email) !== email) return { ok: false, code: 'A_DIRECTORY', detail: 'email_mismatch' };
      consented = true;
      if (c.mutual) found = { sig: String(c.sig), enc: String(c.enc) };
    } else {
      const code = String((c as { code?: unknown } | null)?.code ?? '');
      if (code === 'R_BAD_REQUEST') return { ok: false, code: 'A_BAD_EMAIL' };
      if (code !== 'R_UNSUPPORTED') return { ok: false, code: 'A_DIRECTORY', detail: code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) || 'unknown' };
    }
  }
  if (!found) {
    let r;
    try { r = await directory.lookup(email); } catch (e) { return { ok: false, code: 'A_DIRECTORY', detail: codeOf(e) }; }
    if (!r || r.ok !== true) {
      const code = String((r as { code?: unknown } | null)?.code ?? '');
      if (code === 'R_NOT_FOUND') return consented ? markPending(dir, email, before, o) : { ok: false, code: 'A_NOT_FOUND' };
      if (code === 'R_BAD_REQUEST') return { ok: false, code: 'A_BAD_EMAIL' };
      return { ok: false, code: 'A_DIRECTORY', detail: code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) || 'unknown' };
    }
    if (normalizeEmail(r.email) !== email) return { ok: false, code: 'A_DIRECTORY', detail: 'email_mismatch' };
    found = { sig: r.sig, enc: r.enc };
  }
  if (!isKey(found.sig) || !isKey(found.enc) || isWeakEd25519(Buffer.from(found.sig, 'base64url'))) return { ok: false, code: 'A_BAD_KEY' };
  if (found.sig === o.selfSig) return { ok: false, code: 'A_SELF' };
  const key = found;
  try {
    return updatePeers<AllowResult>(dir, (recs) => {
      if (stampOf(recs, email) !== before) return { save: null, result: { ok: false, code: 'A_CONFLICT', detail: 'changed' } };
      let rec = recs.find((x) => isEmailRecord(x) && x.email === email);
      const keyChanged = !!rec && (rec.sig !== key.sig || rec.enc !== key.enc);
      const reallowed = !!rec && rec.revoked;
      const others = recs.filter((x) => x !== rec && isEmailRecord(x) && x.sig === key.sig);
      const next = recs.filter((x) => !others.includes(x));
      const added = !rec;
      if (rec) Object.assign(rec, { sig: key.sig, enc: key.enc, inbox: o.relay, label: email, revoked: false, revokedAt: null, allowedAt: o.nowSec });
      else { rec = { label: email, sig: key.sig, enc: key.enc, inbox: o.relay, introducedBy: null, source: 'email', addedAt: o.nowSec, revoked: false, revokedAt: null, email, allowedAt: o.nowSec }; next.push(rec); }
      editConsent(dir, (st) => { st.pending = st.pending.filter((x) => x.email !== email); st.withdraw = st.withdraw.filter((x) => x.email !== email); });
      return { save: next, result: { ok: true, email, sig: key.sig, added, reallowed, keyChanged, replaced: others.map((x) => String(x.email)), pending: false } };
    }, o.lock);
  } catch (e) { return busyFail(e); }
}

function markPending(dir: string, email: string, before: string, o: { nowSec: number; lock?: PeersLockOptions }): AllowResult {
  try {
    return withPeersLock(dir, (): AllowResult => {
      if (stampOf(loadPeers(dir), email) !== before) return { ok: false, code: 'A_CONFLICT', detail: 'changed' };
      let added = false;
      editConsent(dir, (st) => {
        if (!st.pending.some((x) => x.email === email)) { st.pending.push({ email, at: o.nowSec }); added = true; }
        st.withdraw = st.withdraw.filter((x) => x.email !== email);
      });
      return { ok: true, email, sig: '', added, reallowed: false, keyChanged: false, replaced: [], pending: true };
    }, o.lock);
  } catch (e) { return busyFail(e); }
}

export const consentFile = (dir: string): string => join(dir, 'relay-consent.json');
export interface ConsentState { v: 1; pending: { email: string; at: number }[]; withdraw: { email: string; at: number }[] }
const entries = (v: unknown): { email: string; at: number }[] => (Array.isArray(v) ? v : [])
  .map((x) => ({ email: normalizeEmail((x as { email?: unknown } | null)?.email), at: Number((x as { at?: unknown } | null)?.at) || 0 }))
  .filter((x): x is { email: string; at: number } => x.email !== null);
export function loadConsent(dir: string): ConsentState {
  try {
    const v = JSON.parse(readFileSync(consentFile(dir), 'utf8')) as { pending?: unknown; withdraw?: unknown } | null;
    return { v: 1, pending: entries(v?.pending), withdraw: entries(v?.withdraw) };
  } catch { return { v: 1, pending: [], withdraw: [] }; }
}
function editConsent(dir: string, f: (st: ConsentState) => void): void {
  const st = loadConsent(dir); const before = JSON.stringify(st);
  f(st);
  if (JSON.stringify(st) === before) return;
  const file = consentFile(dir), tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(st, null, 2), { flag: 'wx' }); }
  catch (e) { try { rmSync(tmp, { force: true }); } catch { /* 作れていない */ } throw e; }
  replaceFile(tmp, file);
}

export function revokeEmail(dir: string, input: string, nowSec: number, lock?: PeersLockOptions): RevokeResult {
  const email = normalizeEmail(input);
  if (!email) return { ok: false, code: 'A_BAD_EMAIL' };
  try {
    return updatePeers<RevokeResult>(dir, (recs) => {
      const rec = recs.find((x) => isEmailRecord(x) && x.email === email);
      const wasPending = loadConsent(dir).pending.some((x) => x.email === email);
      if (!rec && !wasPending) return { save: null, result: { ok: false, code: 'A_NOT_ALLOWED' } };
      editConsent(dir, (st) => {
        st.pending = st.pending.filter((x) => x.email !== email);
        if (!st.withdraw.some((x) => x.email === email)) st.withdraw.push({ email, at: nowSec });
      });
      if (!rec) return { save: null, result: { ok: true, email, already: false } };
      if (rec.revoked) return { save: null, result: { ok: true, email, already: true } };
      rec.revoked = true; rec.revokedAt = nowSec;
      return { save: recs, result: { ok: true, email, already: false } };
    }, lock);
  } catch (e) { return busyFail(e); }
}

export type LeaveLocalResult = { ok: true; revoked: number; pending: number; emailRemoved: boolean } | AllowFail;
export function leaveLocal(dir: string, nowSec: number, lock?: PeersLockOptions): LeaveLocalResult {
  try {
    return updatePeers<LeaveLocalResult>(dir, (recs) => {
      let revoked = 0;
      for (const r of recs) if (isEmailRecord(r) && !r.revoked) { r.revoked = true; r.revokedAt = nowSec; revoked++; }
      let pending = 0;
      editConsent(dir, (st) => { pending = st.pending.length; st.pending = []; st.withdraw = []; });
      const f = myEmailFile(dir), emailRemoved = existsSync(f);
      if (emailRemoved) rmSync(f, { force: true });
      return { save: revoked > 0 ? recs : null, result: { ok: true, revoked, pending, emailRemoved } };
    }, lock);
  } catch (e) { return busyFail(e); }
}

export interface AllowedView { email: string; sig: string; allowed: boolean; allowedAt: number | null; revokedAt: number | null; pending?: true }
export function allowedList(dir: string): AllowedView[] {
  const recs = loadPeers(dir).filter(isEmailRecord);
  const list: AllowedView[] = recs.map((r) => ({ email: r.email, sig: r.sig, allowed: !r.revoked, allowedAt: r.allowedAt ?? r.addedAt ?? null, revokedAt: r.revoked ? r.revokedAt : null }));
  for (const p of loadConsent(dir).pending) {
    const i = list.findIndex((x) => x.email === p.email);
    if (i >= 0 && list[i].allowed) continue;
    const v: AllowedView = { email: p.email, sig: '', allowed: false, allowedAt: p.at, revokedAt: null, pending: true };
    if (i >= 0) list[i] = v; else list.push(v);
  }
  return list;
}
export const legacyCount = (dir: string): number => loadPeers(dir).filter((r) => !isEmailRecord(r)).length;

export interface SyncResult { added: string[]; revoked: string[]; restored: string[]; skipped: { email: string; code: string }[] }
export function syncAllowed(ledger: Ledger, dir: string, o: { selfSig: string; relay: string; nowSec: number }): SyncResult {
  const recs = loadPeers(dir).filter(isEmailRecord).filter((r) => r.sig !== o.selfSig);
  const gone = new Map<string, PeerRecord & { email: string }>();
  for (const r of recs) if (r.revoked) gone.set(r.sig, r);
  const want = new Map<string, PeerRecord & { email: string }>();
  for (const r of recs) if (!r.revoked && !gone.has(r.sig)) want.set(r.sig, r);
  const added: string[] = [], revoked: string[] = [], restored: string[] = [];
  const skipped: { email: string; code: string }[] = [];
  for (const e of ledger.list()) {
    if (!want.has(e.sig) && !e.revoked) { ledger.revoke(e.sig, o.nowSec); revoked.push(e.label); }
  }
  for (const r of gone.values()) {
    if (ledger.get(r.sig)) continue;
    try {
      ledger.add({ sig: r.sig, enc: String(r.enc), inbox: o.relay, label: r.email, introducedBy: null, verified: true });
      ledger.revoke(r.sig, typeof r.revokedAt === 'number' ? r.revokedAt : o.nowSec);
      restored.push(r.email);
    } catch (e) { skipped.push({ email: r.email, code: codeOf(e) }); }
  }
  for (const r of want.values()) {
    try {
      if (!isKey(r.sig) || !isKey(r.enc)) throw Object.assign(new Error('bad key'), { code: 'bad_key' });
      const cur = ledger.get(r.sig);
      if (cur && !cur.revoked && cur.enc === r.enc && cur.verified && cur.label === r.email && cur.inbox === o.relay) continue;
      ledger.add({ sig: r.sig, enc: r.enc, inbox: o.relay, label: r.email, introducedBy: null, verified: true });
      added.push(r.email);
    } catch (e) { skipped.push({ email: r.email, code: codeOf(e) }); }
  }
  return { added, revoked, restored, skipped };
}

export type RegState = 'none' | 'pending' | 'registered' | 'taken' | 'invite' | 'failed';
export interface RegStatus { email: string | null; state: RegState; code: string | null; tries: number; nextAt: number | null }
export const REG_TEXT: Record<RegState, string> = {
  none: '自分のメールアドレスが未設定です（run --email <アドレス> で設定します）。相手があなたを許可するのに要ります',
  pending: '名簿に登録しています',
  registered: '名簿に登録しました',
  taken: 'そのメールアドレスは、別の鍵が先に名簿に登録しています（R_EMAIL_TAKEN）。相手はこのアドレスであなたを許可できません。アドレスを確かめ、違うなら run --email で付け替えてください',
  invite: `${INVITE_NEEDED_TEXT}（受け取ったら invite-code use <招待コード> で入れます。動いている run は、数秒で登録し直します）`,
  failed: '名簿に登録できませんでした。間を置いて登録し直します',
};
export interface RegistrarOptions { retryMs?: readonly number[]; takenRetryMs?: number; nowMs?: () => number; onChange?: (s: RegStatus) => void }
const DEFAULT_RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
export class EmailRegistrar {
  #dir: EmailDirectory; #email: string | null; #o: RegistrarOptions;
  #st: RegStatus;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  constructor(directory: EmailDirectory, email: string | null, o: RegistrarOptions = {}) {
    this.#dir = directory; this.#email = email; this.#o = o;
    this.#st = { email, state: email ? 'pending' : 'none', code: null, tries: 0, nextAt: null };
  }
  status(): RegStatus { return { ...this.#st }; }
  #now(): number { return this.#o.nowMs?.() ?? Date.now(); }
  #set(s: Partial<RegStatus>): void {
    const before = JSON.stringify(this.#st);
    Object.assign(this.#st, s);
    if (JSON.stringify(this.#st) !== before) { try { this.#o.onChange?.(this.status()); } catch { /* 表示の失敗で登録を止めない */ } }
  }
  async start(): Promise<RegStatus> {
    if (!this.#email) return this.status();
    await this.#attempt();
    return this.status();
  }
  async #attempt(): Promise<void> {
    if (this.#stopped || !this.#email) return;
    const tries = this.#st.tries + 1;
    let r: RegisterResult | null = null; let code: string;
    try { r = await this.#dir.register(this.#email); code = r && r.ok === true ? 'ok' : String((r as { code?: unknown } | null)?.code ?? 'unknown'); }
    catch (e) { code = codeOf(e); }
    if (this.#stopped) return;
    if (r && r.ok === true) { this.#set({ state: 'registered', code: null, tries, nextAt: null }); return; }
    code = code.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40);
    if (code === 'R_BAD_REQUEST') { this.#set({ state: 'failed', code, tries, nextAt: null }); return; }
    const taken = code === 'R_EMAIL_TAKEN', invite = code === 'R_INVITE';
    const sched = this.#o.retryMs ?? DEFAULT_RETRY_MS;
    const wait = taken || invite ? (this.#o.takenRetryMs ?? 600_000) : sched[Math.min(tries - 1, sched.length - 1)];
    this.#set({ state: taken ? 'taken' : invite ? 'invite' : 'failed', code, tries, nextAt: this.#now() + wait });
    this.#timer = setTimeout(() => { this.#timer = null; void this.#attempt(); }, wait);
    this.#timer.unref?.();
  }
  async retryNow(): Promise<void> {
    if (!this.#timer) return;
    clearTimeout(this.#timer); this.#timer = null;
    await this.#attempt();
  }
  stop(): void { this.#stopped = true; if (this.#timer) clearTimeout(this.#timer); this.#timer = null; }
}

export function directoryOf(x: unknown): EmailDirectory {
  const d = x as Partial<EmailDirectory> | null;
  if (d && typeof d.register === 'function' && typeof d.lookup === 'function') {
    const reg = d.register, look = d.lookup, al = d.allowPeer, rv = d.revokePeer;
    return {
      register: (e) => reg.call(d, e), lookup: (e) => look.call(d, e),
      ...(typeof al === 'function' ? { allowPeer: (e: string) => al.call(d, e) } : {}),
      ...(typeof rv === 'function' ? { revokePeer: (e: string) => rv.call(d, e) } : {}),
    };
  }
  const no = async (): Promise<{ ok: false; code: string }> => ({ ok: false, code: 'R_UNSUPPORTED' });
  return { register: no, lookup: no };
}

export interface ConsentTick { resolved: string[]; withdrawn: string[]; failed: { email: string; code: string }[] }
const CONSENT_RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000];
export class ConsentSync {
  #dir: string; #d: EmailDirectory; #o: { selfSig: string; selfEmail: () => string | null; relay: string; nowSec: () => number; nowMs?: () => number; retryMs?: readonly number[] };
  #next = new Map<string, { at: number; tries: number }>();
  constructor(dir: string, directory: EmailDirectory, o: { selfSig: string; selfEmail: () => string | null; relay: string; nowSec: () => number; nowMs?: () => number; retryMs?: readonly number[] }) {
    this.#dir = dir; this.#d = directory; this.#o = o;
  }
  #now(): number { return this.#o.nowMs?.() ?? Date.now(); }
  #due(k: string): boolean { const n = this.#next.get(k); return !n || this.#now() >= n.at; }
  #fail(k: string): void {
    const n = this.#next.get(k), tries = (n?.tries ?? 0) + 1, sched = this.#o.retryMs ?? CONSENT_RETRY_MS;
    this.#next.set(k, { at: this.#now() + sched[Math.min(tries - 1, sched.length - 1)], tries });
  }
  async tick(): Promise<ConsentTick> {
    const out: ConsentTick = { resolved: [], withdrawn: [], failed: [] };
    const st = loadConsent(this.#dir);
    for (const w of st.withdraw) {
      const k = `w:${w.email}`;
      if (!this.#due(k)) continue;
      const still = allowedList(this.#dir).some((p) => p.email === w.email && (p.allowed || p.pending));
      let done = still || typeof this.#d.revokePeer !== 'function', code = still ? 'reallowed' : 'unsupported';
      if (!done) {
        try { const r = await this.#d.revokePeer!(w.email); done = r.ok === true || (r as { code?: string }).code === 'R_UNSUPPORTED'; code = r.ok ? 'ok' : String((r as { code?: string }).code); }
        catch (e) { code = codeOf(e); }
      }
      if (done) {
        try { withPeersLock(this.#dir, () => editConsent(this.#dir, (s) => { s.withdraw = s.withdraw.filter((x) => !(x.email === w.email && x.at === w.at)); })); } catch { continue; }
        this.#next.delete(k); if (!still) out.withdrawn.push(w.email);
      } else { this.#fail(k); out.failed.push({ email: w.email, code: code.slice(0, 40) }); }
    }
    for (const p of st.pending) {
      const k = `p:${p.email}`;
      if (!this.#next.has(k)) { this.#next.set(k, { at: this.#now() + (this.#o.retryMs ?? CONSENT_RETRY_MS)[0], tries: 0 }); continue; }
      if (!this.#due(k)) continue;
      const r = await allowEmail(this.#dir, p.email, this.#d, { selfSig: this.#o.selfSig, selfEmail: this.#o.selfEmail(), relay: this.#o.relay, nowSec: this.#o.nowSec() });
      if (r.ok && !r.pending) { this.#next.delete(k); out.resolved.push(r.email); continue; }
      this.#fail(k);
      if (!r.ok) out.failed.push({ email: p.email, code: r.code });
    }
    return out;
  }
}
