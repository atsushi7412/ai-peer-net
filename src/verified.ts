import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, sameFingerprint } from './card.ts';

export interface VerifiedRecord { sig: string; enc: string; fp: string; label: string; at: number; how?: string }
export const verifiedFile = (dir: string): string => join(dir, 'verified-peers.json');

export function readVerified(dir: string): VerifiedRecord[] {
  const f = verifiedFile(dir);
  if (!existsSync(f)) return [];
  const v = JSON.parse(readFileSync(f, 'utf8')) as unknown;
  if (!Array.isArray(v)) throw new Error('verified-peers.json の形が不正（配列ではない）');
  return v as VerifiedRecord[];
}

export const isVerifiedRecord = (rec: readonly VerifiedRecord[], c: { sig: string; enc: string }): boolean =>
  rec.some((r) => r.sig === c.sig && r.enc === c.enc && sameFingerprint(r.fp, fingerprint(c)));

export type VerifyResult = { ok: true; fingerprint: string } | { ok: false; reason: 'fingerprint-mismatch'; fingerprint: string };

export function verifyPeer(dir: string, c: { sig: string; enc: string; label: string }, typed: string, nowSec: number, how = 'read-aloud'): VerifyResult {
  const fp = fingerprint(c);
  if (!sameFingerprint(typed, fp)) return { ok: false, reason: 'fingerprint-mismatch', fingerprint: fp };
  const rec = readVerified(dir).filter((r) => r.sig !== c.sig);
  rec.push({ sig: c.sig, enc: c.enc, fp, label: c.label, at: nowSec, how });
  const f = verifiedFile(dir);
  writeFileSync(`${f}.tmp`, JSON.stringify(rec, null, 2)); renameSync(`${f}.tmp`, f);
  return { ok: true, fingerprint: fp };
}
