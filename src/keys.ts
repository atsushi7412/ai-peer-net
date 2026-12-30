import {
  createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject,
} from 'node:crypto';
import { Reject, StateError } from './errors.ts';
import { isTestMode } from './testmode.ts';

export interface PublicIdentity { sig: string; enc: string }

export function pubFromRaw(kind: 'ed25519' | 'x25519', raw: Uint8Array): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: kind === 'ed25519' ? 'Ed25519' : 'X25519', x: Buffer.from(raw).toString('base64url') },
    format: 'jwk',
  });
}
export function rawPub(k: KeyObject): Buffer {
  return Buffer.from(String(k.export({ format: 'jwk' }).x), 'base64url');
}

export class Identity {
  readonly pub: PublicIdentity;
  #sigPriv: KeyObject;
  #encPriv: KeyObject;
  private constructor(sp: KeyObject, spub: KeyObject, ep: KeyObject, epub: KeyObject) {
    this.#sigPriv = sp; this.#encPriv = ep;
    this.pub = { sig: rawPub(spub).toString('base64url'), enc: rawPub(epub).toString('base64url') };
  }
  static generate(): Identity {
    const s = generateKeyPairSync('ed25519');
    const e = generateKeyPairSync('x25519');
    return new Identity(s.privateKey, s.publicKey, e.privateKey, e.publicKey);
  }
  exportPrivate(): { sig: string; enc: string } {
    return {
      sig: this.#sigPriv.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
      enc: this.#encPriv.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    };
  }
  static restore(p: { sig: string; enc: string }): Identity {
    const sp = createPrivateKey({ key: Buffer.from(p.sig, 'base64url'), format: 'der', type: 'pkcs8' });
    const ep = createPrivateKey({ key: Buffer.from(p.enc, 'base64url'), format: 'der', type: 'pkcs8' });
    return new Identity(sp, createPublicKey(sp), ep, createPublicKey(ep));
  }
  sign(data: Uint8Array): Buffer { return edSign(null, data, this.#sigPriv); }
  agree(peerEncRaw: Uint8Array): Buffer {
    const z = diffieHellman({ privateKey: this.#encPriv, publicKey: pubFromRaw('x25519', peerEncRaw) });
    if (z.every((b) => b === 0)) throw new Reject('E_DECRYPT', 'low-order point');
    return z;
  }
}

export function verifySig(sigPubRaw: Uint8Array, data: Uint8Array, sig: Uint8Array): boolean {
  try { return edVerify(null, data, pubFromRaw('ed25519', sigPubRaw), sig); } catch { return false; }
}

const P = (1n << 255n) - 19n;
const D = (-121665n * modPow(121666n, P - 2n, P)) % P + P;
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n; b %= m; if (b < 0n) b += m;
  for (; e > 0n; e >>= 1n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; }
  return r;
}
const mod = (a: bigint): bigint => ((a % P) + P) % P;
type Pt = [bigint, bigint];
function edAdd(p: Pt, q: Pt): Pt {
  const [x1, y1] = p, [x2, y2] = q;
  const t = mod(D * x1 * x2 % P * y1 % P * y2);
  const x3 = mod((x1 * y2 + x2 * y1) * modPow(1n + t, P - 2n, P));
  const y3 = mod((y1 * y2 + x1 * x2) * modPow(1n - t + P, P - 2n, P));
  return [x3, y3];
}
function decodePoint(raw: Uint8Array): Pt | null {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(raw[i]);
  const sign = y >> 255n; y &= (1n << 255n) - 1n;
  if (y >= P) return null;
  const y2 = mod(y * y);
  const num = mod(y2 - 1n), den = mod(D * y2 + 1n);
  const x2 = mod(num * modPow(den, P - 2n, P));
  let x = modPow(x2, (P + 3n) / 8n, P);
  if (mod(x * x) !== x2) x = mod(x * modPow(2n, (P - 1n) / 4n, P));
  if (mod(x * x) !== x2) return null;
  if (x === 0n && sign === 1n) return null;
  if ((x & 1n) !== sign) x = mod(-x);
  return [x, y];
}
export function isWeakEd25519(raw: Uint8Array): boolean {
  if (raw.length !== 32) return true;
  const a = decodePoint(raw);
  if (!a) return true;
  let q = a;
  for (let i = 0; i < 3; i++) q = edAdd(q, q);
  return q[0] === 0n && q[1] === 1n;
}

export interface LedgerEntry {
  sig: string; enc: string;
  inbox: string;
  label: string;
  introducedBy: string | null;
  expires: number | null;
  revoked: boolean;
  revokedAt: number | null;
  verified: boolean;
}

export class Ledger {
  #m = new Map<string, LedgerEntry>();
  #autoVerify: boolean;
  constructor(opts: { autoVerify?: boolean } = {}) {
    this.#autoVerify = opts.autoVerify ?? (false || isTestMode());
  }
  add(e: { sig: string; enc: string; inbox: string; label?: string; introducedBy?: string | null; expires?: number | null; verified?: boolean }): void {
    const raw = Buffer.from(e.sig, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== e.sig || isWeakEd25519(raw)) throw new RangeError('ledger: weak or malformed Ed25519 public key');
    this.#m.set(e.sig, {
      sig: e.sig, enc: e.enc, inbox: e.inbox, label: e.label ?? '', introducedBy: e.introducedBy ?? null,
      expires: e.expires ?? null, revoked: false, revokedAt: null, verified: e.verified ?? this.#autoVerify,
    });
  }
  markVerified(sig: string): boolean { const e = this.#m.get(sig); if (!e) return false; e.verified = true; return true; }
  get(sig: string): LedgerEntry | undefined { return this.#m.get(sig); }
  revoke(sig: string, nowSec: number): void {
    const e = this.#m.get(sig);
    if (e) { e.revoked = true; e.revokedAt = nowSec; }
  }
  remove(sig: string): void { this.#m.delete(sig); }
  list(): LedgerEntry[] { return [...this.#m.values()]; }

  #own: { revokedAt: number | null; expires: number | null } = { revokedAt: null, expires: null };
  setOwnExpiry(expires: number | null): void { this.#own.expires = expires; }
  revokeOwn(nowSec: number): void { this.#own.revokedAt = nowSec; }
  ownStatus(nowSec: number): 'ok' | 'revoked' | 'expired' {
    if (this.#own.revokedAt !== null) return 'revoked';
    if (this.#own.expires !== null && nowSec >= this.#own.expires) return 'expired';
    return 'ok';
  }
  require(sig: string, nowSec: number): LedgerEntry {
    const e = this.#m.get(sig);
    if (!e) throw new Reject('E_SENDER_UNKNOWN');
    if (e.revoked) throw new Reject('E_SENDER_REVOKED');
    if (e.expires !== null && nowSec >= e.expires) throw new Reject('E_SENDER_EXPIRED');
    if (!e.verified) throw new Reject('E_SENDER_UNVERIFIED');
    return e;
  }
  requireForSend(sig: string, nowSec: number): LedgerEntry {
    const e = this.#m.get(sig);
    if (e && !e.verified) throw new StateError('X_PEER_UNVERIFIED');
    return this.require(sig, nowSec);
  }
}
