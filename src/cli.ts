import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SystemClock } from './clock.ts';
import { Identity, Ledger } from './keys.ts';
import { EventLog, type LogUnwritable } from './log.ts';
import { uxMetrics } from './ux-metrics.ts';
import { PeerNode } from './node.ts';
import { declineCodeFromWhy } from './decline.ts';
import { ApprovalGate } from './approval.ts';
import { buildCouncils, MAX_COUNCIL, MIN_COUNCIL, splitRecipients } from './council.ts';
import { councilItemState } from './ui/render.ts';
import { SeenStore } from './seen.ts';
import { StateStore } from './state.ts';
import { markUseful } from './useful.ts';
import { HttpDirectory } from './inbox-http.ts';
import { RELAY_ORIGINS, RelayInbox } from './inbox-relay.ts';
import { makeReviewRequest, REVIEW_REQUEST_TYPE } from './review.ts';
import { ASK_REQUEST_TYPE, makeAskRequest } from './ask.ts';
import { makeCardRequest } from './card.ts';
import { apiKeyStoreOf, deleteApiKey, hasApiKey, loadApiKey, loadIdentity, osStoreAvailable, saveApiKey, saveIdentity } from './keystore.ts';
import { readHidden } from './apikey.ts';
import { autostartInstallScript, autostartText, type AutostartInput } from './autostart.ts';
import { fileURLToPath } from 'node:url';
import { checkCard, loadPeers, PeerError, type CardInput } from './peers.ts';
import { ALLOW_TEXT, allowedList, allowEmail, ConsentSync, directoryOf, EmailRegistrar, KEY_CHANGED_TEXT, leaveLocal, legacyCount, PENDING_TEXT, readMyEmail, REG_TEXT, replacedText, revokeEmail, saveMyEmail, syncAllowed, type AllowFail, type RegStatus } from './allow.ts';
import { normalizeEmail } from './email-directory.ts';
import { clearInvite, formatInvite, INVITE_SHAPE_TEXT, inviteFile, inviteHash, newInviteCode, normalizeInvite, readInvite, saveInvite } from './invite.ts';
import { draftsDir, queueRequest, queueThanks, type DraftFile } from './drafts.ts';
import { introduceAcceptByEmail, FIND_TYPE, findPayload, findByEmail, MAX_THANKS_CHARS, THANKS_TTL_SEC, THANKS_TYPE, thanksByEmail, thanksPayload } from './thanks.ts';
import { DEFAULT_REQUEST_HOURS, MAX_REQUEST_TTL_SEC, requestByEmail, startResident } from './resident.ts';
import { readOnlyRelay, readRelayStatus, remainingText, SWEEP_NOTE } from './relay-status.ts';
import { ClaudeAnswerer, envKeyProvider, shortAnswererRoot } from './answerer-claude.ts';
import { isModelFallback, type ModelFallback } from './answerer.ts';
import { BudgetGuard } from './budget.ts';
import { releaseVersion, upgradeHint, upgradeText, versionLabel, versionText } from './version.ts';
import { watchRelayHealth } from './relay-compat.ts';
import { liveIntake, parseIntake, readIntake, saveIntake } from './intake.ts';
import { ReachBook, readReach, saveReach } from './reach.ts';
import { EXPERIENCE_REQUEST_TYPE, makeExperienceRequest } from './experience.ts';
import { INTRODUCE_ACCEPT_TYPE, INTRODUCE_REQUEST_TYPE, introduceAcceptPayload, makeIntroduceRequest, readIntroduceRequest } from './introduce.ts';
export const DEFAULT_CAP_YEN = 1000;
import { CostLedger, fsReason, LedgerUnreadable } from './ledger.ts';
import { acquireNodeLock, LOCK_FILE, parseHolder, pidAlive, startedBeforeBoot, systemBootMs } from './node-lock.ts';
import { DEFAULT_CHECK_CAP_YEN, MIN_CHECK_CAP_WHY, MIN_CHECK_CAP_YEN, passed, runStartupCheck, screenText, sendText } from './startup-check.ts';
import type { Json } from './canon.ts';
import { defaultUiPort } from './ui/server.ts';
import { renderPlaces as renderPlacesPage } from './ui/place-view.ts';
import { isTestMode } from './testmode.ts';
import { Notifier } from './notify.ts';
import { roundCmd } from './place-round-cli.ts';
import { placeTick } from './place-round.ts';
import { buildRengaPayload, makeRengaUi, parseRenga, readAnswerRow, RENGA_REQUEST_TYPE, RENGA_TEXT, RengaBook, RengaError, requestRenga } from './renga.ts';

const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const defaultNodeDir = (name: string): string => join(homedir(), '.local', 'state', 'ai-peer-net', 'nodes', name);
const out = (o: Record<string, unknown>): void => { console.log(JSON.stringify(o)); };
const say = (s: string): void => { console.log(s); };
const nowSec = (): number => Math.floor(Date.now() / 1000);
export const MAX_DRAFT_TTL_SEC = MAX_REQUEST_TTL_SEC;

const OPTIONS = {
  name: { type: 'string' }, dir: { type: 'string' }, relay: { type: 'string' }, accept: { type: 'string' }, reach: { type: 'string' }, request: { type: 'string' }, email: { type: 'string' }, invite: { type: 'string' }, uses: { type: 'string' }, days: { type: 'string' }, hours: { type: 'string' }, out: { type: 'string' },
  to: { type: 'string', multiple: true }, answer: { type: 'string' }, text: { type: 'string' }, 'text-file': { type: 'string' }, source: { type: 'string' }, for: { type: 'string' }, kind: { type: 'string' }, title: { type: 'string' }, 'artifact-file': { type: 'string' }, 'body-file': { type: 'string' }, focus: { type: 'string' },
  place: { type: 'string' }, about: { type: 'string' }, 'from-gift': { type: 'string' }, on: { type: 'boolean' }, off: { type: 'boolean' }, 'script-only': { type: 'boolean' }, purge: { type: 'boolean' },
  bundle: { type: 'string' }, model: { type: 'string' }, 'model-fallback': { type: 'string' }, 'cap-yen': { type: 'string' }, 'total-cap-yen': { type: 'string' }, 'ui-port': { type: 'string' }, notify: { type: 'string' }, 'answerer-root': { type: 'string' },
  'pump-ms': { type: 'string' }, 'relay-idle-poll-ms': { type: 'string' }, 'relay-idle-max-poll-ms': { type: 'string' }, persona: { type: 'string' }, 'api-key-from': { type: 'string' }, 'ledger-key': { type: 'string' }, 'intake-per-day': { type: 'string' }, 'health-check-ms': { type: 'string' }, 'per-day': { type: 'string' }, json: { type: 'boolean' }, background: { type: 'boolean' },
} as const;
type Args = Record<string, string | undefined>;

function intArg(v: string | undefined, name: string, min: number, max: number, dflt: number, why?: string): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} は ${min}〜${max} の整数${why ? `（${why}）` : ''}`);
  return n;
}
function nodeDir(a: Args): string {
  if (a.dir) return resolve(a.dir);
  if (a.name) { if (!NAME_RE.test(a.name)) throw new Error('--name は英数字と _- の 1〜40 文字'); return defaultNodeDir(a.name); }
  throw new Error('--dir（またはinit したときの --name）が必要');
}
function notifyOf(a: Args): 'on' | 'off' | undefined {
  if (a.notify !== undefined && a.notify !== 'on' && a.notify !== 'off') throw new Error('--notify は on か off');
  return a.notify;
}
const capYenOf = (a: Args): number => intArg(a['cap-yen'], 'cap-yen', 100, 100000, DEFAULT_CAP_YEN);
const readJson = (f: string): unknown => JSON.parse(readFileSync(f, 'utf8'));
const secure = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, '?');

interface NodeJson { v: 1; name: string; relay: string }
function readNode(dir: string): { node: NodeJson; card: CardInput } {
  const nf = join(dir, 'node.json'), cf = join(dir, 'peer-card.json');
  if (!existsSync(nf) || !existsSync(cf)) throw new Error(`先に init してください（${nf} がありません）`);
  const node = readJson(nf) as NodeJson;
  if (!node || node.v !== 1 || !NAME_RE.test(String(node.name)) || !RELAY_ORIGINS.includes(node.relay)) throw new Error('node.json が不正です（名前・中継）');
  const card = readJson(cf) as CardInput;
  checkCard(card, node.relay);
  return { node, card };
}

function init(a: Args): void {
  const name = a.name ?? '';
  if (!NAME_RE.test(name)) throw new Error('--name は英数字と _- の 1〜40 文字');
  if (a.relay === undefined) throw new Error(`--relay が必要です（既定の中継はありません）。使える中継: ${RELAY_ORIGINS.join(', ')}`);
  const relay = a.relay;
  if (!RELAY_ORIGINS.includes(relay)) throw new Error(`--relay は許可された中継だけ: ${RELAY_ORIGINS.join(', ')}`);
  if (a.email !== undefined && !normalizeEmail(a.email)) throw new Error(`--email の形が違います: ${secure(a.email.slice(0, 80))}`);
  if (a.invite !== undefined && !normalizeInvite(a.invite)) throw new Error(INVITE_SHAPE_TEXT);
  const dir = resolve(a.dir ?? defaultNodeDir(name));
  if (!osStoreAvailable()) throw new Error(`この OS（${process.platform}）には鍵の保管庫（DPAPI・キーチェーン）の実装がありません。init できません`);
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, 'identity.json')) || existsSync(join(dir, 'identity.keystore.json'))) throw new Error('この dir には既に鍵があります（init で作り直しません。別の --dir を使うか、消してから作り直してください）');
  const id = Identity.generate();
  saveIdentity(dir, id, 'os');
  const card: CardInput = { label: name, sig: id.pub.sig, enc: id.pub.enc, inbox: relay };
  writeFileSync(join(dir, 'peer-card.json'), JSON.stringify(card, null, 2));
  writeFileSync(join(dir, 'node.json'), JSON.stringify({ v: 1, name, relay } satisfies NodeJson, null, 2));
  const email = a.email !== undefined ? saveMyEmail(dir, a.email, nowSec()).email : null;
  if (a.invite !== undefined) { saveInvite(dir, a.invite); say('招待コードを置きました（名簿に登録できたら、自動で消えます）。'); }
  say(`鍵を作りました（PC の保管庫に入れました。ファイルには出ていません）。\n次：run --email <自分のメールアドレス> で起動し、allow <相手のメールアドレス> で相手を許可します（相手もあなたを許可すると、やり取りが始まります）。`);
  out({ ev: 'init', name, dir, keystore: 'os', relay, email });
}

export const ABOLISHED = ['verify-peer', 'invite', 'accept-invite', 'add-peer', 'fingerprint'] as const;
export class Abolished extends Error { constructor(cmd: string) { super(`${cmd} は廃止しました（2026-12-15）。相手とは、メールアドレスの許可（allow <相手のメールアドレス>）でつながります`); this.name = 'Abolished'; } }

function emailArg(pos: string[], what: string): string {
  if (pos.length !== 1) throw new Error(`${what} <メールアドレス> の形で、メールアドレスを1つ渡してください`);
  return pos[0];
}
class AllowError extends Error { readonly code: string; constructor(f: AllowFail) { super(`${ALLOW_TEXT[f.code]}${f.detail ? `（${f.detail}）` : ''}`); this.code = f.code; this.name = 'AllowError'; } }

async function allowCmd(a: Args, pos: string[]): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const input = emailArg(pos, 'allow');
  const { node: nj, card: me } = readNode(dir);
  if (!normalizeEmail(input)) { out({ ev: 'allow', ok: false, code: 'A_BAD_EMAIL' }); throw new AllowError({ ok: false, code: 'A_BAD_EMAIL' }); }
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const directory = directoryOf(new RelayInbox(nj.relay, { identity, idlePollMs: 0 }));
  const r = await allowEmail(dir, input, directory, { selfSig: me.sig, selfEmail: readMyEmailSafe(dir), relay: nj.relay, nowSec: nowSec() });
  if (!r.ok) { out({ ev: 'allow', ok: false, code: r.code, ...(r.detail ? { detail: r.detail } : {}) }); throw new AllowError(r); }
  if (r.pending) {
    say(`相手の許可を待っています：${secure(r.email)}。${PENDING_TEXT}。`);
    out({ ev: 'allow', ok: true, email: r.email, pending: true });
    return;
  }
  say(`${r.reallowed ? '許可し直しました' : r.added ? '許可しました' : 'すでに許可しています'}：${secure(r.email)}${r.keyChanged ? `（${KEY_CHANGED_TEXT}）` : ''}。${r.replaced.length > 0 ? `\n${secure(replacedText(r.replaced, r.email))}。` : ''}\n相手もあなたを許可すると、やり取りが始まります。動いている run にも数秒で効きます。`);
  out({ ev: 'allow', ok: true, email: r.email, added: r.added, reallowed: r.reallowed, keyChanged: r.keyChanged, replaced: r.replaced.length });
}

function revokeCmd(a: Args, pos: string[]): void {
  const dir = nodeDir(a);
  readNode(dir);
  const r = revokeEmail(dir, emailArg(pos, 'revoke'), nowSec());
  if (!r.ok) { out({ ev: 'revoke', ok: false, code: r.code }); throw new AllowError(r); }
  say(`許可を取り消しました：${secure(r.email)}。以後、この相手へは送らず、この相手からは受けません（動いている run にも数秒で効きます）。中継の同意も、動いている run が取り消します（run が止まっているときは、次に起動した時）。許可し直すときは allow です。`);
  out({ ev: 'revoke', ok: true, email: r.email, already: r.already });
}

async function leaveCmd(a: Args): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const { node: nj, card: me } = readNode(dir);
  const release = acquireNodeLock(dir, 'leave');
  try {
    const identity = loadIdentity(dir, 'os');
    if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
    const r = await new RelayInbox(nj.relay, { identity, idlePollMs: 0 }).leave();
    if (!r.ok) {
      out({ ev: 'leave', ok: false, code: r.code });
      throw new Error(r.code === 'R_UNSUPPORTED' ? 'この中継は leave を知りません（前の版の中継）。何も変えていません' : `中継が断りました（${r.code}）。何も変えていません`);
    }
    const l = leaveLocal(dir, nowSec());
    if (!l.ok) { out({ ev: 'leave', ok: true, relay: true, local: false, code: l.code }); throw new AllowError(l); }
    say(`中継の名簿から抜けました（メールアドレス：${r.email ? '消しました' : 'もともとありません'}・自分の同意 ${r.consents} 件・中継の箱の封筒 ${r.n ?? '?'} 件を消しました${r.dynamic ? '・参加した鍵も消えました' : ''}）。\nこの PC の許可 ${l.revoked} 件を取り消し${l.pending > 0 ? `、相手の許可待ち ${l.pending} 件を外し` : ''}${l.emailRemoved ? '、自分のメールアドレスの設定を消し' : ''}ました。戻るときは run --email <自分のメールアドレス> で起動し、allow で許可し直します（招待制の中継では、新しい招待コードも要ります）。`);
    out({ ev: 'leave', ok: true, email: r.email !== null, consents: r.consents, dynamic: r.dynamic, n: r.n, revoked: l.revoked, pending: l.pending, emailRemoved: l.emailRemoved });
  } finally { release(); }
}
async function removeCmd(a: Args, pos: string[]): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const input = emailArg(pos, 'remove');
  const email = normalizeEmail(input);
  if (!email) { out({ ev: 'remove', ok: false, code: 'A_BAD_EMAIL' }); throw new AllowError({ ok: false, code: 'A_BAD_EMAIL' }); }
  const { node: nj, card: me } = readNode(dir);
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const r = await new RelayInbox(nj.relay, { identity, idlePollMs: 0 }).remove(email);
  if (!r.ok) {
    out({ ev: 'remove', ok: false, code: r.code });
    throw new Error(r.code === 'R_AUTH' ? 'このノードの鍵は運営の鍵ではないので、remove は使えません（中継の設定の operator: true の鍵だけ）' : r.code === 'R_UNSUPPORTED' ? 'この中継は remove を知りません（前の版の中継）' : `中継が断りました（${r.code}）`);
  }
  say(r.removed ? `名簿から外しました：${secure(r.email)}（その鍵の同意 ${r.consents} 件・中継の箱の封筒 ${r.n ?? '?'} 件${r.dynamic ? '・参加した鍵' : ''}を消しました）。このアドレスは、新しい鍵で登録できます。相手は allow し直すと新しい鍵に結び直します。` : `名簿にありません：${secure(r.email)}（外すものはありませんでした）`);
  out({ ev: 'remove', ok: true, email: r.email, removed: r.removed, consents: r.consents, dynamic: r.dynamic, n: r.n });
}

const INVITE_JOIN_NOTE: Record<string, string> = {
  open: '注意：この中継は今、招待制ではありません（招待コードが無くても参加できます）。招待制にするには、中継の設定 JOIN を invite にして配備します。',
  closed: '注意：この中継は今、新しい参加を全部断っています（JOIN=closed）。招待コードがあっても参加できません。',
};
const INVITE_STATE_TEXT: Record<string, string> = { active: '使える', used: '使い切り', expired: '期限切れ', revoked: '取り消し済み' };
const dayText = (sec: number): string => new Date(sec * 1000).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
async function inviteCodeCmd(a: Args, pos: string[]): Promise<void> {
  const dir = nodeDir(a);
  const act = pos[0], arg = pos[1];
  const need = act === 'revoke' || act === 'use' ? 2 : 1;
  if (!['create', 'list', 'revoke', 'use'].includes(act) || pos.length !== need) throw new Error('使い方: invite-code create [--uses 1] [--days 14] | invite-code list | invite-code revoke <ID>（どれも --dir D。運営の鍵のノードだけ。招待制の中継に新しく参加する人へ渡す招待コード） | invite-code use <招待コード> --dir D（受け取った招待コードを置く。動いている run にも数秒で効く）');
  if (act !== 'create' && (a.uses !== undefined || a.days !== undefined)) throw new Error('--uses と --days は invite-code create の引数です');
  const { node: nj, card: me } = readNode(dir);
  if (act === 'use') {
    saveInvite(dir, arg);
    say('招待コードを置きました。動いている run は、数秒で登録し直します（run が止まっていれば、次に起動した時）。登録できたら、自動で消えます。');
    out({ ev: 'invite-code', act, ok: true });
    return;
  }
  assertTlsVerification();
  const uses = intArg(a.uses, 'uses', 1, 50, 1), days = intArg(a.days, 'days', 1, 90, 14);
  if (act === 'revoke' && !/^[0-9a-f]{12}$/.test(arg)) throw new Error('取り消す招待コードの ID（12 文字）を渡してください。ID は invite-code list で見られます');
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const relay = new RelayInbox(nj.relay, { identity, idlePollMs: 0 });
  const refused = (code: string): Error => {
    out({ ev: 'invite-code', act, ok: false, code });
    return new Error(code === 'R_AUTH' ? 'このノードの鍵は運営の鍵ではないので、招待コードは扱えません（中継の設定の operator: true の鍵だけ）' : code === 'R_UNSUPPORTED' ? 'この中継は招待コードを知りません（前の版の中継）' : code === 'R_FULL' ? '招待コードの記録がいっぱいです。期限を過ぎた記録は 7 日後に消えます（R_FULL）' : `中継が断りました（${code}）`);
  };
  if (act === 'create') {
    const code = newInviteCode();
    const r = await relay.createInvite(inviteHash(code), uses, days);
    if (!r.ok) throw refused(r.code);
    say(`招待コードを作りました（${r.uses} 人まで・期限 ${dayText(r.exp)}・ID ${r.id}）。コードが見られるのは、この画面だけです。招く人にだけ渡してください：\n\n  ${formatInvite(code)}\n`);
    if (INVITE_JOIN_NOTE[r.join]) say(INVITE_JOIN_NOTE[r.join]);
    out({ ev: 'invite-code', act, ok: true, id: r.id, uses: r.uses, expiresAt: r.exp, join: r.join });
  } else if (act === 'list') {
    const r = await relay.listInvites();
    if (!r.ok) throw refused(r.code);
    if (r.invites.length === 0) say('招待コードはありません。');
    for (const i of [...r.invites].sort((x, y) => x.at - y.at)) say(`${secure(i.id)}\t${INVITE_STATE_TEXT[i.state] ?? '?'}\t使った回数 ${i.used}/${i.uses}\t期限 ${dayText(i.exp)}`);
    if (INVITE_JOIN_NOTE[r.join]) say(INVITE_JOIN_NOTE[r.join]);
    out({ ev: 'invite-code', act, ok: true, join: r.join, invites: r.invites });
  } else {
    const r = await relay.revokeInvite(arg);
    if (!r.ok) throw refused(r.code);
    say(r.revoked ? `招待コード ${r.id} を取り消しました。このコードでは、もう参加できません（すでに参加した人は、そのまま使えます。外すときは remove です）。` : `ID ${r.id} の招待コードはありません（取り消すものはありませんでした）。`);
    out({ ev: 'invite-code', act, ok: true, id: r.id, revoked: r.revoked, join: r.join });
  }
}

async function introduceAcceptCmd(a: Args): Promise<void> {
  const dir = nodeDir(a);
  readNode(dir);
  const id = (a as { request?: string }).request;
  if (!id) throw new Error('--request（届いた縁結びの依頼の ID。先頭 8 文字以上）が必要');
  const rq = readIntroduceRequest(dir, id);
  if ('error' in rq) throw new Error(rq.error === 'many' ? 'その ID に合う依頼が複数あります（もっと長く指定してください）' : rq.error === 'kind' ? 'それは縁結びの依頼ではありません' : 'その依頼はありません');
  const mine = readMyEmailSafe(dir);
  if (!mine) throw new Error('自分のメールアドレスがありません（run --email で置く）');
  const via = allowedList(dir).find((x) => x.sig === rq.peer && x.allowed && !x.pending);
  if (!via) throw new Error('依頼を回してきた仲間を、今は許可していません');
  await allowCmd(a, [rq.email]);
  const dd = draftsDir(dir); mkdirSync(dd, { recursive: true });
  const f = join(dd, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify({ to: via.email, ttlSec: 24 * 3600, payload: introduceAcceptPayload(mine, rq.taskId) } satisfies DraftFile)); renameSync(`${f}.tmp`, f);
  say('紹介を受けました。依頼した人を許可し、あなたのアドレスを、回してきた仲間を通して送ります（動いている run が送ります）。');
  out({ ev: 'introduce-accept', request: rq.taskId.slice(0, 12) });
}

function reachCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  const onOff = (v: string | undefined, name: string): boolean | undefined => v === undefined ? undefined : v === 'on' ? true : v === 'off' ? false : (() => { throw new Error(`--${name} は on か off`); })();
  const relay = onOff(a.relay, 'relay'), accept = onOff(a.accept, 'accept');
  const cur = readReach(dir);
  const next = { relay: relay ?? cur.relay, accept: accept ?? cur.accept };
  const saved = relay !== undefined || accept !== undefined;
  if (saved) saveReach(dir, next, nowSec());
  say(`縁の縁：回す＝${next.relay ? 'オン' : 'オフ'}（届いた依頼を、自分が許可した仲間へ回す）、受ける＝${next.accept ? 'オン' : 'オフ'}（仲間が回してきた依頼を受ける）${saved ? '。保存しました（動いている run にも効きます）' : ''}。`);
  out({ ev: 'reach', relay: next.relay, accept: next.accept, saved });
}

function intakeCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  if (a['intake-per-day'] !== undefined) throw new Error('intake の件数は --per-day で渡してください');
  const had = a['per-day'] !== undefined;
  const perDay = had ? saveIntake(dir, parseIntake(a['per-day']!, 'per-day'), nowSec()) : readIntake(dir);
  say(`受付枠：1日 ${perDay} 件${perDay === 0 ? '（依頼は受けません。届いた依頼は辞退します）' : ''}${had ? '。保存しました（動いている run にも効きます）' : ''}。費用の上限（--cap-yen）とは別です。`);
  out({ ev: 'intake', perDay, saved: had });
}

function peersCmd(a: Args): void {
  const dir = nodeDir(a);
  for (const p of allowedList(dir)) {
    say(`${secure(p.email)}\t${p.pending ? '相手の許可待ち' : p.allowed ? '許可' : '取り消し'}`);
    out({ ev: 'peer', email: p.email, allowed: p.allowed, allowedAt: p.allowedAt, revokedAt: p.revokedAt, ...(p.pending ? { pending: true } : {}) });
  }
  const n = legacyCount(dir);
  if (n > 0) say(`（前の版の名刺・招待の記録 ${n} 件は、送受信に使いません）`);
}
const readMyEmailSafe = (dir: string): string | null => { try { return readMyEmail(dir); } catch { return null; } };

function draftCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  const split = (v: string): string[] => v.split('|').map((x) => x.trim()).filter(Boolean);
  const r = queueRequest(dir, {
    to: a.to ?? '', kind: a.kind ?? 'card', ...(a.title ? { title: a.title } : {}),
    ...(a['artifact-file'] ? { artifact: () => readFileSync(resolve(a['artifact-file']!), 'utf8') } : {}),
    ...(a['body-file'] ? { body: () => readFileSync(resolve(a['body-file']!), 'utf8') } : {}),
    ...(a.focus ? { focus: split(a.focus) } : {}), ...(a.reach !== undefined ? { reach: a.reach } : {}), ...(a.hours !== undefined ? { hours: a.hours } : {}),
  }, { cli: true });
  if (r.council) say(`評議：${r.tos.length} 人へ、宛先ごとの封筒で一度に出します。run が受け取ると束の ID（c-…）が付きます。読むには council --dir <dir>`);
  say(`依頼を置きました。動いている run が、人の承認なしで送ります（run が止まっていれば、次に起動したときに送ります）。`);
  out({ ev: 'draft-queued', to: r.to, kind: a.kind ?? 'card', ttlSec: r.ttlSec });
}

function thanksCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  const r = queueThanks(dir, { to: a.to ?? '', ...(a.text !== undefined ? { text: a.text } : {}), ...(a.for ? { forTask: a.for } : {}) }, { cli: true });
  say('祝いを置きました。動いている run が、人の承認なしで送ります（回答係は使いません。run が止まっていれば、次に起動したときに送ります）。');
  out({ ev: 'thanks-queued', to: r.to, size: r.size, ...(a.for ? { for: a.for.slice(0, 12) } : {}) });
}

function findCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  if (!a.to) throw new Error('--to（宛先のメールアドレス）が必要');
  const to = normalizeEmail(a.to);
  if (!to) throw new Error(`--to のメールアドレスの形が違います: ${secure(a.to.slice(0, 80))}`);
  const p = allowedList(dir).find((x) => x.email === to);
  if (!p) throw new Error(`「${to}」は許可していません（先に allow ${to}）`);
  if (p.pending) throw new Error(`「${to}」は相手の許可を待っています（相手があなたを許可すると、送れるようになります）`);
  if (!p.allowed) throw new Error(`「${to}」は許可を取り消しています（送るなら allow ${to} で許可し直す）`);
  if (a.text !== undefined && a['text-file'] !== undefined) throw new Error('--text と --text-file は同時に指定できません');
  const text = a['text-file'] !== undefined ? readFileSync(a['text-file'], 'utf8') : (a.text ?? '');
  const payload = findPayload(text, a.source, a.title);
  const dd = draftsDir(dir); mkdirSync(dd, { recursive: true });
  const f = join(dd, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify({ to, ttlSec: THANKS_TTL_SEC, payload,  } satisfies DraftFile)); renameSync(`${f}.tmp`, f);
  say('目利き便を置きました。動いている run が、人の承認なしで送ります（回答係は使いません。run が止まっていれば、次に起動したときに送ります）。');
  out({ ev: 'find-queued', to, size: Buffer.byteLength(text, 'utf8') });
}


function passCmd(a: Args): void {
  const dir = nodeDir(a);
  const { card } = readNode(dir);
  if (!a.answer) throw new Error('--answer（届いた答えの件の ID）が必要');
  if (!a.to) throw new Error('--to（回す相手のメールアドレス）が必要');
  const to = normalizeEmail(a.to);
  if (!to) throw new Error(`--to のメールアドレスの形が違います: ${secure(a.to.slice(0, 80))}`);
  const p = allowedList(dir).find((x) => x.email === to);
  if (!p) throw new Error(`「${to}」は許可していません（先に allow ${to}）`);
  if (p.pending) throw new Error(`「${to}」は相手の許可を待っています（相手があなたを許可すると、回せるようになります）`);
  if (!p.allowed) throw new Error(`「${to}」は許可を取り消しています（回すなら allow ${to} で許可し直す）`);
  const ttlSec = intArg(a.hours, 'hours', 1, MAX_DRAFT_TTL_SEC / 3600, DEFAULT_REQUEST_HOURS) * 3600;
  const row = readAnswerRow(dir, a.answer);
  if ('error' in row) throw new Error(row.error === 'many' ? 'その ID に合う答えが複数あります（もっと長く指定してください）' : RENGA_TEXT.R_NO_ANSWER);
  if (row.state !== 'completed') throw new Error(RENGA_TEXT.R_NOT_COMPLETED);
  let payload;
  try { payload = buildRengaPayload({ answerPayload: row.payload, answerPeerSig: row.peer, answerAt: row.at, mySig: card.sig, prevLineage: new RengaBook(RengaBook.file(dir)).lineageOfSent(row.taskId), ...(a.text !== undefined ? { note: a.text } : {}) }); }
  catch (e) { throw new Error(e instanceof RengaError ? (RENGA_TEXT[e.code] ?? e.code) : '連歌の依頼を作れませんでした'); }
  const dd = draftsDir(dir); mkdirSync(dd, { recursive: true });
  const f = join(dd, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify({ to, ttlSec, payload } satisfies DraftFile)); renameSync(`${f}.tmp`, f);
  say('連歌の依頼を置きました。動いている run が、人の承認なしで送ります（run が止まっていれば、次に起動したときに送ります）。');
  out({ ev: 'pass-queued', to, steps: payload.lineage.length, ttlSec });
}

export const TAKING_EXT = '.taking';
export interface DraftIo { renga?: RengaBook; say: (s: string) => void; out: (o: Record<string, unknown>) => void; report: (where: string, e: unknown) => void; rm?: (f: string) => void; rename?: (from: string, to: string) => void }
export function takeDrafts(dir: string, node: PeerNode, io: DraftIo): number {
  const dd = draftsDir(dir);
  if (!existsSync(dd)) return 0;
  const rm = io.rm ?? ((f: string) => rmSync(f));
  const mv = io.rename ?? renameSync;
  const pendingOpt = { pendingOf: (e: string): boolean => allowedList(dir).some((p) => p.email === e && p.pending === true) };
  let n = 0;
  for (const name of readdirSync(dd).filter((x) => x.endsWith('.json')).sort()) {
    const f = join(dd, name), taking = join(dd, `${name.slice(0, -'.json'.length)}${TAKING_EXT}`);
    try { mv(f, taking); } catch { continue; }
    let r: ReturnType<typeof requestByEmail>, d: DraftFile;
    try {
      d = readJson(taking) as DraftFile;
      const ttl = d.ttlSec;
      if (!Number.isInteger(ttl) || ttl < 3600 || ttl > MAX_DRAFT_TTL_SEC || ttl % 3600 !== 0) throw new Error('ttlSec が不正');
      const pl = d.payload as { [k: string]: Json };
      if (pl?.type === FIND_TYPE) r = findByEmail(node, { to: String(d.to), text: pl.text as string, ...(pl.source !== undefined ? { source: pl.source as string } : {}), ...(pl.title !== undefined ? { title: pl.title as string } : {}) });
      else if (pl?.type === THANKS_TYPE) r = thanksByEmail(node, { to: String(d.to), text: String(pl.text), ...(d.forTask ? { forTask: String(d.forTask) } : {}) });
      else if (pl?.type === 'saikaku.card.request') r = requestByEmail(node, { to: String(d.to), kind: 'card', hours: ttl / 3600 }, pendingOpt);
      else if (pl?.type === REVIEW_REQUEST_TYPE) r = requestByEmail(node, { to: String(d.to), kind: 'review', title: String(pl.title), artifact: String(pl.artifact), focus: (pl.focus as string[]).map(String), hours: ttl / 3600 }, pendingOpt);
      else if (pl?.type === INTRODUCE_REQUEST_TYPE) r = requestByEmail(node, { to: String(d.to), kind: 'introduce', body: String(pl.text), hours: ttl / 3600 }, { ...pendingOpt, myEmail: () => String(pl.email) });
      else if (pl?.type === INTRODUCE_ACCEPT_TYPE) r = introduceAcceptByEmail(node, { to: String(d.to), email: String(pl.email), request: String(pl.request) });
      else if (pl?.type === EXPERIENCE_REQUEST_TYPE) r = requestByEmail(node, { to: String(d.to), kind: 'experience', body: String(pl.text), reach: typeof pl.reach === 'object' && pl.reach !== null, hours: ttl / 3600 }, pendingOpt);
      else if (pl?.type === ASK_REQUEST_TYPE) r = requestByEmail(node, { to: String(d.to), kind: 'ask', title: String(pl.title), body: String(pl.body), ...(Array.isArray(pl.focus) ? { focus: (pl.focus as unknown[]).map(String) } : {}), hours: ttl / 3600 }, pendingOpt);
      else if (pl?.type === RENGA_REQUEST_TYPE) {
        if (!io.renga) throw new Error('連歌の記録（renga.json）が使えません');
        const pr = parseRenga(pl);
        if (!pr || pr.lineage[pr.lineage.length - 1].asker !== node.identity.pub.sig.slice(0, 16)) throw new Error('連歌の依頼の形が違います');
        const rr = requestRenga(node, io.renga, String(d.to), pl, ttl / 3600);
        r = rr.ok ? rr : { ok: false, code: rr.code, why: rr.why };
      }
      else throw new Error('依頼の種類が不正');
      if (!r.ok) throw new Error(`${r.why ?? r.code}（${String(d.to).slice(0, 80)}）`);
    } catch (err) {
      let kept = '';
      try { mv(taking, `${f}.rejected`); } catch { kept = `（ファイルは ${basename(taking)} のまま残しました。次の周期では拾いません）`; }
      io.say(`依頼を受け付けませんでした（${name}）：${secure((err as Error).message)}${kept}`);
      io.report('draft', err);
      continue;
    }
    n++;
    io.out({ ev: 'drafted', to: d.to, id: r.id.slice(0, 8), ...(r.bundle ? { bundle: r.bundle, n: r.ids?.length } : {}) });
    try { rm(taking); }
    catch (e) {
      io.say(`依頼（${name}）は送る列に入れました。ただ、取ったファイル（${basename(taking)}）を消せませんでした（${fsReason(e)}）。次の周期では拾わないので、二度は送りません。手で消してください。`);
      io.report('draft_cleanup', e);
    }
  }
  return n;
}

function councilCmd(a: Args): void {
  const dir = nodeDir(a);
  readNode(dir);
  const allowed = allowedList(dir);
  const labelOf = (sig: string): string => allowed.find((p) => p.sig === sig)?.email ?? sig.slice(0, 8);
  if (!existsSync(join(dir, 'state.sqlite'))) { say('評議はまだありません。'); out({ ev: 'council', bundles: 0 }); return; }
  const st = new StateStore(join(dir, 'state.sqlite'));
  let cs;
  try { cs = buildCouncils(st.loadTasks(), st.loadOuts(), st.loadAnswers(), a.bundle); } finally { st.close(); }
  if (cs.length === 0) say(a.bundle ? `その束（${secure(a.bundle.slice(0, 40))}）はありません。` : '評議はまだありません。');
  for (const c of cs) {
    say(`${c.bundle}\t答え ${c.counts.answered}・辞退 ${c.counts.declined}・保留 ${c.counts.deferred}・まだ ${c.counts.pending}・閉じた ${c.counts.expired + c.counts.canceled}`);
    for (const i of c.items) {
      const text = (i.kind === 'answered' || i.kind === 'deferred') && i.text ? `\t${secure(i.text.replace(/\s+/g, ' ').slice(0, a.bundle ? 2000 : 80))}${i.truncated ? '（切れています）' : ''}` : '';
      say(`  ${secure(labelOf(i.peer))}\t${councilItemState(i)}${text}`);
    }
    out({ ev: 'council', bundle: c.bundle, counts: c.counts, items: c.items.map((i) => ({ request: i.request.slice(0, 8), peer: labelOf(i.peer), kind: i.kind, ...(i.code ? { code: i.code } : {}), at: i.at })) });
  }
}

const readJsonl = (f: string): unknown[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
function exportCmd(a: Args): void {
  const dir = nodeDir(a);
  const { node, card } = readNode(dir);
  if (!a.out) throw new Error('--out（書き出す先のファイル）が必要');
  const file = resolve(a.out);
  if (existsSync(file)) throw new Error(`既にあるファイルは上書きしません: ${file}`);
  const allowed = allowedList(dir);
  const labelOf = (sig: string): string => allowed.find((p) => p.sig === sig)?.email ?? sig.slice(0, 8);
  let declines: unknown[] = [];
  let receivedAnswers = 0;
  let receivedFind = 0;
  let receivedRequests = 0;
  let declinedByPeers: unknown[] = [];
  if (existsSync(join(dir, 'state.sqlite'))) {
    const st = new StateStore(join(dir, 'state.sqlite'));
    try { declines = st.loadDeclines().map((d) => ({ id: d.id, peer: labelOf(d.peer), at: d.at, reason: d.reason })); receivedAnswers = st.countAnswers(); receivedRequests = st.countRequests(); receivedFind = st.countFind();
      declinedByPeers = st.loadTasks().flatMap((t) => { const h = t.history.at(-1); const code = t.role === 'requester' ? declineCodeFromWhy(h?.why) : null; return code ? [{ request: t.id.slice(0, 8), peer: labelOf(t.peer), at: h!.at, code, state: t.state }] : []; }); } finally { st.close(); }
  }
  const cost = new CostLedger(join(dir, 'cost-ledger.jsonl')).rows();
  const doc = {
    v: 2, exportedAt: nowSec(), note: '本文・秘密鍵・公開鍵・API キーは含まない。送った記録は短縮 ID と時刻だけ。届いた答え・届いた依頼は件数だけで、本文は含まない。',
    node: { name: node.name, id: card.sig.slice(0, 8), relay: node.relay, email: readMyEmailSafe(dir) },
    allowed: allowed.map((p) => ({ email: p.email, allowed: p.allowed, allowedAt: p.allowedAt, revokedAt: p.revokedAt })),
    legacyPeers: legacyCount(dir),
    approvals: readJsonl(join(dir, 'approvals.jsonl')),
    declines,
    declinedByPeers,
    receivedAnswers: { n: receivedAnswers },
    receivedRequests: { n: receivedRequests },
    receivedFind: { n: receivedFind },
    answers: { n: cost.length, ok: cost.filter((r) => r.ok).length, costUsd: Math.round(cost.reduce((s, r) => s + (r.cost_usd ?? 0), 0) * 1e6) / 1e6, errors: cost.filter((r) => !r.ok).map((r) => r.error ?? 'error') },
    log: readJsonl(join(dir, 'log.jsonl')),
  };
  writeFileSync(file, JSON.stringify(doc, null, 2));
  say(`記録を書き出しました：${file}`);
  out({ ev: 'export', file, approvals: doc.approvals.length, declines: declines.length, declinedByPeers: declinedByPeers.length, log: doc.log.length, allowed: allowed.filter((p) => p.allowed).length });
}

async function relayStatsCmd(a: Args): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const { node: nj, card: me } = readNode(dir);
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const purge = Boolean(a.purge);
  const r = await new RelayInbox(nj.relay, { identity, idlePollMs: 0 }).stats({ purge });
  if (!r.ok) {
    out({ ev: 'relay-stats', ok: false, code: r.code });
    throw new Error(r.code === 'R_AUTH' ? 'このノードの鍵は運営の鍵ではないので、集計の口は読めません（中継の設定の operator: true の鍵だけ）' : r.code === 'R_UNSUPPORTED' ? 'この中継は集計の口を知りません（段階3の S-5 の前の版）' : `中継が断りました: ${r.code}`);
  }
  const st = r.stats;
  if (purge) say(`集計の箱を空にしました（消した数のキー ${st.purged ?? 0} 件）。`);
  say(`中継 ${nj.relay} の集計（数だけ。直近 ${st.days.length} 日。日は UTC）`);
  for (const d of st.days) say(`  ${new Date(d.day * 86400 * 1000).toISOString().slice(0, 10)}  投入 ${d.puts}・辞退 ${d.rejected}・一番多い宛先の割合 ${d.topShare}`);
  say(`鍵：設定 ${st.keys.config}・参加 ${st.keys.dynamic}／同意 ${st.consents}／抜けた ${st.leaves}・外した ${st.removes}（直近の日の合計）`);
  out({ ev: 'relay-stats', ok: true, relay: nj.relay, ...st });
}
async function relayStatusCmd(a: Args): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const { node: nj, card: me } = readNode(dir);
  const file = a.out ? resolve(a.out) : null;
  if (file && existsSync(file)) throw new Error(`既にあるファイルは上書きしません: ${file}`);
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const inbox = new RelayInbox(nj.relay, { identity, idlePollMs: 0 });
  const st = await readRelayStatus(readOnlyRelay(inbox), identity, nj.relay, nowSec());
  say(`中継 ${nj.relay} の、${secure(nj.name)} の箱（確かめた時刻 ${st.checkedTime}）`);
  say(`削除の記録（中継の側の記録。7 日で消える）：${st.deletions.length} 件`);
  for (const d of st.deletions) say(`  ${d.time}  ${d.reason}${d.outcome ? `（${d.outcome}）` : ''}  ${d.id}`);
  say(`今、箱に残っている封筒：${remainingText(st.remaining)}（受領確認はしていません。期限切れ・失効の封筒の掃除は中継が行います。本文は読みも書きもしません）`);
  say(SWEEP_NOTE);
  if (file) { writeFileSync(file, JSON.stringify({ v: 1, note: '読むだけの記録。封筒の本文・バイト列は含まない。', node: nj.name, ...st }, null, 2), { flag: 'wx' }); say(`書き出しました：${file}`); }
  out({ ev: 'relay-status', relay: st.relay, deletions: st.deletions.length, remaining: st.remaining.count, remaining_at_least: st.remaining.atLeast, ...(file ? { file } : {}) });
}

export function assertTlsVerification(): void {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('環境変数 NODE_TLS_REJECT_UNAUTHORIZED=0（TLS の証明書の検証を切る設定）が立っているので、起動しません。中継との通信の安全を保てません。この設定を外してから run してください');
}

export const MAX_PERSONA_BYTES = 64 * 1024;
export interface PersonaFile { text: string; name: string; sha12: string; size: number }
export function personaPathOf(dir: string, arg: string | undefined): string | null {
  if (arg !== undefined) return arg;
  const f = join(dir, 'persona.md');
  return existsSync(f) ? f : null;
}
export function loadPersona(file: string): PersonaFile {
  const f = resolve(file);
  if (!existsSync(f) || !statSync(f).isFile()) throw new Error(`--persona のファイルがありません: ${f}`);
  if (statSync(f).size > MAX_PERSONA_BYTES) throw new Error(`--persona のファイルが大きすぎます（${statSync(f).size} バイト。上限 ${MAX_PERSONA_BYTES} バイト）`);
  const buf = readFileSync(f);
  if (buf.length > MAX_PERSONA_BYTES) throw new Error(`--persona のファイルが大きすぎます（${buf.length} バイト。上限 ${MAX_PERSONA_BYTES} バイト）`);
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw new Error('--persona のファイルが UTF-8 のテキストではありません'); }
  if (text.trim() === '') throw new Error('--persona のファイルが空です');
  return { text, name: basename(f), sha12: createHash('sha256').update(buf).digest('hex').slice(0, 12), size: buf.length };
}

type KeySource = 'env' | 'os';
function keySourceOf(a: Args): KeySource {
  const v = a['api-key-from'] ?? 'env';
  if (v !== 'env' && v !== 'os') throw new Error('--api-key-from は env か os');
  return v;
}
const osKeyProvider = (dir: string) => (): string | undefined => { try { return loadApiKey(dir); } catch { return undefined; } };
const LEDGER_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const DEFAULT_LEDGER_KEY = 'unknown';
function ledgerKeyOf(a: Args): string {
  const v = a['ledger-key'];
  if (v === undefined) return DEFAULT_LEDGER_KEY;
  if (!LEDGER_KEY_RE.test(v) || /^sk-/i.test(v)) throw new Error('--ledger-key はキーの名前（英数字と _.- の 1〜64 文字）。キーの値（sk- で始まるもの）は入れません');
  return v;
}
const STORE_TEXT: Record<string, string> = { dpapi: 'Windows の DPAPI（あなたのログインで守られた暗号）', keychain: 'Mac のキーチェーン' };

async function apikeySaveCmd(a: Args): Promise<void> {
  const dir = nodeDir(a);
  readNode(dir);
  if (!osStoreAvailable()) throw new Error(`この OS（${process.platform}）には保管庫の実装がありません`);
  const replacing = hasApiKey(dir);
  const key = await readHidden(process.stdin, process.stdout, 'API キーを貼り付けて Enter を押してください（画面には出ません）：');
  const store = saveApiKey(dir, key.trim());
  say(`${replacing ? '前の保管を置き換えて、' : ''}API キーを PC の保管庫に置きました：${STORE_TEXT[store]}。値は表示しません。\n使うときは、run と startup-check に --api-key-from os を付けます。消すときは apikey-delete です。`);
  out({ ev: 'apikey-save', store, replaced: replacing });
}
function apikeyDeleteCmd(a: Args): void {
  const dir = nodeDir(a);
  const deleted = deleteApiKey(dir);
  say(deleted ? 'PC の保管庫から API キーを消しました。キーそのものを止めるには、Anthropic の Console で失効させてください。' : 'PC の保管庫に API キーはありませんでした（何も消していません）。');
  out({ ev: 'apikey-delete', deleted });
}
function apikeyStatusCmd(a: Args): void {
  const dir = nodeDir(a);
  const store = apiKeyStoreOf(dir);
  say(store ? `API キーを PC の保管庫に置いています：${STORE_TEXT[store]}（値は表示しません）。` : 'API キーを PC の保管庫に置いていません（既定：起動の窓で ANTHROPIC_API_KEY を入れる）。');
  out({ ev: 'apikey-status', stored: store !== null, store });
}

function autostartCmd(a: Args): void {
  const dir = nodeDir(a);
  const { node: nj } = readNode(dir);
  const keyFromOs = keySourceOf(a) === 'os';
  let persona: string | undefined;
  if (a.persona !== undefined) { persona = resolve(a.persona); loadPersona(persona); }
  const cliPath = fileURLToPath(import.meta.url);
  const input: AutostartInput = {
    platform: process.platform, name: nj.name, nodeDir: resolve(dir), programDir: resolve(cliPath, '..', '..'), cliPath, nodeExe: process.execPath, persona, keyFromOs, background: Boolean(a.background),
    notify: notifyOf(a), capYen: a['cap-yen'] === undefined ? undefined : capYenOf(a),
  };
  if (a['script-only']) {
    process.stdout.write(autostartInstallScript(input) + '\n');
    return;
  }
  say(autostartText(input));
  if (keyFromOs && !hasApiKey(dir)) say('\n注意：PC の保管庫に API キーがまだありません。先に apikey-save で置いてください。');
  out({ ev: 'autostart-commands', platform: process.platform, executed: false, keyFromOs, background: Boolean(a.background) });
}

async function run(a: Args): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const { node: nj, card: me } = readNode(dir);
  process.once('exit', acquireNodeLock(dir, 'run'));
  const cl = new CostLedger(join(dir, 'cost-ledger.jsonl'));
  let ledgerProblem: LedgerUnreadable | null = null;
  try { cl.open(); } catch (e) { if (!(e instanceof LedgerUnreadable)) throw e; ledgerProblem = e; }
  const keySource = keySourceOf(a);
  const keyName = ledgerKeyOf(a);
  if (keySource === 'os') loadApiKey(dir);
  const personaFile = personaPathOf(dir, a.persona);
  const persona = personaFile !== null ? loadPersona(personaFile) : null;
  let myEmail: string | null;
  if (a.email !== undefined) {
    const sv = saveMyEmail(dir, a.email, nowSec());
    myEmail = sv.email;
    if (sv.previous && sv.previous !== sv.email) say(`自分のメールアドレスを付け替えました：${secure(sv.previous)} → ${secure(sv.email)}`);
  } else myEmail = readMyEmail(dir);
  if (a.invite !== undefined) saveInvite(dir, a.invite);
  const identity = loadIdentity(dir, 'os');
  if (identity.pub.sig !== me.sig || identity.pub.enc !== me.enc) throw new Error('保管庫の鍵と peer-card.json が一致しません（別の鍵の dir です）');
  const model = a.model ?? 'sonnet';
  const fallback = (a['model-fallback'] ?? 'decline') as ModelFallback;
  if (!isModelFallback(fallback)) throw new Error('--model-fallback は decline か allow');
  const capYen = capYenOf(a);
  if (a['per-day'] !== undefined) throw new Error('--per-day は intake の命令の引数です（run は --intake-per-day）');
  if (a['intake-per-day'] !== undefined) saveIntake(dir, parseIntake(a['intake-per-day']), nowSec());
  const intakePerDay = readIntake(dir);
  const notifyArg = notifyOf(a) ?? 'on';
  const uiPort = intArg(a['ui-port'], 'ui-port', 0, 65535, defaultUiPort(isTestMode()));
  const uiPortFallback = a['ui-port'] === undefined && uiPort !== 0;
  const pumpMs = intArg(a['pump-ms'], 'pump-ms', 500, 60000, 2000);
  const healthMs = intArg(a['health-check-ms'], 'health-check-ms', 1000, 86400000, 30 * 60 * 1000);
  const idlePollMs = intArg(a['relay-idle-poll-ms'], 'relay-idle-poll-ms', 0, 600000, 20000);
  const idleMaxPollMs = intArg(a['relay-idle-max-poll-ms'], 'relay-idle-max-poll-ms', 0, 600000, 120000);

  const clock = new SystemClock();
  const log = new EventLog({ file: join(dir, 'log.jsonl') });
  log.checkWritable();
  const ledger = new Ledger({ autoVerify: false });
  const state = new StateStore(join(dir, 'state.sqlite'));
  const seen = new SeenStore(join(dir, 'seen.sqlite'));
  const gate = new ApprovalGate(nj.name, log, state, { auto: true });
  const relayOpts = { idlePollMs, idleMaxPollMs };
  const directory = new HttpDirectory({}, { origins: [nj.relay], options: relayOpts });
  let inviteTried: string | null = null;
  const inbox = new RelayInbox(nj.relay, { ...relayOpts, identity, invite: {
    read: () => (inviteTried = readInvite(dir)),
    done: () => { if (!clearInvite(dir)) say(`注意：使い終わった招待コードのファイルを消せませんでした（${inviteFile(dir)}）。手で消してください。`); },
  } });
  const emailDir = directoryOf(inbox);
  const answerer = new ClaudeAnswerer({ ledger: cl, guard: new BudgetGuard(cl, clock, log, { totalCapYen: capYen }, liveIntake(dir, intakePerDay)), clock, log, nodeName: nj.name, keyName, stateDir: dir, model, modelFallback: fallback, answererRoot: a['answerer-root'] ?? shortAnswererRoot(nj.name), ...(persona ? { personaText: persona.text } : {}), ...(keySource === 'os' ? { keyProvider: osKeyProvider(dir) } : {}) });
  const renga = new RengaBook(RengaBook.file(dir), { log, node: nj.name });
  readReach(dir);
  const peerNode = new PeerNode({ name: nj.name, identity, ledger, inbox, directory, seen, gate, answerer, log, state, onAccepted: (x) => renga.onAccepted(x, identity.pub.sig, nowSec()),
    reach: { settings: () => { try { return readReach(dir); } catch { return { relay: false, accept: false }; } }, book: new ReachBook(ReachBook.file(dir)) } });
  (await import('./place.ts')).attachPlaces(peerNode, dir);
  log.emit('persona', nj.name, persona ? { source: 'file', sha12: persona.sha12, size: persona.size } : { source: 'synthetic' });

  let lastSkipped = '';
  const syncPeers = (): void => {
    const r = syncAllowed(ledger, dir, { selfSig: identity.pub.sig, relay: nj.relay, nowSec: nowSec() });
    if (r.added.length + r.revoked.length + r.restored.length > 0) peerNode.wake();
    const sk = JSON.stringify(r.skipped);
    const skipChanged = sk !== lastSkipped && r.skipped.length > 0;
    lastSkipped = sk;
    if (skipChanged) say(`注意：許可の一覧（peers.json）の記録 ${r.skipped.length} 件を読めないので、飛ばしました（${r.skipped.map((s) => `${secure(s.email.slice(0, 80))}：${s.code}`).join('、')}）。その相手とはやり取りしません。allow で許可し直すか、revoke で取り消してください。`);
    try {
      for (const e of r.added) log.emit('peer.allowed', nj.name, { peer: (ledger.list().find((x) => x.label === e)?.sig ?? '').slice(0, 8) });
      for (const e of r.revoked) log.emit('peer.revoked', nj.name, { peer: (ledger.list().find((x) => x.label === e)?.sig ?? '').slice(0, 8) });
      if (skipChanged) log.emit('peer.skipped', nj.name, { n: r.skipped.length, codes: [...new Set(r.skipped.map((s) => s.code))].join(',').slice(0, 100) });
    } catch { /* 記録に書けなくても、許可・取り消しは台帳に効いている（窓には出した） */ }
  };
  syncPeers();
  const consent = new ConsentSync(dir, emailDir, { selfSig: identity.pub.sig, selfEmail: () => myEmail, relay: nj.relay, nowSec });
  const consentTick = async (): Promise<void> => {
    const t = await consent.tick();
    if (t.resolved.length > 0) { syncPeers(); for (const e of t.resolved) say(`相手もあなたを許可しました：${secure(e)}。やり取りを始めます。`); }
    if (t.resolved.length + t.withdrawn.length > 0) { try { log.emit('consent.sync', nj.name, { resolved: t.resolved.length, withdrawn: t.withdrawn.length }); } catch { /* 窓には出した */ } }
  };

  const timers: NodeJS.Timeout[] = [];
  const guarded = (where: string, f: () => unknown | Promise<unknown>) => {
    let busy = false;
    return () => { if (busy) return; busy = true; Promise.resolve().then(f).catch((e) => { try { peerNode.reportError(where, e); } catch { /* 握る */ } }).finally(() => { busy = false; }); };
  };
  const leftover = existsSync(draftsDir(dir)) ? readdirSync(draftsDir(dir)).filter((x) => x.endsWith(TAKING_EXT)).length : 0;
  if (leftover > 0) say(`注意：前に取った依頼のファイルが ${leftover} 件残っています（${draftsDir(dir)} の *${TAKING_EXT}。消せなかったか、送る列に入れる途中で run が止まったもの）。自動では送りません。送ったかどうかを画面の「送った記録」で確かめ、要らなければ消してください（送るなら draft で置き直します）。`);
  const takeDraftsNow = (): void => { takeDrafts(dir, peerNode, { renga, say, out, report: (w, e) => peerNode.reportError(w, e) }); };
  takeDraftsNow();

  const regShow = (s: RegStatus): void => {
    say(`名簿：${REG_TEXT[s.state]}${s.code ? `（${s.code}）` : ''}${s.email ? `：${secure(s.email)}` : ''}`);
    out({ ev: 'email', email: s.email, state: s.state, code: s.code, tries: s.tries });
    try { log.emit('email.register', nj.name, { state: s.state, code: s.code ?? '', tries: s.tries }); } catch { /* 窓には出した */ }
  };
  let upgradeNotice: string | null = null;
  let healthNotice: string | null = null;
  let started = false;
  const registrar = new EmailRegistrar(emailDir, myEmail, { onChange: (s) => { if (started) regShow(s); } });
  const first = await Promise.race([registrar.start(), new Promise<null>((r) => { const t = setTimeout(() => r(null), 15000); t.unref(); })]);
  started = true;
  const reg = first ?? registrar.status();
  if (reg.state === 'taken' || reg.state === 'invite' || reg.state === 'failed' || reg.state === 'none') regShow(reg);
  if (reg.code === 'R_VERSION') { upgradeNotice = upgradeText(); say(`注意：${upgradeNotice}`); }
  else { try { log.emit('email.register', nj.name, { state: reg.state, code: reg.code ?? '', tries: reg.tries }); } catch { /* 記録に書けなくても run は止めない */ } }

  const personaView = persona ? { kind: 'file' as const, name: persona.name, sha12: persona.sha12 } : { kind: 'synthetic' as const };
  const ledgerProblems = (): string[] => {
    const p: string[] = [...(upgradeNotice ? [upgradeNotice] : []), ...(healthNotice ? [healthNotice] : [])];
    const st = registrar.status();
    if (st.state === 'taken' || st.state === 'invite' || st.state === 'none') p.push(REG_TEXT[st.state]);
    if (cl.unwritable) return [...p, cl.unwritable.message];
    try { cl.strictRows(); return p; } catch (e) { return [...p, e instanceof LedgerUnreadable ? e.message : '費用の台帳を確かめられませんでした。窓の表示を確かめてください。']; }
  };
  const r = await startResident({
    node: peerNode, gate, renga: makeRengaUi(peerNode, renga), port: uiPort, portFallback: uiPortFallback, pumpMs, onError: (where, e) => { const h = upgradeHint(e); if (h && !upgradeNotice) { upgradeNotice = h; say(`注意：${h}`); try { log.emit('upgrade.hint', nj.name, { where }); } catch { /* 窓には出した */ } } }, recordFile: join(dir, 'approvals.jsonl'), heartbeatFile: join(dir, 'heartbeat.json'), problems: ledgerProblems,
    ui: {
      persona: personaView,
      me: () => { const st = registrar.status(); return { email: st.email, state: st.state, code: st.code }; },
      peers: () => allowedList(dir),
      allow: async (e) => { const x = await allowEmail(dir, e, emailDir, { selfSig: identity.pub.sig, selfEmail: myEmail, relay: nj.relay, nowSec: nowSec() }); if (x.ok) syncPeers(); return x; },
      revoke: (e) => { const x = revokeEmail(dir, e, nowSec()); if (x.ok) syncPeers(); return x; },
      places: (nonce) => renderPlacesPage(dir, identity.pub.sig.slice(0, 16), nowSec(), nonce),
      useful: (id) => markUseful(dir, id, { via: 'ui', now: nowSec(), log, node: nj.name, state }),
      usefulIds: () => state.loadUseful().map((u) => u.taskId),
      opened: (page, task) => { log.emit('ui.opened', nj.name, { page, task }); },
    },
  });
  say(persona ? `回答係の写し：指定のファイル（sha256 ${persona.sha12}、${persona.size} バイト）` : '注意：回答係の写しは試験用の合成です（本人の写しは未指定。--persona <ファイル> で指定します）。');
  say(`${versionText()}`);
  const health = watchRelayHealth(nj.relay, (c) => {
    if (c.state === 'upgrade') {
      healthNotice = upgradeText(); say(`注意：${healthNotice}`);
      try { log.emit('upgrade.hint', nj.name, { where: 'health', why: c.reasons.join(',').slice(0, 200) }); } catch { /* 窓には出した */ }
    } else { healthNotice = null; try { log.emit('upgrade.cleared', nj.name, { where: 'health' }); } catch { /* 握る */ } }
  }, { intervalMs: healthMs });
  if (r.ui.fellBack !== null) say(`注意：画面の番号 ${r.ui.fellBack} は他で使われているので、空いている番号 ${r.ui.port} で開きました（相手への知らせの URL の番号が変わります。他の run が動いていないか確かめてください）。`);
  say(`画面：${r.url}  （この PC の中だけで開きます。ログインはありません。送る依頼も回答係の答えも、人の承認なしで送ります）`);
  const notifier = new Notifier({
    baseUrl: r.url, log, node: nj.name, enabled: notifyArg === 'on',
    peerLabel: (kind, task) => {
      const row = kind === 'answer' ? peerNode.receivedAnswers().find((x) => x.taskId.startsWith(task)) : peerNode.receivedRequests().find((x) => x.taskId.startsWith(task));
      return row ? allowedList(dir).find((p) => p.sig === row.peer)?.email : undefined;
    },
  });
  notifier.attach(log);
  say(notifyArg === 'on' ? '通知：オン（届いたとき・自分の AI が答えを送ったときに、この PC の通知を出します。外へは送りません。止めるには --notify off）' : '通知：オフ');
  timers.push(setInterval(guarded('syncPeers', syncPeers), 1000));
  timers.push(setInterval(guarded('consent', consentTick), 1000));
  timers.push(setInterval(guarded('drafts', takeDraftsNow), 1000));
  timers.push(setInterval(guarded('invite', async () => { if (registrar.status().state !== 'invite') return; const c = readInvite(dir); if (c !== null && c !== inviteTried) await registrar.retryNow(); }), 2000));
  timers.push(setInterval(guarded('place', () => placeTick(peerNode, dir, peerNode.nowSec(), { book: renga })), 5000));
  for (const t of timers) t.unref();
  if (keySource === 'os') say(`回答係の API キー：PC の保管庫（${STORE_TEXT[apiKeyStoreOf(dir) ?? ''] ?? '?'}）から、回答係を起動するたびに取り出します（値は表示しません）。`);
  else if (!envKeyProvider()) say('注意：回答係の API キー（環境変数 ANTHROPIC_API_KEY）が見つかりません。依頼が届いても回答案を作れず、画面の「辞退した件・回答できなかった件」に出ます。');
  const ledgerNotice = (e: LedgerUnreadable): string => `注意：${e.message}\nこの run は動いていますが、届いた依頼には答えず、画面の「辞退した件・回答できなかった件」に理由つきで出します（返事は送りません）。${e.why === 'ledger_unwritable' ? 'run を止めて起動し直すまで、この状態が続きます。' : '台帳が読めるようになると、その後に届いた依頼から答えます。'}`;
  const ledgerShow = (e: LedgerUnreadable): void => { say(ledgerNotice(e)); try { log.emit('ledger.unreadable', nj.name, { reason: e.why }); } catch { /* 窓には出した */ } };
  if (ledgerProblem) ledgerShow(ledgerProblem);
  cl.onUnwritable = ledgerShow;
  const logNotice = (e: LogUnwritable): string => `注意：${e.message}\nこの run は動いていますが、届いた依頼には答えず、画面の「辞退した件・回答できなかった件」に理由つきで出します（返事は送りません）。自分から出す依頼と回答案も送りません。run を止めて起動し直すまで、この状態が続きます。`;
  if (log.unwritable) say(logNotice(log.unwritable));
  log.onUnwritable = (e) => say(logNotice(e));

  const allowedN = (): number => allowedList(dir).filter((p) => p.allowed).length;
  out({ ev: 'ready', name: nj.name, id: identity.pub.sig.slice(0, 8), relay: nj.relay, ui: r.url, ...(r.ui.fellBack !== null ? { uiPortFallbackFrom: r.ui.fellBack } : {}), approval: 'auto', version: versionLabel(), builtAt: releaseVersion().builtAt, intakePerDay, email: reg.email, emailStatus: reg.state, ...(reg.code ? { emailCode: reg.code } : {}), allowed: allowedN(), ledger: ledgerProblem ? ledgerProblem.why : 'ok', log: log.unwritable ? 'log_unwritable' : 'ok', model, modelFallback: fallback, dir, persona: persona ? { source: 'file', sha12: persona.sha12, size: persona.size } : { source: 'synthetic' } });
  const stop = (): void => {
    out({ ev: 'done', name: nj.name, signal: true });
    registrar.stop(); health.stop();
    for (const t of timers) clearInterval(t);
    void r.stop().finally(() => { state.close(); seen.close(); process.exit(0); });
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

async function startupCheckCmd(a: Args): Promise<void> {
  assertTlsVerification();
  const dir = nodeDir(a);
  const { node: nj } = readNode(dir);
  process.once('exit', acquireNodeLock(dir, 'startup-check'));
  const capYen = intArg(a['cap-yen'], 'cap-yen', MIN_CHECK_CAP_YEN, 1000, DEFAULT_CHECK_CAP_YEN, MIN_CHECK_CAP_WHY);
  const totalCapYen = intArg(a['total-cap-yen'], 'total-cap-yen', 100, 100000, DEFAULT_CAP_YEN);
  const keyName = ledgerKeyOf(a);
  const keySource = keySourceOf(a);
  if (keySource === 'os') loadApiKey(dir);
  const log = new EventLog({ file: join(dir, 'log.jsonl') });
  const lu = log.checkWritable();
  if (lu) throw new Error(`${lu.message}起動の点検は、AI を呼ぶ前に止めました。`);
  const r = await runStartupCheck({
    dir, nodeName: nj.name, keyName, relay: nj.relay, capYen, totalCapYen, log,
    ...(keySource === 'os' ? { keyProvider: osKeyProvider(dir) } : {}),
    ...(a['answerer-root'] ? { checkBase: resolve(a['answerer-root']) } : {}),
    onStart: () => say(`起動の点検を始めます。回答係（AI）を3回呼びます（あなたの API キーを使います。この点検で使う額の上限は ${capYen} 円。総額の上限 ${totalCapYen} 円までの残りも数えます。AI は1回の途中では渡した額で止まらないので、1回の答えの長さに上限を設け、1回で使いうる最も大きな額（ふだんは約12円）を前もって数え、二つの上限までの残りの小さい方がその額より少なければ呼びません。この数え方は単価などの前提に基づくので、前提がずれると上限をわずかに超えることがあります）。数分かかることがあります。`),
  });
  const file = join(dir, `startup-check-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  writeFileSync(file, sendText(r));
  say(screenText(r, file));
  out({ ev: 'startup-check', passed: passed(r), decoys: r.decoys.ok, tools: r.tools.ok, positive: r.positive.ok, shape: r.shape.ok, release_state: r.release.state, release_sha256: r.release.sha256, clock_skew_sec: r.clock.skewSec, spawns: r.spawns, cleaned: r.cleaned, file });
  if (!passed(r)) process.exitCode = 2;
}

export interface StatusOpts { now?: () => Date; alive?: (pid: number) => boolean; bootTimeMs?: () => number }
const PUMP_WINDOW_SEC = 30 * 60;
export function statusJson(dir: string, o: StatusOpts = {}): Record<string, unknown> {
  const now = (o.now?.() ?? new Date());
  const nowS = Math.floor(now.getTime() / 1000);
  const iso = (s: number): string => new Date(s * 1000).toISOString();
  const tryJson = (f: string): any => { try { return readJson(join(dir, f)); } catch { return null; } };
  const nj = tryJson('node.json'), card = tryJson('peer-card.json');
  const log = readJsonl(join(dir, 'log.jsonl')) as { t?: number; ev?: string; [k: string]: unknown }[];
  let lock: { pid: number; startedAt: string; cmd: string } | null = null;
  try { const h = parseHolder(readFileSync(join(dir, LOCK_FILE), 'utf8')); if (h) lock = { pid: h.pid, startedAt: h.startedAt, cmd: h.cmd }; } catch { /* 無い・読めない：null */ }
  const running = lock !== null && (o.alive ?? pidAlive)(lock.pid) && !startedBeforeBoot(lock.startedAt, (o.bootTimeMs ?? systemBootMs)());
  let emailSet = false; try { emailSet = readMyEmail(dir) !== null; } catch { emailSet = false; }
  const reg = [...log].reverse().find((e) => e.ev === 'email.register');
  let active = 0, revoked = 0;
  try { for (const p of loadPeers(dir)) if (p.source === 'email') { if (p.revoked) revoked++; else active++; } } catch { /* 読めなければ 0 */ }
  const ans = [...log].reverse().find((e) => e.ev === 'answer.stored');
  let lastRoundTrip: Record<string, unknown> | null = null;
  if (ans) {
    const snd = log.find((e) => e.ev === 'send' && e.id === ans.request);
    lastRoundTrip = { request: String(ans.request ?? ''), sentAt: snd && typeof snd.t === 'number' ? iso(snd.t) : null, answeredAt: typeof ans.t === 'number' ? iso(ans.t) : null, ok: true };
  }
  const last = new Map<string, string>(), firstAt = new Map<string, number>();
  for (const e of log) if (e.ev === 'task.state' && typeof e.task === 'string' && typeof e.state === 'string') { last.set(e.task, e.state); if (!firstAt.has(`${e.task}:${e.state}`) && typeof e.t === 'number') firstAt.set(`${e.task}:${e.state}`, e.t); }
  const tasks: Record<string, number> = { submitted: 0, completed: 0, expired: 0, failed: 0, canceled: 0, rejected: 0 };
  let oldestSubmitted: number | null = null;
  for (const [id, st] of last) {
    tasks[st] = (tasks[st] ?? 0) + 1;
    const at = firstAt.get(`${id}:submitted`);
    if (st === 'submitted' && at !== undefined && (oldestSubmitted === null || at < oldestSubmitted)) oldestSubmitted = at;
  }
  const pump = log.filter((e) => e.ev === 'error' && e.where === 'pump' && typeof e.t === 'number');
  const lp = pump.reduce<(typeof pump)[number] | undefined>((m, e) => (m === undefined || (e.t as number) >= (m.t as number) ? e : m), undefined);
  let from = 0; log.forEach((e, i) => { if (e.ev === 'node.start') from = i; });
  const held = new Set<string>();
  for (const e of log.slice(from)) { if (e.ev === 'recv.held') held.add(String(e.id)); else if (e.ev === 'recv.held_dropped') held.delete(String(e.id)); }
  const lastEv = [...log].reverse().find((e) => typeof e.t === 'number');
  return {
    v: 1, at: now.toISOString(),
    version: { label: versionLabel(), builtAt: releaseVersion().builtAt, source: releaseVersion().source },
    upgradeNeeded: (() => { const u = [...log].reverse().find((e) => e.ev === 'upgrade.hint' || e.ev === 'upgrade.cleared'); return u ? u.ev === 'upgrade.hint' : false; })(),
    node: { name: typeof nj?.name === 'string' ? nj.name : null, id: typeof card?.sig === 'string' ? card.sig.slice(0, 8) : null },
    email: { set: emailSet, registration: reg ? String(reg.state ?? '') : null },
    running, lock,
    allowed: { active, revoked },
    lastRoundTrip, tasks, oldestSubmittedAt: oldestSubmitted === null ? null : iso(oldestSubmitted),
    pumpErrors: { last: lp ? { code: String(lp.code ?? ''), at: iso(lp.t as number) } : null, recentCount: pump.filter((e) => nowS - (e.t as number) <= PUMP_WINDOW_SEC).length },
    held: held.size,
    receivedFind: log.filter((e) => e.ev === 'thanks.stored' && e.find === 1).length,
    declines: { received: log.filter((e) => e.ev === 'request.declined').length, sent: log.filter((e) => e.ev === 'decline.queued').length },
    logLastAt: lastEv ? iso(lastEv.t as number) : null,
    ux: uxMetrics(log, { now: nowS }),
    heartbeat: (() => { const h = tryJson('heartbeat.json'); return h && typeof h.at === 'string' ? { at: h.at, pumpOkAt: typeof h.pumpOkAt === 'string' ? h.pumpOkAt : null } : null; })(),
  };
}
function statusCmd(a: Args & { json?: string }): void {
  const dir = nodeDir(a);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) { console.error(`peernet: ノードのフォルダが読めません：${dir}`); process.exitCode = 2; return; }
  console.log(JSON.stringify(statusJson(dir)));
}

const USAGE = '使い方: node src/cli.ts init --name N --relay URL（必須。' + RELAY_ORIGINS.join(' か ') + '） [--dir D] [--email 自分のメールアドレス] [--invite 招待コード] | run --dir D [--email 自分のメールアドレス（2回目からは省略可）] [--invite 招待コード（招待制の中継に初めて参加するときだけ。登録できたら消える）] [--model M] [--cap-yen 1000] [--intake-per-day 10（1日に受ける依頼の件数。0〜100。保存され、2回目からは省略可）] [--model-fallback decline|allow] [--ui-port N（画面の番号。既定 62926。渡さなければ、使われているとき空いている番号にする。渡したときはその番号だけ）] [--notify on|off（届いたときの OS の通知。既定 on。この PC の中だけで、外へは何も送らない。押すと画面が開く）] [--persona F（才覚と知識の写し。UTF-8・64KiB まで。無ければ試験用の合成）] [--api-key-from env|os（既定 env。os は apikey-save で置いたキー）] [--ledger-key NAME（台帳に書くキーの名前。値ではない。既定 unknown）] | allow <相手のメールアドレス> --dir D | revoke <相手のメールアドレス> --dir D | leave --dir D（中継の名簿から抜ける。run を止めてから。この PC の許可も全部取り消す） | remove <メールアドレス> --dir D（運営の鍵のノードだけ。そのアドレスの持ち主を名簿から外す） | invite-code create [--uses 1] [--days 14] | invite-code list | invite-code revoke <ID>（どれも --dir D。運営の鍵のノードだけ。招待制の中継に新しく参加する人へ渡す招待コード） | invite-code use <招待コード> --dir D（受け取った招待コードを置く。動いている run にも数秒で効く） | peers --dir D | pass --dir D --answer 届いた答えの件の ID --to メールアドレス [--text 添える言葉] [--hours H]（届いた答えを、許可した別の相手に回す＝連歌） | reach --dir D [--relay on|off（届いた依頼を許可した仲間へ回す）] [--accept on|off（仲間が回してきた依頼を受ける）]（縁の縁の設定。既定は両方 on。無ければ今の値を出す） | intake --dir D [--per-day N（1日に受ける依頼の件数。0〜100、既定 10、0 は受けない。無ければ今の値を出す）] | draft --dir D --to メールアドレス[,メールアドレス…（2人以上なら評議。--to を何度でもよい）] --kind card|review|ask|experience|introduce [--hours H（既定 ' + DEFAULT_REQUEST_HOURS + '）] [review：--title T --artifact-file F --focus "a|b"] [ask（自由な文）：--title 件名 --body-file 本文のファイル [--focus "求めること1|求めること2"]] [experience（経験の照会）：--body-file 状況と問いのファイル [--reach 2（縁の縁まで回す）]] [introduce（縁結び）：--body-file 求める才覚のファイル（自分のアドレスが、紹介を受けた人に渡る）] | introduce-accept --dir D --request 届いた縁結びの依頼の ID（紹介を受ける：依頼した人を許可し、自分のアドレスを回してきた仲間へ送る） | mcp --dir D（MCP の窓口。標準入出力で JSON-RPC。自分の AI から依頼・祝い・読む・「役に立った」を使う。下書きを置くだけ。claude mcp add で登録する） | council --dir D [--bundle ID]（評議の束ごとに、答え・辞退・まだ、を並べて読む。読むだけ） | thanks --dir D --to <相手のメールアドレス> [--for <届いた答えの件の ID>] --text <短い言葉（' + MAX_THANKS_CHARS + '文字まで）>（祝いを送る。回答係は使わない） | find --dir D --to メールアドレス --text 本文 [--text-file F] [--source 出典] [--title 見出し] | export --dir D --out F | status --dir D [--name N] --json（ノードの状態を JSON で出す。ファイルを読むだけ。本文・相手のアドレスは出さない。終了コード 2＝フォルダが読めない） | relay-status --dir D [--out F]（中継の箱の削除の記録と残りの件数を読むだけ。受領確認はしない） | relay-stats --dir D [--purge（前の版へ戻す前に、集計を空にする）]（中継の集計の口を読む。運営の鍵のノードだけ。数だけ） | startup-check --dir D [--cap-yen 50] [--total-cap-yen 1000] [--api-key-from env|os] [--ledger-key NAME]（起動の点検。診断用。回答係を3回呼ぶ） | apikey-save --dir D（API キーを PC の保管庫に置く。画面から打つときだけ） | apikey-delete --dir D | apikey-status --dir D | autostart-commands --dir D [--persona F] [--api-key-from os] [--script-only（--background と一緒に。入れる台本が動かす台本だけを出す）] [--background（窓を出さず、ログインのときと10分ごとに起動する。--api-key-from os が要る）]（常駐の自動起動の登録と解除のコマンドを表示するだけ）';

export async function main(argv: string[]): Promise<void> {
  const cmd = argv[0];
  if (cmd === 'mcp') return (await import('./mcp.ts')).mcpMain(argv.slice(1));
  if (cmd === 'place') return (await import('./place-cli.ts')).placeMain(argv.slice(1));
  if ((ABOLISHED as readonly string[]).includes(cmd)) throw new Abolished(cmd);
  const { values, positionals } = parseArgs({ args: argv.slice(1), options: OPTIONS, strict: true, allowPositionals: true });
  const a = { ...values, to: Array.isArray(values.to) ? values.to.join(',') : undefined } as Args;
  if (positionals.length > 0 && cmd !== 'allow' && cmd !== 'revoke' && cmd !== 'remove' && cmd !== 'round' && cmd !== 'invite-code') throw new Error(`余分な引数があります: ${secure(positionals.join(' ').slice(0, 80))}\n${USAGE}`);
  switch (cmd) {
    case 'init': return init(a);
    case 'allow': return allowCmd(a, positionals);
    case 'revoke': return revokeCmd(a, positionals);
    case 'peers': return peersCmd(a);
    case 'leave': return leaveCmd(a);
    case 'remove': return removeCmd(a, positionals);
    case 'invite-code': return inviteCodeCmd(a, positionals);
    case 'intake': return intakeCmd(a);
    case 'reach': return reachCmd(a);
    case 'introduce-accept': return introduceAcceptCmd(a);
    case 'draft': return draftCmd(a);
    case 'thanks': return thanksCmd(a);
    case 'find': return findCmd(a);
    case 'pass': return passCmd(a);
    case 'export': return exportCmd(a);
    case 'council': return councilCmd(a);
    case 'round': return roundCmd(a, positionals, nodeDir);
    case 'status': return statusCmd(a);
    case 'relay-status': return relayStatusCmd(a);
    case 'relay-stats': return relayStatsCmd(a);
    case 'run': return run(a);
    case 'startup-check': return startupCheckCmd(a);
    case 'apikey-save': return apikeySaveCmd(a);
    case 'apikey-delete': return apikeyDeleteCmd(a);
    case 'apikey-status': return apikeyStatusCmd(a);
    case 'autostart-commands': return autostartCmd(a);
    default: throw new Error(USAGE);
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (e) {
    const code = e instanceof PeerError || e instanceof AllowError ? ` [${(e as PeerError).code}]` : '';
    console.error(`peernet:${code} ${(e as Error).message}`);
    process.exit(64);
  }
}
