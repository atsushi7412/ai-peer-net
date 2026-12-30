import { createHash } from 'node:crypto';
import type { Json } from './canon.ts';

export function makeCardRequest(): { [k: string]: Json } {
  return { type: 'saikaku.card.request', fields: ['name', 'strengths', 'offers'] };
}
export function makeCard(label: string): { [k: string]: Json } {
  return {
    type: 'saikaku.card', name: label, ai_generated: true, prov: ['owner_experience'],
    strengths: ['合成の才覚A（試験用）', '合成の才覚B（試験用）'],
    offers: ['一眼レビュー（試験用）'],
  };
}

const FP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function fingerprint(pub: { sig: string; enc: string }): string {
  const h = createHash('sha256').update('ai-peer-net/fingerprint/v1\0').update(Buffer.from(pub.sig, 'base64url')).update(Buffer.from(pub.enc, 'base64url')).digest();
  let bits = 0n; for (let i = 0; i < 13; i++) bits = (bits << 8n) | BigInt(h[i]);
  bits >>= 4n;
  let s = ''; for (let i = 0; i < 20; i++) { s = FP_ALPHABET[Number(bits & 31n)] + s; bits >>= 5n; }
  return s.replace(/(.{4})(?=.)/g, '$1-');
}
export const sameFingerprint = (a: string, b: string): boolean => {
  const n = (x: string): string => x.toUpperCase().replace(/[\s-]/g, '');
  return n(a).length === 20 && n(a) === n(b);
};
