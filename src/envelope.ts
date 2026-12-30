import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, hkdfSync, diffieHellman, randomBytes } from 'node:crypto';
import { parseBody } from './body.ts';
import { b64u, canon, canonString, fromB64u, parseStrict, type Json } from './canon.ts';
import { Reject } from './errors.ts';
import { Identity, pubFromRaw, rawPub, type PublicIdentity } from './keys.ts';
import { CURRENT_VERSION, MAX_BODY_BYTES, MAX_TTL, MIN_TTL, MAX_WIRE_BYTES, SUPPORTED_VERSIONS } from './limits.ts';

export const DOM_SIG = Buffer.from('peernet/1/sig\0');
export const DOM_ID = Buffer.from('peernet/1/id\0');
export const DOM_SEAL = Buffer.from('peernet/1/seal\0');

export const KINDS = ['request', 'response', 'append', 'thanks'] as const;
export const IMPLEMENTED_KINDS: readonly string[] = ['request', 'response', 'thanks', 'append'];
export const KIND_STATES: Record<string, readonly string[]> = {
  request: ['submitted'],
  response: ['completed', 'failed', 'rejected'],
  append: ['working'],
  thanks: ['completed'],
};

export interface Header {
  v: number; kind: string; from: string; from_enc: string; to: string; to_enc: string;
  created: number; ttl: number; state: string; rsv: Record<string, never>;
}
export interface Body {
  bind: { from: string; to: string; to_enc: string; h_hash: string };
  in_reply_to: string | null;
  payload: { [k: string]: Json };
}
export interface Wire {
  ct: { c: string; epk: string; n: string };
  h: Header;
  sig: string;
}
export interface Sealed { bytes: Buffer; id: string; header: Header; body: Body; bodyBytes: Buffer }

export const WIRE_LONG_STRINGS: readonly string[] = ['ct.c'];

const sealSecrets = new WeakMap<object, { key: Buffer; nonce: Buffer }>();

export const sha256hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
export const headerHash = (h: Header): string => sha256hex(canon(h));

export function deriveKey(z: Uint8Array, epk: Uint8Array, h: Pick<Header, 'from' | 'from_enc' | 'to' | 'to_enc'>): Buffer {
  const toEnc = fromB64u(h.to_enc, 32)!;
  const info = Buffer.concat([DOM_SEAL, ...[h.from, h.from_enc, h.to, h.to_enc].map((k) => fromB64u(k, 32)!)]);
  return Buffer.from(hkdfSync('sha256', z, Buffer.concat([epk, toEnc]), info, 32));
}

export function envelopeId(signedPart: Uint8Array): string {
  return sha256hex(Buffer.concat([DOM_ID, signedPart]));
}

export function sealParts(header: Header, body: Body, signer: Identity): Sealed {
  const bodyBytes = canon(body);
  if (bodyBytes.length > MAX_BODY_BYTES) throw new Reject('E_TOO_LARGE', 'body');
  const toEnc = fromB64u(header.to_enc, 32);
  if (!toEnc) throw new Reject('E_SCHEMA', 'to_enc');
  const eph = generateKeyPairSync('x25519');
  const epk = rawPub(eph.publicKey);
  const z = diffieHellman({ privateKey: eph.privateKey, publicKey: pubFromRaw('x25519', toEnc) });
  const key = deriveKey(z, epk, header);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(canon(header), { plaintextLength: bodyBytes.length });
  const c = Buffer.concat([cipher.update(bodyBytes), cipher.final(), cipher.getAuthTag()]);
  const ct = { c: b64u(c), epk: b64u(epk), n: b64u(nonce) };
  const signed = canon({ ct, h: header });
  const sig = b64u(signer.sign(Buffer.concat([DOM_SIG, signed])));
  const wire: Wire = { ct, h: header, sig };
  const out: Sealed = { bytes: canon(wire), id: envelopeId(signed), header, body, bodyBytes };
  sealSecrets.set(out, { key, nonce });
  return out;
}

export function previewOf(s: Sealed): { preview: string; digest: string } {
  const wire = parseStrict(s.bytes, MAX_WIRE_BYTES, WIRE_LONG_STRINGS) as unknown as Wire;
  if (!canon(wire.h).equals(canon(s.header))) throw new Error('preview: header differs from sealed bytes');
  if (envelopeId(canon({ ct: wire.ct, h: wire.h })) !== s.id) throw new Error('preview: id differs from sealed bytes');
  const sec = sealSecrets.get(s);
  if (sec) {
    try {
      const raw = fromB64u(wire.ct.c)!;
      const d = createDecipheriv('chacha20-poly1305', sec.key, sec.nonce, { authTagLength: 16 });
      d.setAAD(canon(wire.h), { plaintextLength: raw.length - 16 });
      d.setAuthTag(raw.subarray(raw.length - 16));
      const plain = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
      if (!plain.equals(s.bodyBytes) || wire.ct.n !== b64u(sec.nonce)) throw new Error('mismatch');
    } catch { throw new Error('preview: ciphertext is not the encryption of the shown body'); }
  }
  const body = parseStrict(s.bodyBytes, MAX_BODY_BYTES);
  if (!canon(body).equals(s.bodyBytes)) throw new Error('preview: body bytes not canonical');
  const preview = canonString({ b: body, h: wire.h });
  return { preview, digest: sha256hex(Buffer.from(preview, 'utf8')) };
}

export interface SealParams {
  sender: Identity;
  recipient: PublicIdentity;
  kind: 'request' | 'response' | 'thanks';
  state: string;
  created: number;
  ttl: number;
  inReplyTo: string | null;
  payload: { [k: string]: Json };
}
export function buildHeader(p: SealParams): Header {
  return {
    v: CURRENT_VERSION, kind: p.kind, from: p.sender.pub.sig, from_enc: p.sender.pub.enc,
    to: p.recipient.sig, to_enc: p.recipient.enc, created: p.created, ttl: p.ttl, state: p.state, rsv: {},
  };
}
export function buildBody(h: Header, inReplyTo: string | null, payload: { [k: string]: Json }): Body {
  return { bind: { from: h.from, to: h.to, to_enc: h.to_enc, h_hash: headerHash(h) }, in_reply_to: inReplyTo, payload };
}
export function seal(p: SealParams): Sealed {
  const h = buildHeader(p);
  const s = sealParts(h, buildBody(h, p.inReplyTo, p.payload), p.sender);
  parseBody(s.bodyBytes);
  parseWire(s.bytes);
  return s;
}


const isObj = (v: unknown): v is Record<string, Json> => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameKeys = (o: Record<string, unknown>, keys: string[]): boolean => {
  const k = Object.keys(o).sort();
  return k.length === keys.length && keys.slice().sort().every((x, i) => x === k[i]);
};

export interface Parsed { wire: Wire; signedPart: Buffer; id: string }

export function parseWire(bytes: Uint8Array): Parsed {
  const v = parseStrict(bytes, MAX_WIRE_BYTES, WIRE_LONG_STRINGS);
  if (!isObj(v) || !sameKeys(v, ['ct', 'h', 'sig']) || !isObj(v.h) || !isObj(v.ct)) throw new Reject('E_SCHEMA', 'top');
  const h = v.h as Record<string, Json>;
  if (typeof h.v !== 'number' || !Number.isInteger(h.v)) throw new Reject('E_SCHEMA', 'h.v');
  if (!SUPPORTED_VERSIONS.includes(h.v)) throw new Reject('E_VERSION', String(h.v));
  if (!sameKeys(h, ['v', 'kind', 'from', 'from_enc', 'to', 'to_enc', 'created', 'ttl', 'state', 'rsv'])) throw new Reject('E_SCHEMA', 'h keys');
  for (const k of ['from', 'from_enc', 'to', 'to_enc'] as const) if (!fromB64u(h[k], 32)) throw new Reject('E_SCHEMA', `h.${k}`);
  if (typeof h.kind !== 'string' || typeof h.state !== 'string') throw new Reject('E_SCHEMA', 'kind/state');
  if (!Number.isInteger(h.created) || (h.created as number) < 0) throw new Reject('E_SCHEMA', 'created');
  if (!Number.isInteger(h.ttl)) throw new Reject('E_SCHEMA', 'ttl');
  if (!isObj(h.rsv)) throw new Reject('E_SCHEMA', 'rsv');
  const ct = v.ct as Record<string, Json>;
  if (!sameKeys(ct, ['c', 'epk', 'n']) || !fromB64u(ct.epk, 32) || !fromB64u(ct.n, 12)) throw new Reject('E_SCHEMA', 'ct');
  const c = fromB64u(ct.c);
  if (!c || c.length < 16) throw new Reject('E_SCHEMA', 'ct.c');
  if (c.length > MAX_BODY_BYTES + 16) throw new Reject('E_TOO_LARGE', 'ct.c');
  if (!fromB64u(v.sig, 64)) throw new Reject('E_SCHEMA', 'sig');
  if (Object.keys(h.rsv).length > 0) throw new Reject('E_RESERVED');
  if (!(KINDS as readonly string[]).includes(h.kind) || !IMPLEMENTED_KINDS.includes(h.kind)) throw new Reject('E_KIND', h.kind);
  if (!KIND_STATES[h.kind].includes(h.state)) throw new Reject('E_STATE', `${h.kind}/${h.state}`);
  if ((h.ttl as number) < MIN_TTL || (h.ttl as number) > MAX_TTL) throw new Reject('E_TTL');
  const signedPart = canon({ ct: v.ct, h: v.h });
  return { wire: v as unknown as Wire, signedPart, id: envelopeId(signedPart) };
}
