import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { NodeUi, type RequestInput, type RequestResult, type UiOptions } from './ui/server.ts';
import type { ApprovalGate } from './approval.ts';
import type { PeerNode } from './node.ts';
import type { Json } from './canon.ts';
import { normalizeEmail } from './email-directory.ts';
import { makeCardRequest } from './card.ts';
import { thanksByEmail, findByEmail, introduceAcceptByEmail } from './thanks.ts';
import { MAX_ARTIFACT_CHARS, makeReviewRequest } from './review.ts';
import { makeAskRequest, MAX_ASK_BODY_CHARS } from './ask.ts';
import { makeExperienceRequest, MAX_EXPERIENCE_CHARS } from './experience.ts';
import { makeIntroduceRequest, MAX_INTRODUCE_CHARS } from './introduce.ts';
import type { RengaUi } from './renga.ts';
import { MAX_COUNCIL, MIN_COUNCIL, newBundleId, splitRecipients } from './council.ts';

export const MAX_REQUEST_TTL_SEC = 72 * 3600;
export const DEFAULT_REQUEST_HOURS = 72;

export interface ResidentOptions {
  node: PeerNode;
  gate: ApprovalGate;
  port?: number;
  portFallback?: boolean;
  syncMs?: number;
  retryMs?: number;
  sendMs?: number;
  pumpMs?: number | null;
  recordFile?: string;
  onError?: (where: string, e: unknown) => void;
  heartbeatFile?: string;
  heartbeatMs?: number;
  renga?: RengaUi;
  problems?: () => string[];
  ui?: Partial<Pick<UiOptions, 'cap' | 'nowMs' | 'nowSec' | 'onEvent' | 'forwardPorts' | 'persona' | 'me' | 'peers' | 'allow' | 'revoke' | 'useful' | 'usefulIds' | 'opened'>>;
}
export interface Resident {
  ui: NodeUi;
  url: string;
  stop(): Promise<void>;
}

export const PENDING_REQUEST_TEXT = 'その相手は、あなたの許可を受け取り、相手の許可を待っています（相手があなたを許可すると、送れるようになります）';
export function requestByEmail(node: PeerNode, r: RequestInput, o: { pendingOf?: (email: string) => boolean; myEmail?: () => string | null } = {}): RequestResult {
  const stopped = node.outgoingStopped(true);
  if (stopped) return { ok: false, code: 'UI_OUTGOING_STOPPED', why: stopped };
  const tos = splitRecipients(r.to);
  if (tos.length === 0) return { ok: false, code: 'A_BAD_EMAIL', why: 'メールアドレスの形が違います' };
  if (tos.length > MAX_COUNCIL) return { ok: false, code: 'UI_COUNCIL_TOO_MANY', why: `評議の宛先は ${MAX_COUNCIL} 人まで` };
  const entries = [];
  for (const raw of tos) {
    const to = normalizeEmail(raw);
    if (!to) return { ok: false, code: 'A_BAD_EMAIL', why: 'メールアドレスの形が違います' };
    const e = node.ledger.list().find((x) => x.label === to && !x.revoked && x.verified);
    if (!e) {
      let pending = false;
      try { pending = o.pendingOf?.(to) === true; } catch { pending = false; }
      return { ok: false, code: 'A_NOT_ALLOWED', why: pending ? PENDING_REQUEST_TEXT : 'その相手は許可していません（先に許可してください）' };
    }
    entries.push(e);
  }
  if (new Set(entries.map((e) => e.sig)).size !== entries.length) return { ok: false, code: 'A_BAD_EMAIL', why: '同じ宛先が重なっています' };
  const hours = r.hours ?? DEFAULT_REQUEST_HOURS;
  if (!Number.isInteger(hours) || hours < 1 || hours * 3600 > MAX_REQUEST_TTL_SEC) return { ok: false, code: 'UI_BAD_HOURS', why: `寿命は 1〜${MAX_REQUEST_TTL_SEC / 3600} 時間` };
  let payload: { [k: string]: Json };
  if (r.kind === 'card') payload = makeCardRequest();
  else if (r.kind === 'review') {
    const focus = (r.focus ?? []).map((x) => String(x).trim()).filter(Boolean);
    if (!r.title || !r.artifact || focus.length === 0) return { ok: false, code: 'UI_BAD_REQUEST', why: 'review には題・文書・見てほしい点が要ります' };
    try { payload = makeReviewRequest({ title: r.title, artifact: r.artifact.slice(0, MAX_ARTIFACT_CHARS + 1), focus }); }
    catch (err) { return { ok: false, code: 'UI_BAD_REQUEST', why: String((err as Error).message).slice(0, 200) }; }
  } else if (r.kind === 'ask') {
    const focus = (r.focus ?? []).map((x) => String(x).trim()).filter(Boolean);
    if (!r.title || !r.body) return { ok: false, code: 'UI_BAD_REQUEST', why: 'ask には件名と本文が要ります' };
    try { payload = makeAskRequest({ title: r.title, body: r.body.slice(0, MAX_ASK_BODY_CHARS + 1), focus }); }
    catch (err) { return { ok: false, code: 'UI_BAD_REQUEST', why: String((err as Error).message).slice(0, 200) }; }
  } else if (r.kind === 'experience') {
    if (!r.body) return { ok: false, code: 'UI_BAD_REQUEST', why: '経験の照会には、状況と問いの本文が要ります' };
    try { payload = makeExperienceRequest({ text: r.body.slice(0, MAX_EXPERIENCE_CHARS + 1), reach: r.reach === true }); }
    catch { return { ok: false, code: 'UI_BAD_REQUEST', why: `本文は空でない ${MAX_EXPERIENCE_CHARS} 文字まで` }; }
  } else if (r.kind === 'introduce') {
    let mine: string | null = null; try { mine = o.myEmail?.() ?? null; } catch { mine = null; }
    if (!r.body) return { ok: false, code: 'UI_BAD_REQUEST', why: '縁結びには、求める才覚の本文が要ります' };
    if (!mine) return { ok: false, code: 'UI_BAD_REQUEST', why: '縁結びには、自分のメールアドレス（run --email）が要ります' };
    try { payload = makeIntroduceRequest({ text: r.body.slice(0, MAX_INTRODUCE_CHARS + 1), email: mine }); }
    catch { return { ok: false, code: 'UI_BAD_REQUEST', why: `本文は空でない ${MAX_INTRODUCE_CHARS} 文字まで` }; }
  } else return { ok: false, code: 'UI_BAD_KIND', why: '種類は card・review・ask・experience・introduce のどれか' };
  if (r.reach === true && r.kind !== 'experience' && r.kind !== 'introduce') return { ok: false, code: 'UI_BAD_REQUEST', why: '縁の縁まで回せるのは、経験の照会（と縁結び）だけです' };
  if (entries.length === 1) {
    try { return { ok: true, id: node.draftRequest(entries[0].sig, payload, hours * 3600) }; }
    catch (err) { return { ok: false, code: String((err as { code?: string }).code ?? 'error').slice(0, 40) }; }
  }
  const bundle = newBundleId();
  const ids: string[] = []; let firstErr = 'error';
  for (const e of entries) {
    try { ids.push(node.draftRequest(e.sig, { ...payload, bundle }, hours * 3600)); }
    catch (err) { firstErr = String((err as { code?: string }).code ?? 'error').slice(0, 40); }
  }
  if (ids.length < MIN_COUNCIL) return { ok: false, code: ids.length === 0 ? firstErr : 'UI_COUNCIL_PARTIAL', why: '評議の依頼を2人以上へ出せませんでした' };
  return { ok: true, id: ids[0], bundle, ids };
}

export async function startResident(o: ResidentOptions): Promise<Resident> {
  const { node, gate } = o;
  const persist = (rec: Record<string, string | number>): void => {
    if (!o.recordFile) return;
    try { appendFileSync(o.recordFile, JSON.stringify({ t: Date.now(), ...rec }) + '\n'); } catch (e) { node.reportError('record', e); }
  };
  const ui = new NodeUi({
    list: () => gate.list(),
    labelOf: (s) => node.ledger.get(s)?.label || `${s.slice(0, 8)}…`,
    declines: () => node.declined(),
    answers: () => node.receivedAnswers(),
    requests: () => node.receivedRequests(),
    sendWait: (id) => node.sendWait(id),
    outcome: (id) => node.sendOutcome(id),
    request: (r) => requestByEmail(node, r, { pendingOf: (e) => (o.ui?.peers?.() ?? []).some((p) => p.email === e && p.pending === true), myEmail: () => o.ui?.me?.()?.email ?? null }),
    thanks: (r) => thanksByEmail(node, r),
    find: (r) => findByEmail(node, r),
    receivedThanks: () => node.receivedThanks(),
    appends: (taskId) => node.receivedAppends(taskId),
    introduces: () => node.receivedThanks().flatMap((t) => { if (t.type !== 'saikaku.introduce.accept') return []; try { const p = JSON.parse(t.text); return typeof p.email === 'string' ? [{ email: p.email, at: t.at, peer: t.peer }] : []; } catch { return []; } }),
    introduceAccept: async (id) => {
      const rq = node.receivedRequest(id);
      if (!rq) return { ok: false, code: 'UI_NOT_FOUND', why: 'その依頼はありません' };
      let p: { type?: unknown; email?: unknown } = {}; try { p = JSON.parse(rq.payload); } catch { p = {}; }
      if (p.type !== 'saikaku.introduce.request' || typeof p.email !== 'string') return { ok: false, code: 'UI_BAD_REQUEST', why: '縁結びの依頼ではありません' };
      const mine = o.ui?.me?.()?.email ?? null;
      const via = node.ledger.get(rq.peer)?.label;
      if (!mine || !via || !o.ui?.allow) return { ok: false, code: 'UI_UNAVAILABLE', why: '自分のアドレスか許可の口がありません' };
      const al = await o.ui.allow(p.email);
      if (!al.ok) return { ok: false, code: al.code, why: '依頼した人を許可できませんでした' };
      const r = introduceAcceptByEmail(node, { to: via, email: mine, request: rq.taskId });
      return r.ok ? { ok: true } : { ok: false, code: r.code };
    },
    council: () => node.council(),
    problems: () => { const s = node.outgoingStopped(), u = node.answerSaveProblem(), q = node.requestSaveProblem(); return [...(o.problems?.() ?? []), ...(s ? [s] : []), ...(u ? [u] : []), ...(q ? [q] : [])]; },
    ...(o.renga ? { renga: o.renga } : {}),
    port: o.port, ...(o.portFallback ? { fallbackPort: true } : {}), node: node.name, ...o.ui,
  });
  await ui.start();
  const timers: NodeJS.Timeout[] = [];
  const guarded = (where: string, f: () => unknown | Promise<unknown>) => {
    let busy = false;
    return () => { if (busy) return; busy = true; Promise.resolve().then(f).catch((e) => { try { node.reportError(where, e); } catch { /* ログ自体の失敗は握る */ } try { o.onError?.(where, e); } catch { /* 案内の失敗は握る */ } }).finally(() => { busy = false; }); };
  };
  const sendApproved = async (): Promise<void> => {
    for (const r of await node.sendApproved()) {
      const id = r.id.slice(0, 8);
      if (r.outcome?.kind === 'waiting') persist({ ev: 'send-wait', id, code: r.outcome.lastCode });
      else if (r.outcome?.kind === 'canceled') persist({ ev: 'send-canceled', id, reason: r.outcome.reason });
      else if (r.error) persist({ ev: 'send-error', id, code: r.error });
      else persist({ ev: 'release', id, by: 'auto' });
    }
  };
  timers.push(setInterval(guarded('syncApprovals', () => node.syncApprovals()), o.syncMs ?? 1000));
  timers.push(setInterval(guarded('sendApproved', sendApproved), o.sendMs ?? 1000));
  timers.push(setInterval(guarded('retryPending', () => node.retryPending()), o.retryMs ?? 1000));
  let pumpOkAt: number | null = null;
  if (o.pumpMs !== null) timers.push(setInterval(guarded('pump', async () => { await node.pump(); pumpOkAt = Date.now(); }), o.pumpMs ?? 2000));
  if (o.heartbeatFile) {
    const file = o.heartbeatFile;
    const beat = (): void => {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, at: new Date().toISOString(), pumpOkAt: pumpOkAt === null ? null : new Date(pumpOkAt).toISOString() }) + '\n');
      renameSync(tmp, file);
    };
    try { beat(); } catch (e) { try { node.reportError('heartbeat', e); } catch { /* ログ自体の失敗は握る */ } }
    timers.push(setInterval(guarded('heartbeat', beat), o.heartbeatMs ?? 60_000));
  }
  for (const t of timers) t.unref();
  return {
    ui, url: ui.startUrl(),
    async stop() { for (const t of timers) clearInterval(t); await ui.stop(); },
  };
}
