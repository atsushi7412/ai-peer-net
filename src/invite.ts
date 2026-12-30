import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CODE_RE = /^[A-Z2-7]{32}$/;
const HEAD = 'AIPN';

export function newInviteCode(bytes: Uint8Array = randomBytes(20)): string {
  if (bytes.length !== 20) throw new Error('invite code needs 20 bytes');
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex')}`), s = '';
  for (let i = 0; i < 32; i++) { s = ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return s;
}
export const formatInvite = (code: string): string => `${HEAD}-${code.match(/.{4}/g)!.join('-')}`;
export function normalizeInvite(s: unknown): string | null {
  if (typeof s !== 'string' || s.length > 200) return null;
  let c = s.normalize('NFKC').replace(/[\s\u200b\ufeff\p{Pd}]/gu, '').toUpperCase();
  if (c.length === HEAD.length + 32 && c.startsWith(HEAD)) c = c.slice(HEAD.length);
  return CODE_RE.test(c) ? c : null;
}
export const inviteHash = (code: string): string => createHash('sha256').update(`peernet/1/invite\0${code}`).digest('hex');

export const INVITE_NEEDED_TEXT = 'この中継に新しく参加するには、有効な招待コードが要ります。招いてくれた人から新しい招待コードを受け取ってください';
export const INVITE_SHAPE_TEXT = '招待コードの形が違います（AIPN- で始まる、英字と数字の並びです）。受け取った文字を、初めから終わりまで写してください';

export const inviteFile = (dir: string): string => join(dir, 'invite-code.txt');
export function saveInvite(dir: string, input: string): void {
  const code = normalizeInvite(input);
  if (!code) throw new Error(INVITE_SHAPE_TEXT);
  const f = inviteFile(dir), t = `${f}.${process.pid}.tmp`;
  writeFileSync(t, `${code}\n`, { mode: 0o600 });
  try { renameSync(t, f); } catch (e) { rmSync(t, { force: true }); throw e; }
}
export function readInvite(dir: string): string | null {
  try { return normalizeInvite(readFileSync(inviteFile(dir), 'utf8')); } catch { return null; }
}
export function clearInvite(dir: string): boolean {
  try { rmSync(inviteFile(dir), { force: true }); } catch { /* 下で確かめる */ }
  return !existsSync(inviteFile(dir));
}
