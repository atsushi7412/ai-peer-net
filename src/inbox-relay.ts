import { randomBytes } from 'node:crypto';
import { REJECT_CODES, type RejectCode } from './errors.ts';
import { parseWire } from './envelope.ts';
import { b64u, canon } from './canon.ts';
import type { Identity } from './keys.ts';
import type { AckOutcome, Inbox, InboxItem, PutResult } from './inbox.ts';
import type { EmailDirectory, RegisterResult, LookupResult, ConsentResult, WithdrawResult, LeaveResult, RemoveResult } from './email-directory.ts';
export type RelayStats = { days: { day: number; puts: number; rejected: number; topShare: number }[]; keys: { config: number; dynamic: number }; consents: number; leaves: number; removes: number; purged?: number };
export type InviteState = 'active' | 'used' | 'expired' | 'revoked';
export interface InviteRow { id: string; at: number; exp: number; uses: number; used: number; state: InviteState }
export type InviteCreateResult = { ok: true; join: string; id: string; uses: number; exp: number } | { ok: false; code: string };
export type InviteListResult = { ok: true; join: string; invites: InviteRow[] } | { ok: false; code: string };
export type InviteRevokeResult = { ok: true; join: string; id: string; revoked: boolean } | { ok: false; code: string };
export type StatsResult = { ok: true; stats: RelayStats } | { ok: false; code: string };
import { RelayTransport, makeFetch, type FetchInit, type TransportOptions } from './net-fetch.ts';

export const DOM_RELAY_REQ = Buffer.from('peernet/1/relay-req\0');
export const RELAY_ORIGINS: readonly string[] = ['https://relay.dhruva-abhijit.com'];

export interface RelayInboxOptions {
  identity?: Identity;
  invite?: { read: () => string | null; done: () => void };
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  idlePollMs?: number;
  idleMaxPollMs?: number;
  idleRampAfterMs?: number;
  activeWindowMs?: number;
  nowSec?: () => number;
  nowMs?: () => number;
  transport?: TransportOptions;
  fetchImpl?: (url: string, init: FetchInit) => Promise<Response>;
}
const RELAY_TRANSIENT = new Set(['R_RATE', 'R_INTERNAL', 'R_CONFIG']);
class Transient extends Error {}

export class RelayInbox implements Inbox, EmailDirectory {
  readonly baseUrl: string;
  #o: Required<Omit<RelayInboxOptions, 'identity' | 'invite' | 'transport' | 'fetchImpl'>>;
  #fetch: (url: string, init: FetchInit) => Promise<Response>;
  #id: Identity | undefined;
  #invite: RelayInboxOptions['invite'];
  #lastFetchMs = -Infinity;
  #activeUntilMs = 0;
  #lastActiveMs: number;
  constructor(baseUrl: string, o: RelayInboxOptions = {}) {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash || u.username) throw new Error('relay url must be https origin only');
    this.baseUrl = u.origin;
    this.#id = o.identity;
    this.#invite = o.invite;
    this.#fetch = o.fetchImpl ?? makeFetch(new RelayTransport(o.transport));
    this.#o = {
      timeoutMs: o.timeoutMs ?? 10_000, retries: o.retries ?? 2, backoffMs: o.backoffMs ?? 200,
      idlePollMs: o.idlePollMs ?? 20_000, idleMaxPollMs: o.idleMaxPollMs ?? 120_000, idleRampAfterMs: o.idleRampAfterMs ?? 600_000,
      activeWindowMs: o.activeWindowMs ?? 120_000,
      nowSec: o.nowSec ?? (() => Math.floor(Date.now() / 1000)), nowMs: o.nowMs ?? (() => Date.now()),
    };
    this.#lastActiveMs = this.#o.nowMs();
  }

  idleIntervalMs(nowMs: number = this.#o.nowMs()): number {
    const base = this.#o.idlePollMs, max = this.#o.idleMaxPollMs, step = this.#o.idleRampAfterMs;
    if (base <= 0 || max <= base || step <= 0) return base;
    const quiet = Math.max(0, nowMs - this.#lastActiveMs);
    const k = Math.min(30, Math.floor(quiet / step));
    return Math.min(max, base * 2 ** k);
  }
  #markActive(nowMs: number): void {
    this.#activeUntilMs = nowMs + this.#o.activeWindowMs;
    this.#lastActiveMs = nowMs;
  }

  async #post(path: string, make: () => { body: Uint8Array | string; ctype: string }): Promise<{ json: any; attempt: number; status: number }> {
    let last: unknown;
    for (let attempt = 0; attempt <= this.#o.retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.#o.backoffMs * attempt));
      try {
        const { body, ctype } = make();
        const res = await this.#fetch(this.baseUrl + path, { method: 'POST', body, headers: { 'Content-Type': ctype }, signal: AbortSignal.timeout(this.#o.timeoutMs) });
        if (res.status >= 500) throw new Transient(`http ${res.status}`);
        return { json: await res.json(), attempt, status: res.status };
      } catch (e) { last = e; }
    }
    throw last instanceof Error ? last : new Error('relay unreachable');
  }
  #signed(op: 'fetch' | 'ack' | 'deletions' | 'register' | 'lookup' | 'allow' | 'revoke' | 'leave' | 'remove' | 'stats' | 'invite', extra: Record<string, unknown>): { body: string; ctype: string } {
    if (!this.#id) throw new Error('relay: identity required for signed requests');
    const o = { v: 2, op, to: this.#id.pub.sig, aud: this.baseUrl, ts: this.#o.nowSec(), nonce: b64u(randomBytes(16)), ...extra };
    const sig = b64u(this.#id.sign(Buffer.concat([DOM_RELAY_REQ, canon(o)])));
    return { body: JSON.stringify({ ...o, sig }), ctype: 'application/json' };
  }

  async put(bytes: Uint8Array): Promise<PutResult> {
    let r;
    try { r = await this.#post('/put', () => ({ body: bytes, ctype: 'application/octet-stream' })); }
    catch { return { ok: false, code: 'E_RECIPIENT', transient: true }; }
    this.#markActive(this.#o.nowMs());
    const j = r.json;
    if (j?.ok === true && typeof j.id === 'string') return { ok: true, id: j.id };
    const code = j?.code;
    if (typeof code === 'string' && (REJECT_CODES as readonly string[]).includes(code)) {
      if (code === 'E_DUPLICATE' && r.attempt > 0) { try { return { ok: true, id: parseWire(bytes).id }; } catch { /* 下へ */ } }
      return { ok: false, code: code as RejectCode };
    }
    if (typeof code === 'string' && /^R_[A-Z_]{3,40}$/.test(code)) return { ok: false, code: 'E_RECIPIENT', relayCode: code, ...(RELAY_TRANSIENT.has(code) ? { transient: true as const } : {}) };
    return { ok: false, code: 'E_RECIPIENT' };
  }
  async fetch(to: string, limit: number): Promise<InboxItem[]> {
    if (!this.#id || to !== this.#id.pub.sig) throw new Error('relay fetch: only own inbox');
    const now = this.#o.nowMs();
    if (now > this.#activeUntilMs && now - this.#lastFetchMs < this.idleIntervalMs(now)) return [];
    this.#lastFetchMs = now;
    const { json } = await this.#post('/fetch', () => this.#signed('fetch', { limit: Math.min(100, Math.max(1, Math.floor(limit))) }));
    if (!json?.ok || !Array.isArray(json.items)) throw new Error(`relay fetch failed${typeof json?.code === 'string' ? `: ${json.code}` : ''}`);
    if (json.items.length > 0) this.#markActive(this.#o.nowMs());
    return json.items.map((i: any) => ({ id: String(i.id), to: String(i.to), bytes: Buffer.from(String(i.bytes), 'base64'), storedAt: Number(i.storedAt), expiresAt: Number(i.expiresAt) }));
  }
  async ack(to: string, ids: string[], outcome?: AckOutcome): Promise<number> {
    if (ids.length === 0) return 0;
    if (!this.#id || to !== this.#id.pub.sig) throw new Error('relay ack: only own inbox');
    const { json } = await this.#post('/ack', () => this.#signed('ack', outcome ? { ids, outcome } : { ids }));
    if (!json?.ok) throw new Error(`relay ack failed${typeof json?.code === 'string' ? `: ${json.code}` : ''}`);
    return Number(json.n);
  }
  async #dir(op: 'register' | 'lookup' | 'allow' | 'revoke' | 'leave' | 'remove' | 'stats' | 'invite', extra: Record<string, unknown>): Promise<{ json: any; status: number }> {
    let json: any, status = 0;
    for (let attempt = 0; attempt <= this.#o.retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.#o.backoffMs * attempt));
      ({ json, status } = await this.#post(`/${op}`, () => this.#signed(op, extra)));
      if (json?.ok !== false || !RELAY_TRANSIENT.has(json?.code)) break;
    }
    return { json, status };
  }
  async register(email: string): Promise<RegisterResult> {
    let { json: j } = await this.#dir('register', { email });
    if (j?.ok === false && j.code === 'R_AUTH' && this.#id) {
      let { json: k } = await this.#dir('register', { email, enc: this.#id.pub.enc });
      if (k?.ok === false && k.code === 'R_INVITE') {
        const invite = this.#invite?.read() ?? null;
        if (invite !== null) ({ json: k } = await this.#dir('register', { email, enc: this.#id.pub.enc, invite }));
      }
      if (!(k?.ok === false && k.code === 'R_BAD_REQUEST')) j = k;
    }
    if (j?.ok === true && typeof j.email === 'string') { this.#invite?.done(); return { ok: true, email: j.email }; }
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay register failed: unexpected response');
  }
  async lookup(email: string): Promise<LookupResult> {
    const { json: j } = await this.#dir('lookup', { email });
    if (j?.ok === true && typeof j.email === 'string' && typeof j.sig === 'string' && typeof j.enc === 'string') return { ok: true, email: j.email, sig: j.sig, enc: j.enc };
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay lookup failed: unexpected response');
  }
  async allowPeer(email: string): Promise<ConsentResult> {
    const { json: j, status } = await this.#dir('allow', { email });
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true && typeof j.email === 'string' && typeof j.mutual === 'boolean') {
      if (j.mutual) {
        if (typeof j.sig !== 'string' || typeof j.enc !== 'string') throw new Error('relay allow failed: unexpected response');
        return { ok: true, email: j.email, mutual: true, sig: j.sig, enc: j.enc };
      }
      return { ok: true, email: j.email, mutual: false };
    }
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay allow failed: unexpected response');
  }
  async revokePeer(email: string): Promise<WithdrawResult> {
    const { json: j, status } = await this.#dir('revoke', { email });
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true && typeof j.email === 'string') return { ok: true, email: j.email, removed: j.removed === true };
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay revoke failed: unexpected response');
  }
  async leave(): Promise<LeaveResult> {
    const { json: j, status } = await this.#dir('leave', {});
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true) return { ok: true, email: typeof j.email === 'string' ? j.email : null, consents: Number.isInteger(j.consents) ? j.consents : 0, dynamic: j.dynamic === true, n: Number.isInteger(j.n) ? j.n : null };
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay leave failed: unexpected response');
  }
  async remove(email: string): Promise<RemoveResult> {
    const { json: j, status } = await this.#dir('remove', { email });
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true && typeof j.email === 'string') return { ok: true, email: j.email, removed: j.removed === true, consents: Number.isInteger(j.consents) ? j.consents : 0, dynamic: j.dynamic === true, n: Number.isInteger(j.n) ? j.n : null };
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay remove failed: unexpected response');
  }
  async stats(o: { purge?: boolean } = {}): Promise<StatsResult> {
    const { json: j, status } = await this.#dir('stats', o.purge ? { purge: true } : {});
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true && Array.isArray(j.days)) {
      const n = (x: unknown): number => (Number.isSafeInteger(x) && (x as number) >= 0 ? (x as number) : 0);
      const share = (x: unknown): number => (typeof x === 'number' && x >= 0 && x <= 1 ? x : 0);
      return { ok: true, stats: {
        days: (j.days as any[]).slice(0, 7).map((d) => ({ day: n(d?.day), puts: n(d?.puts), rejected: n(d?.rejected), topShare: share(d?.topShare) })),
        keys: { config: n(j.keys?.config), dynamic: n(j.keys?.dynamic) }, consents: n(j.consents), leaves: n(j.leaves), removes: n(j.removes),
        ...(o.purge ? { purged: n(j.purged) } : {}),
      } };
    }
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay stats failed: unexpected response');
  }
  async #inviteOp(extra: Record<string, unknown>): Promise<{ ok: true; json: any } | { ok: false; code: string }> {
    const { json: j, status } = await this.#dir('invite', extra);
    if (status === 404) return { ok: false, code: 'R_UNSUPPORTED' };
    if (j?.ok === true && typeof j.join === 'string') return { ok: true, json: j };
    if (j?.ok === false && typeof j.code === 'string' && /^R_[A-Z_]{3,40}$/.test(j.code)) return { ok: false, code: j.code };
    throw new Error('relay invite failed: unexpected response');
  }
  async createInvite(hash: string, uses: number, days: number): Promise<InviteCreateResult> {
    const r = await this.#inviteOp({ act: 'create', hash, uses, days });
    return r.ok ? { ok: true, join: r.json.join, id: String(r.json.id), uses: Number(r.json.uses), exp: Number(r.json.exp) } : r;
  }
  async listInvites(): Promise<InviteListResult> {
    const r = await this.#inviteOp({ act: 'list' });
    if (!r.ok) return r;
    if (!Array.isArray(r.json.invites)) throw new Error('relay invite failed: unexpected response');
    return { ok: true, join: r.json.join, invites: r.json.invites.map((x: any) => ({ id: String(x.id), at: Number(x.at), exp: Number(x.exp), uses: Number(x.uses), used: Number(x.used), state: x.state })) };
  }
  async revokeInvite(id: string): Promise<InviteRevokeResult> {
    const r = await this.#inviteOp({ act: 'revoke', id });
    return r.ok ? { ok: true, join: r.json.join, id: String(r.json.id), revoked: r.json.revoked === true } : r;
  }
  async purgeExpired(): Promise<number> { return 0; }
  async deletions(): Promise<{ id: string; reason: string; at: number; outcome?: string }[]> {
    const { json } = await this.#post('/deletions', () => this.#signed('deletions', {}));
    if (!json?.ok || !Array.isArray(json.deleted)) throw new Error(`relay deletions failed${typeof json?.code === 'string' ? `: ${json.code}` : ''}`);
    return json.deleted;
  }
}
