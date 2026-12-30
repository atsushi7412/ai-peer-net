import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { Identity } from './keys.ts';
import { isTestMode } from './testmode.ts';

export type KeystoreKind = 'os' | 'file';
export const isSimBuild = (): boolean => false;
export const fileKeystoreAllowed = (): boolean => isSimBuild() || isTestMode();

const META = 'identity.keystore.json';
const PLAIN = 'identity.json';
const KC_SERVICE = 'ai-peer-net.identity';
const ENTROPY = 'ai-peer-net/identity/v1';

interface Meta { v: 1; store: 'dpapi' | 'keychain'; blob?: string; service?: string; account?: string }

const PS_HEAD = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';Add-Type -AssemblyName System.Security;" +
  "$e=[Text.Encoding]::UTF8.GetBytes('" + ENTROPY + "');$i=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($i);";
const PS_TAIL = "[Console]::Out.Write([Convert]::ToBase64String($r))";
const PS_PROTECT = PS_HEAD + "$r=[System.Security.Cryptography.ProtectedData]::Protect($b,$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" + PS_TAIL;
const PS_UNPROTECT = PS_HEAD + "$r=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);" + PS_TAIL;

function psExe(): string { return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'); }
function dpapi(script: string, input: Buffer, what: string): Buffer {
  const r = spawnSync(psExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { input: input.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 1 << 20 });
  if (r.error || r.status !== 0 || !r.stdout) throw new Error(`keystore: DPAPI の${what}に失敗（終了コード ${r.status ?? 'なし'}）`);
  return Buffer.from(r.stdout.trim(), 'base64');
}

const SECURITY = '/usr/bin/security';
const SAFE = /^[A-Za-z0-9._-]+$/;
function kcRun(args: string[], input: string | undefined, what: string): string {
  const r = spawnSync(SECURITY, args, { input, encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 20 });
  if (r.error || r.status !== 0) throw new Error(`keystore: キーチェーンの${what}に失敗（終了コード ${r.status ?? 'なし'}）`);
  return r.stdout;
}
function kcStore(service: string, account: string, value: string): void {
  if (!SAFE.test(service) || !SAFE.test(account) || !/^[A-Za-z0-9._:-]+$/.test(value)) throw new Error('keystore: キーチェーンの引数が不正');
  const out = kcRun(['-i'], `add-generic-password -a ${account} -s ${service} -U -w ${value}\n`, '登録');
  if (out.includes(value)) throw new Error('keystore: キーチェーンが値を出力した（登録を中止）');
}
function kcLoad(service: string, account: string): string {
  return kcRun(['find-generic-password', '-a', account, '-s', service, '-w'], undefined, '取り出し').trim();
}
function kcDelete(service: string, account: string): void {
  try { kcRun(['delete-generic-password', '-a', account, '-s', service], undefined, '削除'); } catch { /* 無ければよい */ }
}

const pack = (id: Identity): string => { const p = id.exportPrivate(); return `k1:${p.sig}.${p.enc}`; };
function unpack(s: string): Identity {
  const m = /^k1:([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(s);
  if (!m) throw new Error('keystore: 保管された鍵の形が不正');
  return Identity.restore({ sig: m[1], enc: m[2] });
}
const writeSecret = (f: string, text: string): void => {
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* Windows では効かない */ }
  renameSync(tmp, f);
};

export function osStoreAvailable(): boolean { return process.platform === 'win32' || process.platform === 'darwin'; }
export function hasOsKeystore(dir: string): boolean { return existsSync(join(dir, META)); }
export function hasPlainIdentity(dir: string): boolean { return existsSync(join(dir, PLAIN)); }

export function saveIdentity(dir: string, id: Identity, kind: KeystoreKind): void {
  if (kind === 'file') {
    if (!fileKeystoreAllowed()) throw new Error('keystore: "file"（平文）はシミュレータのビルドの印か試験の設定のときだけ');
    writeSecret(join(dir, PLAIN), JSON.stringify(id.exportPrivate()));
    return;
  }
  if (existsSync(join(dir, META))) throw new Error(`keystore: 既に鍵の保管があります（上書きしない）: ${join(dir, META)}`);
  let meta: Meta;
  if (process.platform === 'win32') {
    meta = { v: 1, store: 'dpapi', blob: dpapi(PS_PROTECT, Buffer.from(pack(id), 'utf8'), '保護').toString('base64') };
  } else if (process.platform === 'darwin') {
    const account = `node-${randomBytes(8).toString('hex')}`;
    meta = { v: 1, store: 'keychain', service: KC_SERVICE, account };
    kcStore(KC_SERVICE, account, pack(id));
  } else throw new Error(`keystore: この OS（${process.platform}）には鍵の保管庫の実装がありません。keystore:"file" は試験用だけです`);
  writeFileSync(join(dir, META), JSON.stringify(meta, null, 2));
}

export function loadIdentity(dir: string, kind: KeystoreKind): Identity {
  if (kind === 'file') {
    if (!fileKeystoreAllowed()) throw new Error('keystore: "file"（平文）はシミュレータのビルドの印か試験の設定のときだけ');
    const f = join(dir, PLAIN);
    if (!existsSync(f)) throw new Error(`keystore: identity.json がありません（先に init）: ${f}`);
    return Identity.restore(JSON.parse(readFileSync(f, 'utf8')));
  }
  const mf = join(dir, META);
  if (!existsSync(mf)) {
    if (hasPlainIdentity(dir)) throw new Error('keystore: 平文の identity.json があります。`migrate-key` で OS の保管庫へ移してください（keystore:"file" は試験用だけ）');
    throw new Error(`keystore: 鍵の保管がありません（先に init）: ${mf}`);
  }
  if (hasPlainIdentity(dir)) throw new Error('keystore: OS の保管と並んで平文の identity.json が残っています。平文を消してください（消すまで起動しません）');
  return readOs(mf);
}
function readOs(mf: string): Identity {
  const meta = JSON.parse(readFileSync(mf, 'utf8')) as Meta;
  if (meta.store === 'dpapi' && process.platform === 'win32' && meta.blob) return unpack(dpapi(PS_UNPROTECT, Buffer.from(meta.blob, 'base64'), '復元').toString('utf8'));
  if (meta.store === 'keychain' && process.platform === 'darwin' && meta.service && meta.account) return unpack(kcLoad(meta.service, meta.account));
  throw new Error('keystore: この端末では開けない保管です（別の OS・別の利用者の保管）');
}

function shredFile(f: string): void {
  const n = Math.max(1, statSync(f).size);
  const fd = openSync(f, 'r+');
  try { writeSync(fd, randomBytes(n), 0, n, 0); fsyncSync(fd); } finally { closeSync(fd); }
  rmSync(f, { force: true });
  if (existsSync(f)) throw new Error('keystore: 平文の identity.json を消せませんでした。手で消してください（消すまで起動しません）');
}

export function migratePlainToOs(dir: string): void {
  const f = join(dir, PLAIN);
  if (!existsSync(f)) throw new Error(`keystore: 移す identity.json がありません: ${f}`);
  if (existsSync(join(dir, META))) throw new Error('keystore: 既に OS の保管があります（移行済み）。平文の identity.json は手で消してください');
  const plain = Identity.restore(JSON.parse(readFileSync(f, 'utf8')));
  saveIdentity(dir, plain, 'os');
  const back = readOs(join(dir, META));
  const a = plain.exportPrivate(), b = back.exportPrivate();
  if (a.sig !== b.sig || a.enc !== b.enc || back.pub.sig !== plain.pub.sig) {
    rmSync(join(dir, META), { force: true });
    throw new Error('keystore: 保管から読み戻した鍵が元と一致しない（移行を取り消した。平文は残している）');
  }
  shredFile(f);
}

const API_META = 'api-key.keystore.json';
export const API_KC_SERVICE = 'ai-peer-net.anthropic-api-key';
const API_ENTROPY = 'ai-peer-net/anthropic-api-key/v1';
const API_PS_PROTECT = PS_PROTECT.replace(ENTROPY, API_ENTROPY);
const API_PS_UNPROTECT = PS_UNPROTECT.replace(ENTROPY, API_ENTROPY);
export const API_KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,250}$/;
export type ApiKeyStore = 'dpapi' | 'keychain';
interface ApiMeta { v: 1; kind: 'anthropic-api-key'; store: ApiKeyStore; blob?: string; service?: string; account?: string; savedAt: number }
export interface SecretBackend {
  platform: string;
  protect(plain: Buffer): Buffer; unprotect(blob: Buffer): Buffer;
  kcStore(service: string, account: string, value: string): void;
  kcLoad(service: string, account: string): string; kcDelete(service: string, account: string): void;
}
export const osSecretBackend: SecretBackend = {
  platform: process.platform,
  protect: (b) => dpapi(API_PS_PROTECT, b, '保護'), unprotect: (b) => dpapi(API_PS_UNPROTECT, b, '復元'),
  kcStore, kcLoad, kcDelete,
};
function readApiMeta(dir: string): ApiMeta | null {
  const f = join(dir, API_META);
  if (!existsSync(f)) return null;
  let m: ApiMeta;
  try { m = JSON.parse(readFileSync(f, 'utf8')) as ApiMeta; } catch { throw new Error(`keystore: API キーの保管の記録が読めません: ${f}`); }
  if (!m || m.v !== 1 || m.kind !== 'anthropic-api-key' || (m.store !== 'dpapi' && m.store !== 'keychain')) throw new Error(`keystore: API キーの保管の記録の形が不正: ${f}`);
  return m;
}
function apiFromMeta(m: ApiMeta, be: SecretBackend): string {
  if (m.store === 'dpapi' && be.platform === 'win32' && m.blob) return be.unprotect(Buffer.from(m.blob, 'base64')).toString('utf8');
  if (m.store === 'keychain' && be.platform === 'darwin' && m.service && m.account) return be.kcLoad(m.service, m.account).trim();
  throw new Error('keystore: この端末では開けない API キーの保管です（別の OS・別の利用者の保管）');
}
export function hasApiKey(dir: string): boolean { return existsSync(join(dir, API_META)); }
export function apiKeyStoreOf(dir: string): ApiKeyStore | null { return readApiMeta(dir)?.store ?? null; }
export function saveApiKey(dir: string, key: string, be: SecretBackend = osSecretBackend): ApiKeyStore {
  if (!API_KEY_RE.test(key)) throw new Error('keystore: API キーの形が違います（sk-ant- で始まり、英数字と _ - だけ。値は表示しません）');
  let old: ApiMeta | null = null;
  try { old = readApiMeta(dir); } catch { old = null; }
  let m: ApiMeta;
  if (be.platform === 'win32') m = { v: 1, kind: 'anthropic-api-key', store: 'dpapi', blob: be.protect(Buffer.from(key, 'utf8')).toString('base64'), savedAt: Math.floor(Date.now() / 1000) };
  else if (be.platform === 'darwin') {
    m = { v: 1, kind: 'anthropic-api-key', store: 'keychain', service: API_KC_SERVICE, account: `apikey-${randomBytes(8).toString('hex')}`, savedAt: Math.floor(Date.now() / 1000) };
    be.kcStore(API_KC_SERVICE, m.account!, key);
  } else throw new Error(`keystore: この OS（${be.platform}）には保管庫の実装がありません`);
  let back = '';
  try { back = apiFromMeta(m, be); } catch { back = ''; }
  if (back !== key) {
    if (m.store === 'keychain') be.kcDelete(m.service!, m.account!);
    throw new Error('keystore: 保管から読み戻した API キーが一致しません（保存を取り消しました）');
  }
  writeSecret(join(dir, API_META), JSON.stringify(m, null, 2));
  if (old?.store === 'keychain' && old.service && old.account && old.account !== m.account) be.kcDelete(old.service, old.account);
  return m.store;
}
export function loadApiKey(dir: string, be: SecretBackend = osSecretBackend): string {
  const m = readApiMeta(dir);
  if (!m) throw new Error('keystore: 保管された API キーがありません（先に apikey-save）');
  const k = apiFromMeta(m, be);
  if (!API_KEY_RE.test(k)) throw new Error('keystore: 保管された API キーの形が不正です（apikey-delete で消して、保存し直してください）');
  return k;
}
export function deleteApiKey(dir: string, be: SecretBackend = osSecretBackend): boolean {
  let m: ApiMeta | null;
  try { m = readApiMeta(dir); } catch { m = null; rmSync(join(dir, API_META), { force: true }); return true; }
  if (!m) return false;
  if (m.store === 'keychain' && be.platform === 'darwin' && m.service && m.account) {
    be.kcDelete(m.service, m.account);
    let still = true;
    try { be.kcLoad(m.service, m.account); } catch { still = false; }
    if (still) throw new Error(`keystore: キーチェーンの項目を消せませんでした（「キーチェーンアクセス」で ${m.service} を消してください）`);
  }
  const f = join(dir, API_META);
  rmSync(f, { force: true });
  if (existsSync(f)) throw new Error(`keystore: API キーの保管の記録を消せませんでした: ${f}`);
  return true;
}

export function deleteOsKeystore(dir: string): void {
  const mf = join(dir, META);
  if (!existsSync(mf)) return;
  try { const m = JSON.parse(readFileSync(mf, 'utf8')) as Meta; if (m.store === 'keychain' && m.service && m.account && process.platform === 'darwin') kcDelete(m.service, m.account); } catch { /* 読めなければ */ }
  rmSync(mf, { force: true });
}
