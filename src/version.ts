import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ReleaseVersion { sha: string; dirty: boolean; builtAt: string | null; source: 'release' | 'dev' | 'unknown' }
export const RELEASE_FILE = 'release.json';
const SHA_RE = /^[0-9a-f]{7,40}$/;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function parseRelease(text: string): { ok: true; version: ReleaseVersion } | { ok: false; why: string } {
  let o: any;
  try { o = JSON.parse(text); } catch { return { ok: false, why: `${RELEASE_FILE} を読めない` }; }
  if (!o || o.v !== 1 || typeof o.sha !== 'string' || !(SHA_RE.test(o.sha) || o.sha === 'unknown') || typeof o.dirty !== 'boolean'
    || typeof o.builtAt !== 'string' || Number.isNaN(Date.parse(o.builtAt))) return { ok: false, why: `${RELEASE_FILE} の形が不正（v:1・sha（git の短い sha か unknown）・dirty（真偽）・builtAt（日時）が要る）` };
  return { ok: true, version: { sha: o.sha, dirty: o.dirty, builtAt: o.builtAt, source: 'release' } };
}
let cached: ReleaseVersion | null = null;
export function releaseVersion(root: string = ROOT): ReleaseVersion {
  if (root === ROOT && cached) return cached;
  let v: ReleaseVersion;
  let text: string | null = null;
  try { text = readFileSync(join(root, RELEASE_FILE), 'utf8'); } catch { text = null; }
  if (text === null) v = { sha: 'dev', dirty: false, builtAt: null, source: 'dev' };
  else { const r = parseRelease(text); v = r.ok ? r.version : { sha: 'unknown', dirty: false, builtAt: null, source: 'unknown' }; }
  if (root === ROOT) cached = v;
  return v;
}
export const versionLabel = (v: ReleaseVersion = releaseVersion()): string => `${v.sha}${v.dirty ? '+' : ''}`;
export const versionText = (v: ReleaseVersion = releaseVersion()): string => `版 ${versionLabel(v)}${v.builtAt ? `（${v.builtAt.slice(0, 10)} 作成）` : ''}`;

export const UPGRADE_CODES: readonly string[] = ['R_VERSION', 'E_VERSION', 'E_KIND'];
export function upgradeHint(e: unknown, v: ReleaseVersion = releaseVersion()): string | null {
  const err = e as { code?: unknown; why?: unknown; message?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : typeof err?.why === 'string' ? err.why : '';
  const msg = typeof err?.message === 'string' ? err.message : typeof e === 'string' ? e : '';
  const hit = UPGRADE_CODES.includes(code) || /relay (?:fetch|ack|deletions) failed: R_(?:VERSION|BAD_REQUEST)\b/.test(msg) || /\bR_VERSION\b/.test(msg);
  return hit ? upgradeText(v) : null;
}
export const upgradeText = (v: ReleaseVersion = releaseVersion()): string => `中継か相手が、この版（${versionLabel(v)}）の知らない約束（版・種類・操作）で話しています。新しい版に入れ替えてください（入れ替えるまでは、その相手・中継とはやり取りできません）。`;
