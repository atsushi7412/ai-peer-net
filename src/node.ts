import { appendFileSync } from 'node:fs';
import type { Json } from './canon.ts';
import { SystemClock, type Clock } from './clock.ts';
import { Reject, StateError, type RejectCode } from './errors.ts';
import { parseWire, previewOf, seal, type Body, type Header, type Sealed } from './envelope.ts';
import { isExpired, MAX_BODY_BYTES } from './limits.ts';
import { checkResponseMarks } from './marks.ts';
import { buildCouncils, type Council } from './council.ts';
import { declineCodeFromWhy, declineCodeOf, declinePayload, declineWhy, DECLINE_STATE, parseDecline, type DeclineCode } from './decline.ts';
import { Identity, Ledger } from './keys.ts';
import { checkEnvelope, type Accepted } from './receiver.ts';
import type { Answerer } from './answerer.ts';
import type { ApprovalGate } from './approval.ts';
import type { Inbox, InboxItem } from './inbox.ts';
import { EventLog, short } from './log.ts';
import type { SeenStore } from './seen.ts';
import { StateStore, type AnswerRow, type AppendRow, type DeclineRow, type RequestRow, type ThanksRow } from './state.ts';
import { INTRODUCE_ACCEPT_TYPE, introduceAcceptPayload, parseIntroduceAccept } from './introduce.ts';
import { forwardPayload, isForwardable, parseReach, pickForwardees, relayAnswerPayload, REACH_APPEND_MAX, short16, type ReachBook, type ReachSettings } from './reach.ts';
import { checkThanksBody, thanksPayload, findPayload, FIND_TYPE, THANKS_TYPE } from './thanks.ts';
import { Task } from './tasks.ts';
import { assertTestMode, isTestMode } from './testmode.ts';
import type { LedgerKind } from './ledger.ts';

export interface ReceivedAnswer extends AnswerRow { unsaved?: boolean }
export interface ReceivedRequest extends RequestRow { state: string; answer?: string; unsaved?: boolean }
export interface Directory { resolve(location: string): Inbox | undefined }
export class MapDirectory implements Directory {
  #m = new Map<string, Inbox>();
  register(location: string, inbox: Inbox): void { this.#m.set(location, inbox); }
  resolve(location: string): Inbox | undefined { return this.#m.get(location); }
}

export interface TestingOptions { clock?: Clock; plaintextTapFile?: string }
export interface NodeConfig {
  name: string;
  identity: Identity;
  ledger: Ledger;
  inbox: Inbox;
  directory: Directory;
  seen: SeenStore;
  gate: ApprovalGate;
  answerer: Answerer | null;
  log: EventLog;
  testing?: TestingOptions;
  state?: StateStore;
  answerKind?: LedgerKind;
  sendRetry?: { baseSec?: number; maxSec?: number };
  heldPollSec?: number;
  onAccepted?: (a: Accepted) => void;
  reach?: { settings: () => ReachSettings; book: ReachBook; rnd?: () => number };
}
export const PUMP_LIMIT = 20;
export const HOLD_MAX = 10;
export interface Verdict { ok: boolean; code?: RejectCode; id?: string; seq: number; accepted?: Accepted }
interface Outbound { sealed: Sealed; digest: string; task: Task; peerSig: string; supersededBy?: string; retry?: { tries: number; nextAt: number; lastCode: string } }
export interface SendWait { tries: number; nextAt: number; lastCode: string }
export type SendOutcome = { kind: 'delivered' } | { kind: 'declined'; code: string } | ({ kind: 'waiting' } & SendWait) | { kind: 'canceled'; reason: string };
export type CancelWaitResult = 'canceled' | 'sending' | 'not-waiting';
class TaskMap extends Map<string, Task> {
  #store: StateStore | null;
  constructor(store: StateStore | null) { super(); this.#store = store; }
  #save = (t: Task): void => { this.#store?.saveTask({ id: t.id, role: t.role, peer: t.peer, state: t.state, history: t.history, expiresAt: t.expiresAt, provenance: t.provenance }); };
  override set(k: string, t: Task): this { t.onChange = this.#save; super.set(k, t); this.#save(t); return this; }
  restore(t: Task): void { t.onChange = this.#save; super.set(t.id, t); }
}
const isDeclineHeader = (h: Header): boolean => h.kind === 'response' && h.state !== 'completed';
const TERMINAL = ['canceled', 'rejected', 'completed', 'submitted', 'failed', 'expired'];

export class PeerNode {
  readonly name: string;
  readonly identity: Identity;
  readonly ledger: Ledger;
  readonly inbox: Inbox;
  readonly tasks: TaskMap;
  #state: StateStore | null; #answerKind: LedgerKind;
  #dir: Directory; #seen: SeenStore; #gate: ApprovalGate; #answerer: Answerer | null;
  #log: EventLog; #clock: Clock; #tap: string | null;
  #out = new Map<string, Outbound>();
  #sending = new Set<string>();
  #retryCfg: { baseSec: number; maxSec: number };
  #declines: DeclineRow[] = [];
  #unsaved = new Set<string>();
  #unsavedReq = new Set<string>();
  #requests = new Map<string, RequestRow>();
  #answers = new Map<string, AnswerRow>();
  #thanks: ThanksRow[] = [];
  #appends = new Map<string, AppendRow[]>();
  #reach: { settings: () => ReachSettings; book: ReachBook; rnd?: () => number } | null;
  #held = new Map<string, number>();
  #heldPollSec: number;
  #onAccepted: ((a: Accepted) => void) | null;
  #quietUntil = 0;

  constructor(c: NodeConfig) {
    if (c.testing) assertTestMode('NodeConfig.testing');
    this.name = c.name; this.identity = c.identity; this.ledger = c.ledger; this.inbox = c.inbox;
    this.#dir = c.directory; this.#seen = c.seen; this.#gate = c.gate; this.#answerer = c.answerer; this.#log = c.log;
    this.#clock = c.testing?.clock ?? new SystemClock();
    this.#tap = c.testing?.plaintextTapFile ?? null;
    this.#state = c.state ?? null; this.tasks = new TaskMap(this.#state);
    this.#answerKind = 'daily';
    this.#retryCfg = { baseSec: c.sendRetry?.baseSec ?? 5, maxSec: c.sendRetry?.maxSec ?? 300 };
    this.#heldPollSec = c.heldPollSec ?? 20;
    this.#onAccepted = c.onAccepted ?? null;
    this.#reach = c.reach ?? null;
    if (c.answerKind && c.answerKind !== 'daily') this.setAnswerKind(c.answerKind);
    this.#log.emit('node.start', this.name, { test_mode: isTestMode(), test_ports: false, id: short(this.identity.pub.sig) });
    if (this.#state) this.#restore(this.#state);
  }

  setAnswerKind(k: LedgerKind): void {
    if (k !== 'daily') assertTestMode('answerKind');
    this.#answerKind = k;
  }

  reportError(where: string, e: unknown): void {
    const err = e as { name?: string; code?: string; why?: string };
    this.#log.emit('error', this.name, { where, name: String(err?.name ?? typeof e).slice(0, 40), code: String(err?.code ?? err?.why ?? '').slice(0, 40) });
  }

  #restore(st: StateStore): void {
    for (const r of st.loadTasks()) this.tasks.restore(Task.restore(r));
    let nOut = 0, nDrop = 0;
    for (const o of st.loadOuts()) {
      const task = this.tasks.get(o.taskId);
      try {
        if (!task) throw new Error('no task');
        const wire = parseWire(o.bytes).wire;
        const sealed: Sealed = { bytes: o.bytes, id: o.id, header: wire.h, body: JSON.parse(o.bodyBytes.toString('utf8')) as Body, bodyBytes: o.bodyBytes };
        const { preview, digest } = previewOf(sealed);
        if (digest !== o.digest) throw new Error('digest');
        this.#out.set(o.id, { sealed, digest, task, peerSig: o.peerSig, supersededBy: o.supersededBy ?? undefined });
        if (!this.#gate.has(o.id)) this.#gate.submit(o.id, o.peerSig, digest, preview, { preApproved: isDeclineHeader(sealed.header) });
        nOut++;
      } catch { nDrop++; }
    }
    const nClosed = this.#gate.closeOrphans(new Set(this.#out.keys()));
    for (const t of this.tasks.values()) {
      if (t.role === 'responder' && t.state === 'working') {
        t.advance('failed', this.nowSec());
        this.#log.emit('task.state', this.name, { task: short(t.id), state: t.state });
        this.#log.emit('restore.interrupted', this.name, { task: short(t.id) });
      }
    }
    this.#declines = st.loadDeclines();
    for (const r of st.loadAnswers()) this.#answers.set(r.taskId, r);
    for (const r of st.loadRequests()) this.#requests.set(r.taskId, r);
    this.#thanks = st.loadThanks();
    for (const r of st.loadAppends()) this.#appends.set(r.taskId, [...(this.#appends.get(r.taskId) ?? []), r]);
    let nWait = 0;
    for (const o of this.#out.values()) if (this.#awaiting(o)) { o.retry = { tries: 0, nextAt: this.nowSec(), lastCode: 'restart' }; nWait++; }
    this.#log.emit('restore', this.name, { tasks: this.tasks.size, outbound: nOut, dropped: nDrop, closed: nClosed, waiting: nWait });
  }

  nowSec(): number { return this.#clock.nowSec(); }

  declined(): DeclineRow[] { return this.#declines.map((d) => ({ ...d })); }
  outgoingStopped(check = false): string | null { return (check ? this.#log.checkWritable() : this.#log.unwritable)?.message ?? null; }
  #recordDecline(a: Accepted, e: unknown): void {
    const err = e as { why?: string; code?: string };
    const reason = String(err?.why ?? err?.code ?? 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) || 'error';
    const d: DeclineRow = { id: short(a.id), peer: a.header.from, at: this.nowSec(), reason };
    this.#declines.push(d); if (this.#declines.length > 200) this.#declines.shift();
    this.#state?.saveDecline(d);
    try { this.#log.emit('answer.declined', this.name, { task: d.id, reason }); } catch { /* 一覧（state）には残した */ }
  }

  receive(bytes: Uint8Array): Verdict {
    try {
      const a = checkEnvelope(bytes, {
        self: this.identity, ledger: this.ledger, seen: this.#seen, nowSec: this.nowSec(),
        threadCheck: (h, b) => this.#threadCheck(h, b),
        appendCheck: (h, b) => this.#appendCheck(h, b),
      });
      if (a.header.kind === 'response') this.#settleByReply(a);
      const seq = this.#log.emit('recv.accept', this.name, { id: short(a.id), kind: a.header.kind, from: short(a.header.from), size: bytes.length });
      return { ok: true, id: a.id, seq, accepted: a };
    } catch (e) {
      if (!(e instanceof Reject)) throw e;
      const seq = this.#log.emit('recv.reject', this.name, { code: e.code, size: bytes.length });
      return { ok: false, code: e.code, seq };
    }
  }
  #threadCheck(h: Header, b: Body): void {
    const t = b.in_reply_to ? this.tasks.get(b.in_reply_to) : undefined;
    if (!t || t.role !== 'requester' || t.peer !== h.from) throw new Reject('E_NO_THREAD');
    if (t.state === 'submitted' && t.expiresAt !== null && this.nowSec() >= t.expiresAt) {
      t.advance('expired', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(t.id), state: t.state });
    }
    if (t.state === 'expired') throw new Reject('E_REQUEST_EXPIRED');
    if (t.state === 'submitted') return;
    const o = this.#out.get(t.id);
    if (o && this.#awaiting(o)) {
      if (t.expiresAt !== null && this.nowSec() >= t.expiresAt) throw new Reject('E_REQUEST_EXPIRED');
      return;
    }
    throw new Reject('E_NO_THREAD');
  }
  #settleByReply(a: Accepted): void {
    const o = a.body.in_reply_to ? this.#out.get(a.body.in_reply_to) : undefined;
    if (!o || o.task.role !== 'requester' || !this.#awaiting(o)) return;
    const tries = o.retry?.tries ?? 0;
    o.retry = undefined;
    if (o.task.state === 'drafted') o.task.advance('approved', this.nowSec());
    o.task.advance('submitted', this.nowSec(), 'reply');
    this.#log.emit('send.confirmed', this.name, { id: short(o.sealed.id), by: 'reply', response: short(a.id), retried: tries });
    this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
  }

  expireStale(): number {
    let n = 0;
    for (const t of this.tasks.values()) {
      if (t.role === 'requester' && t.state === 'submitted' && t.expiresAt !== null && this.nowSec() >= t.expiresAt) {
        t.advance('expired', this.nowSec());
        this.#log.emit('task.state', this.name, { task: short(t.id), state: t.state });
        n++;
      }
    }
    return n;
  }

  #assertOwnKey(): void {
    const st = this.ledger.ownStatus(this.nowSec());
    if (st === 'revoked') throw new StateError('X_OWN_KEY_REVOKED');
    if (st === 'expired') throw new StateError('X_OWN_KEY_EXPIRED');
  }

  async dispatch(a: Accepted): Promise<void> {
    try { this.#onAccepted?.(a); } catch (e) { this.reportError('onAccepted', e); }
    if (a.header.kind === 'request') return this.#onRequest(a);
    if (a.header.kind === 'response') return this.#onResponse(a);
    if (a.header.kind === 'thanks') return this.#onThanks(a);
    if (a.header.kind === 'append') return this.#onAppend(a);
  }

  #onThanks(a: Accepted): void {
    const p = checkThanksBody(a.body);
    const row: ThanksRow = { id: a.id, peer: a.header.from, at: this.nowSec(), inReplyTo: a.body.in_reply_to, text: p.text, ...(p.type !== 'saikaku.thanks' ? { type: p.type } : {}) };
    this.#thanks.push(row); if (this.#thanks.length > 500) this.#thanks.shift();
    if (p.type === INTRODUCE_ACCEPT_TYPE) this.#relayIntroduceAccept(a);
    try { this.#state?.saveThanks(row); this.#log.emit('thanks.stored', this.name, { id: short(a.id), from: short(a.header.from), size: Buffer.byteLength(p.text, 'utf8'), ...(p.known ? {} : { unknown: 1 }), ...(p.type === FIND_TYPE ? { find: 1 } : {}) }); }
    catch (e) { this.reportError('thanks_store', e); }
    for (const fn of this.#thanksListeners) { try { fn({ id: a.id, peer: a.header.from, at: row.at, payload: a.body.payload, known: p.known }); } catch (e) { this.reportError('thanks_listener', e); } }
  }
  #thanksListeners: ((t: { id: string; peer: string; at: number; payload: Json; known: boolean }) => void)[] = [];
  addThanksListener(fn: (t: { id: string; peer: string; at: number; payload: Json; known: boolean }) => void): void { this.#thanksListeners.push(fn); }
  receivedThanks(): ThanksRow[] { return this.#thanks.map((t) => ({ ...t })); }

  draftFind(peerSig: string, text: string, source?: string, title?: string): string {
    this.#assertOwnKey();
    const payload = findPayload(text, source, title);
    const peer = this.ledger.requireForSend(peerSig, this.nowSec());
    const sealed = seal({ sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'thanks', state: 'completed', created: this.nowSec(), ttl: 24 * 3600, inReplyTo: null, payload });
    const t = new Task(sealed.id, 'responder', peer.sig, 'input-required', this.nowSec());
    this.tasks.set(sealed.id, t); this.#register(sealed, t, peer.sig);
    this.#log.emit('thanks.drafted', this.name, { id: short(sealed.id), size: Buffer.byteLength(text, 'utf8'), find: 1 });
    return sealed.id;
  }
  draftThanks(peerSig: string, text: string, inReplyTo: string | null, ttl = 24 * 3600): string {
    return this.draftThanksPayload(peerSig, thanksPayload(text), inReplyTo, ttl, Buffer.byteLength(text, 'utf8'));
  }
  draftThanksPayload(peerSig: string, payload: { [k: string]: Json }, inReplyTo: string | null, ttl = 24 * 3600, size?: number): string {
    this.#assertOwnKey();
    const peer = this.ledger.requireForSend(peerSig, this.nowSec());
    const sealed = seal({ sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'thanks', state: 'completed', created: this.nowSec(), ttl, inReplyTo, payload });
    const t = new Task(sealed.id, 'responder', peer.sig, 'input-required', this.nowSec());
    this.tasks.set(sealed.id, t);
    this.#register(sealed, t, peer.sig);
    this.#log.emit('thanks.drafted', this.name, { id: short(sealed.id), size: size ?? Buffer.byteLength(JSON.stringify(payload), 'utf8'), ...(payload.type !== THANKS_TYPE ? { type: String(payload.type) } : {}) });
    return sealed.id;
  }

  #appendCheck(h: Header, b: Body): void {
    const t = typeof b.in_reply_to === 'string' ? this.tasks.get(b.in_reply_to) : undefined;
    if (!this.#reach || !t || t.role !== 'requester' || t.peer !== h.from || !this.#reach.book.asked(t.id)) throw new Reject('E_NO_THREAD');
    if (t.expiresAt !== null && this.nowSec() >= t.expiresAt) throw new Reject('E_REQUEST_EXPIRED');
    if (this.#reach.book.appendsIn(t.id, h.from) >= REACH_APPEND_MAX) throw new Reject('E_NO_THREAD');
  }
  #onAppend(a: Accepted): void {
    const taskId = a.body.in_reply_to!;
    this.#reach?.book.countAppendIn(taskId, a.header.from);
    const payload = JSON.stringify(a.body.payload);
    const row: AppendRow = { id: a.id, taskId, peer: a.header.from, at: this.nowSec(), payload };
    this.#appends.set(taskId, [...(this.#appends.get(taskId) ?? []), row]);
    try { this.#state?.saveAppend(row); this.#log.emit('append.stored', this.name, { request: short(taskId), id: short(a.id), from: short(a.header.from), size: Buffer.byteLength(payload, 'utf8') }); }
    catch (e) { this.reportError('append_store', e); }
  }
  receivedAppends(taskId?: string): AppendRow[] {
    return taskId === undefined ? [...this.#appends.values()].flat().map((r) => ({ ...r })) : (this.#appends.get(taskId) ?? []).map((r) => ({ ...r }));
  }
  draftAppend(peerSig: string, inReplyTo: string, payload: { [k: string]: Json }, ttl: number): string {
    this.#assertOwnKey();
    const peer = this.ledger.requireForSend(peerSig, this.nowSec());
    const sealed = seal({ sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'append', state: 'working', created: this.nowSec(), ttl: Math.max(1, ttl), inReplyTo, payload });
    const t = new Task(sealed.id, 'responder', peer.sig, 'input-required', this.nowSec());
    this.tasks.set(sealed.id, t); this.#register(sealed, t, peer.sig, true);
    this.#log.emit('append.drafted', this.name, { id: short(sealed.id), request: short(inReplyTo), size: Buffer.byteLength(JSON.stringify(payload), 'utf8') });
    return sealed.id;
  }
  #forward(a: Accepted): number {
    const r = this.#reach!; const now = this.nowSec();
    const exclude = new Set<string>([a.header.from, this.identity.pub.sig]);
    const lin = Array.isArray(a.body.payload.lineage) ? a.body.payload.lineage : [];
    for (const s of lin) if (typeof s === 'object' && s !== null && !Array.isArray(s)) { if (typeof s.asker === 'string') exclude.add(s.asker); if (typeof s.answerer === 'string') exclude.add(s.answerer); }
    const cands = this.ledger.list().filter((e) => e.verified && !e.revoked).filter((e) => { try { this.ledger.requireForSend(e.sig, now); return true; } catch { return false; } });
    const to = pickForwardees(cands, exclude, undefined, r.rnd);
    const expiresAt = a.header.created + a.header.ttl;
    const payload = forwardPayload(a.body.payload, a.id, a.header.from, this.identity.pub.sig, now);
    const ids: string[] = [];
    for (const p of to) {
      try { ids.push(this.draftRequest(p.sig, payload, Math.max(1, expiresAt - now))); }
      catch (e) { this.reportError('reach_forward', e); }
    }
    r.book.recordForward(a.id, a.header.from, now, expiresAt, ids);
    this.#log.emit('reach.forwarded', this.name, { origin: short(a.id), n: ids.length });
    return ids.length;
  }
  #relayIntroduceAccept(a: Accepted): void {
    const r = this.#reach; if (!r) return;
    const p = parseIntroduceAccept(a.body.payload); if (!p) return;
    const ft = this.tasks.get(p.request);
    const m = r.book.originOf(p.request);
    if (!m || !ft || ft.role !== 'requester' || ft.peer !== a.header.from) return;
    if (this.nowSec() >= m.expiresAt) { this.#log.emit('reach.not_relayed', this.name, { origin: short(m.origin), why: 'expired' }); return; }
    if (!r.book.firstOrigin(`intro:${p.request}`, this.nowSec())) return;
    try { this.draftThanksPayload(m.from, introduceAcceptPayload(p.email, m.origin), null); }
    catch (e) { this.reportError('introduce_relay', e); }
  }
  #relayBack(t: Task, a: Accepted): void {
    const r = this.#reach; if (!r) return;
    const m = r.book.originOf(t.id); if (!m) return;
    const now = this.nowSec();
    if (now >= m.expiresAt || m.appended >= REACH_APPEND_MAX) { this.#log.emit('reach.not_relayed', this.name, { origin: short(m.origin), why: now >= m.expiresAt ? 'expired' : 'limit' }); return; }
    try {
      const payload = relayAnswerPayload(a.body.payload, m.from, this.identity.pub.sig, a.header.from, m.at, now);
      this.draftAppend(m.from, m.origin, payload, m.expiresAt - now);
      r.book.countAppendOut(m.origin);
    } catch (e) { this.reportError('reach_relay', e); }
  }

  async #onRequest(a: Accepted): Promise<void> {
    const t = new Task(a.id, 'responder', a.header.from, 'submitted', this.nowSec());
    this.tasks.set(a.id, t);
    this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state });
    this.#storeRequest(a);
    if (this.ledger.ownStatus(this.nowSec()) !== 'ok') {
      t.advance('canceled', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state });
      return;
    }
    if (!this.#answerer) { t.advance('canceled', this.nowSec()); this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state }); return; }
    t.advance('working', this.nowSec());
    this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state });
    const rp = this.#reach ? parseReach(a.body.payload) : null;
    if (rp && this.#reach && isForwardable(a.body.payload)) {
      const s = this.#reach.settings();
      if (rp.hop === 2) {
        if (!s.accept) { this.#declineTo(a, t, 'no_relay'); return; }
        if (rp.origin && !this.#reach.book.firstOrigin(rp.origin, this.nowSec())) { this.#declineTo(a, t, 'duplicate'); return; }
      } else if (s.relay && !this.#reach.book.hasForwarded(a.id)) {
        try { this.#forward(a); } catch (e) { this.reportError('reach_forward', e); }
      }
    }
    let ans;
    try {
      ans = await this.#answerer.answer({ fromLabel: this.ledger.get(a.header.from)?.label ?? '', payload: a.body.payload, peerId: short(a.header.from), kind: this.#answerKind });
    } catch (e) {
      try { this.reportError('answer', e); } catch { /* 下の辞退は残す */ }
      this.#recordDecline(a, e);
      this.#declineTo(a, t, declineCodeOf((e as { why?: string })?.why));
      return;
    }
    if (ans.payload.type === 'saikaku.answer.deferred') {
      const why = String(ans.payload.reason ?? 'busy');
      try { this.#recordDecline(a, { why }); } catch { /* 辞退の応答は返す */ }
      this.#declineTo(a, t, declineCodeOf(why));
      return;
    }
    if (checkResponseMarks(ans.payload) !== null) {
      this.#log.emit('answer.unmarked', this.name, { task: short(a.id), why: checkResponseMarks(ans.payload)! });
      this.#declineTo(a, t, 'unavailable');
      return;
    }
    try {
      const peer = this.ledger.requireForSend(a.header.from, this.nowSec());
      const sealed = seal({
        sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'response', state: 'completed',
        created: this.nowSec(), ttl: Math.max(1, a.header.created + a.header.ttl - this.nowSec()), inReplyTo: a.id, payload: ans.payload,
      });
      this.#register(sealed, t, peer.sig);
    } catch (e) {
      t.advance('failed', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state });
      this.#log.emit('answer.seal_failed', this.name, { task: short(a.id), code: String((e as { code?: string }).code ?? (e as Error).name).slice(0, 40) });
      return;
    }
    t.advance('input-required', this.nowSec());
    this.#log.emit('task.state', this.name, { task: short(a.id), state: t.state });
  }

  #declineTo(a: Accepted, t: Task, code: DeclineCode): void {
    const emit = (ev: string, f: Record<string, string | number | boolean | null>): void => { try { this.#log.emit(ev, this.name, f); } catch { /* 記録できなくても件は閉じる */ } };
    let queued = '';
    try {
      const peer = this.ledger.requireForSend(a.header.from, this.nowSec());
      const sealed = seal({
        sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'response', state: DECLINE_STATE[code],
        created: this.nowSec(), ttl: Math.max(1, a.header.created + a.header.ttl - this.nowSec()), inReplyTo: a.id, payload: declinePayload(code),
      });
      queued = sealed.id;
      this.#register(sealed, t, peer.sig, true);
      t.advance('input-required', this.nowSec());
      emit('task.state', { task: short(a.id), state: t.state });
      emit('decline.queued', { task: short(a.id), code, state: DECLINE_STATE[code] });
    } catch (e) {
      if (queued) { this.#out.delete(queued); try { this.#gate.close(queued, 'decline_unsent'); } catch { /* 閉じられなくても、送る周期が送れずに閉じる */ } }
      if (!TERMINAL.includes(t.state)) t.advance('failed', this.nowSec());
      emit('task.state', { task: short(a.id), state: t.state });
      emit('decline.unsent', { task: short(a.id), code, why: String((e as { code?: string }).code ?? (e as Error).name).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) });
    }
  }

  async #onResponse(a: Accepted): Promise<void> {
    const t = this.tasks.get(a.body.in_reply_to!)!;
    const declined = parseDecline(a.header.state, a.body.payload);
    t.advance(a.header.state, this.nowSec(), declined ? declineWhy(declined) : undefined);
    t.provenance = { requestId: t.id, responseId: a.id }; t.touch();
    this.#log.emit('task.state', this.name, { task: short(t.id), state: t.state });
    this.#log.emit('provenance', this.name, { request: short(t.id), response: short(a.id), peer: short(a.header.from) });
    if (declined) { this.#log.emit('request.declined', this.name, { request: short(t.id), code: declined }); return; }
    const payload = JSON.stringify(a.body.payload);
    const size = Buffer.byteLength(payload, 'utf8');
    if (size > MAX_BODY_BYTES) { this.#log.emit('answer.not_stored', this.name, { response: short(a.id), why: 'too_large' }); return; }
    const row: AnswerRow = { taskId: t.id, responseId: a.id, peer: a.header.from, at: this.nowSec(), state: a.header.state, payload };
    this.#answers.set(t.id, row);
    if (a.header.state === 'completed') this.#relayBack(t, a);
    try { this.#state?.saveAnswer(row); }
    catch (e) {
      this.#unsaved.add(t.id);
      this.#log.emit('answer.not_stored', this.name, { request: short(t.id), response: short(a.id), why: 'save_failed', code: String((e as { code?: string }).code ?? (e as Error).name ?? 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) });
      return;
    }
    this.#log.emit('answer.stored', this.name, { request: short(t.id), response: short(a.id), size });
  }

  #storeRequest(a: Accepted): void {
    const payload = JSON.stringify(a.body.payload);
    const size = Buffer.byteLength(payload, 'utf8');
    if (size > MAX_BODY_BYTES) { this.#log.emit('request.not_stored', this.name, { task: short(a.id), why: 'too_large' }); return; }
    const row: RequestRow = { taskId: a.id, peer: a.header.from, at: this.nowSec(), payload };
    this.#requests.set(a.id, row);
    try { this.#state?.saveRequest(row); }
    catch (e) {
      this.#unsavedReq.add(a.id);
      try { this.#log.emit('request.not_stored', this.name, { task: short(a.id), why: 'save_failed', code: String((e as { code?: string }).code ?? (e as Error).name ?? 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) }); } catch { /* 画面の困りごとには出す */ }
      return;
    }
    try { this.#log.emit('request.stored', this.name, { task: short(a.id), size }); } catch { /* 保存はできている */ }
  }
  receivedRequests(): ReceivedRequest[] {
    return [...this.#requests.values()].map((r) => this.#requestView(r));
  }
  receivedRequest(taskId: string): ReceivedRequest | undefined { const r = this.#requests.get(taskId); return r ? this.#requestView(r) : undefined; }
  #requestView(r: RequestRow): ReceivedRequest {
    const t = this.tasks.get(r.taskId);
    let answer: string | undefined;
    for (const o of this.#out.values()) if (o.task.id === r.taskId && o.task.role === 'responder' && !o.supersededBy) { answer = JSON.stringify(o.sealed.body.payload); break; }
    return { ...r, state: t?.state ?? 'submitted', ...(answer !== undefined ? { answer } : {}), ...(this.#unsavedReq.has(r.taskId) ? { unsaved: true } : {}) };
  }
  requestSaveProblem(): string | null {
    const n = this.#unsavedReq.size;
    return n > 0 ? `届いた依頼 ${n} 件の本文を、この PC に保存できませんでした（今は読めますが、再起動すると消えます）。保存の置き場所（state.sqlite）の空き・権限を確かめてください。` : null;
  }
  receivedAnswers(): ReceivedAnswer[] { return [...this.#answers.values()].map((r) => ({ ...r, ...(this.#unsaved.has(r.taskId) ? { unsaved: true } : {}) })); }
  receivedAnswer(taskId: string): ReceivedAnswer | undefined { const r = this.#answers.get(taskId); return r ? { ...r, ...(this.#unsaved.has(taskId) ? { unsaved: true } : {}) } : undefined; }
  council(bundle?: string): Council[] {
    const tasks = [...this.tasks.values()].map((t) => ({ id: t.id, role: t.role, peer: t.peer, state: t.state, history: t.history, expiresAt: t.expiresAt, provenance: t.provenance }));
    const outs = [...this.#out.values()].map((o) => ({ taskId: o.task.id, bodyBytes: o.sealed.bodyBytes, supersededBy: o.supersededBy ?? null }));
    return buildCouncils(tasks, outs, [...this.#answers.values()], bundle);
  }
  answerSaveProblem(): string | null {
    const n = this.#unsaved.size;
    return n > 0 ? `届いた答え ${n} 件を、この PC に保存できませんでした（今は読めますが、再起動すると消えます）。保存の置き場所（state.sqlite）の空き・権限を確かめてください。` : null;
  }

  draftRequest(peerSig: string, payload: { [k: string]: Json }, ttl = 3600): string {
    this.#assertOwnKey();
    const peer = this.ledger.requireForSend(peerSig, this.nowSec());
    const sealed = seal({
      sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: 'request', state: 'submitted',
      created: this.nowSec(), ttl, inReplyTo: null, payload,
    });
    const t = new Task(sealed.id, 'requester', peer.sig, 'drafted', this.nowSec());
    t.expiresAt = sealed.header.created + sealed.header.ttl;
    this.tasks.set(sealed.id, t);
    this.#register(sealed, t, peer.sig);
    this.#log.emit('task.state', this.name, { task: short(sealed.id), state: t.state });
    const rp = this.#reach ? parseReach(payload) : null;
    if (rp && rp.hop === 1) this.#reach!.book.markAsked(sealed.id, this.nowSec());
    return sealed.id;
  }

  revise(outId: string, edited: { [k: string]: Json }): string | undefined {
    const o = this.#out.get(outId);
    if (!o || o.supersededBy || this.#gate.status(outId) !== 'pending') return undefined;
    if (this.ledger.ownStatus(this.nowSec()) !== 'ok') return undefined;
    const h = o.sealed.header;
    if (h.kind === 'response' && checkResponseMarks(edited) !== null) return undefined;
    let sealed: Sealed;
    try {
      const peer = this.ledger.requireForSend(o.peerSig, this.nowSec());
      sealed = seal({
        sender: this.identity, recipient: { sig: peer.sig, enc: peer.enc }, kind: h.kind as 'request' | 'response', state: h.state,
        created: this.nowSec(), ttl: h.ttl, inReplyTo: o.sealed.body.in_reply_to, payload: edited,
      });
    } catch (e) { if (e instanceof Reject) return undefined; throw e; }
    let task = o.task;
    if (o.task.role === 'requester') {
      task = new Task(sealed.id, 'requester', o.peerSig, 'drafted', this.nowSec());
      task.expiresAt = sealed.header.created + sealed.header.ttl;
      this.tasks.set(sealed.id, task);
      o.task.advance('canceled', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
    }
    o.supersededBy = sealed.id;
    this.#state?.saveOut({ id: outId, taskId: o.task.id, peerSig: o.peerSig, digest: o.digest, bytes: o.sealed.bytes, bodyBytes: o.sealed.bodyBytes, supersededBy: sealed.id });
    this.#register(sealed, task, o.peerSig);
    this.#log.emit('revise', this.name, { from: short(outId), to: short(sealed.id) });
    return sealed.id;
  }

  #register(sealed: Sealed, task: Task, peerSig: string, preApproved = false): void {
    const { preview, digest } = previewOf(sealed);
    this.#out.set(sealed.id, { sealed, digest, task, peerSig });
    this.#state?.saveOut({ id: sealed.id, taskId: task.id, peerSig, digest, bytes: sealed.bytes, bodyBytes: sealed.bodyBytes, supersededBy: null });
    if (this.#tap) appendFileSync(this.#tap, JSON.stringify({ node: this.name, id: sealed.id, h: sealed.header, b: sealed.body }) + '\n');
    this.#gate.submit(sealed.id, peerSig, digest, preview, { preApproved });
  }

  syncApprovals(): void {
    this.expireStale();
    for (const [id, o] of this.#out) {
      if (o.supersededBy) continue;
      if (this.#gate.status(id) === 'denied' && !TERMINAL.includes(o.task.state)) {
        o.task.advance(o.task.role === 'requester' ? 'canceled' : 'rejected', this.nowSec());
        this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
      }
    }
  }

  #awaiting(o: Outbound): boolean {
    return !o.supersededBy && this.#gate.status(o.sealed.id) === 'consumed' && ['drafted', 'input-required', 'approved'].includes(o.task.state);
  }
  sendWait(outId: string): SendWait | undefined {
    const o = this.#out.get(outId);
    return o && this.#awaiting(o) ? { tries: o.retry?.tries ?? 0, nextAt: o.retry?.nextAt ?? this.nowSec(), lastCode: o.retry?.lastCode ?? '' } : undefined;
  }
  sendOutcome(outId: string): SendOutcome | undefined {
    const o = this.#out.get(outId);
    if (!o || o.supersededBy) return undefined;
    const w = this.sendWait(outId);
    if (w) return { kind: 'waiting', ...w };
    const dc = o.task.role === 'requester' ? declineCodeFromWhy(o.task.history.at(-1)?.why) : null;
    if (dc) return { kind: 'declined', code: dc };
    const done = o.task.role === 'requester' ? 'submitted' : isDeclineHeader(o.sealed.header) ? o.sealed.header.state : 'completed';
    if (o.task.history.some((x) => x.state === done)) return { kind: 'delivered' };
    if (o.task.state === 'canceled' || o.task.state === 'rejected') return { kind: 'canceled', reason: o.task.history.at(-1)?.why ?? 'unknown' };
    return undefined;
  }
  cancelSendWait(outId: string): CancelWaitResult {
    const o = this.#out.get(outId);
    if (this.#sending.has(outId)) return 'sending';
    if (!o || !this.#awaiting(o)) return 'not-waiting';
    const tries = o.retry?.tries ?? 0;
    o.retry = undefined;
    o.task.advance('canceled', this.nowSec(), 'owner_canceled');
    this.#log.emit('send.wait_canceled', this.name, { id: short(outId), tries });
    this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
    return 'canceled';
  }

  async send(outId: string): Promise<void> {
    const lu = this.#log.checkWritable();
    if (lu) throw lu;
    if (this.#sending.has(outId)) throw new StateError('X_APPROVAL_USED', 'send in progress');
    this.#sending.add(outId);
    try { await this.#send(outId); } finally { this.#sending.delete(outId); }
  }
  async #send(outId: string): Promise<void> {
    const o = this.#out.get(outId);
    if (!o) throw new StateError('X_NOT_APPROVED', 'unknown outbound');
    const h = o.sealed.header;
    if (parseWire(o.sealed.bytes).id !== outId) throw new StateError('X_APPROVAL_MISMATCH', 'envelope bytes differ from approved id');
    const resume = this.#awaiting(o);
    const own = this.ledger.ownStatus(this.nowSec());
    if (own !== 'ok') {
      if (!TERMINAL.includes(o.task.state)) o.task.advance('canceled', this.nowSec(), own === 'revoked' ? 'own_key_revoked' : 'own_key_expired');
      throw new StateError(own === 'revoked' ? 'X_OWN_KEY_REVOKED' : 'X_OWN_KEY_EXPIRED');
    }
    if (isExpired(h.created, h.ttl, this.nowSec())) {
      if (!TERMINAL.includes(o.task.state)) o.task.advance('canceled', this.nowSec(), 'expired');
      if (resume) this.#log.emit('send.expired', this.name, { id: short(outId), tries: o.retry?.tries ?? 0 });
      throw new StateError('X_EXPIRED_BEFORE_SEND');
    }
    if (this.ledger.get(o.peerSig)?.verified === false) throw new StateError('X_PEER_UNVERIFIED');
    const pe = this.ledger.get(o.peerSig);
    if (pe && (pe.revoked || (pe.expires !== null && this.nowSec() >= pe.expires))) {
      if (!TERMINAL.includes(o.task.state)) o.task.advance(o.task.role === 'requester' ? 'canceled' : 'rejected', this.nowSec(), pe.revoked ? 'peer_revoked' : 'peer_expired');
      throw new Reject(pe.revoked ? 'E_SENDER_REVOKED' : 'E_SENDER_EXPIRED', 'peer link is not valid');
    }
    if (!resume) {
      this.#gate.consume(outId, o.digest);
      o.task.advance('approved', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
    } else if (o.task.state !== 'approved') {
      o.task.advance('approved', this.nowSec());
      this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
    }
    const lu = this.#log.unwritable;
    if (lu) throw lu;
    const maybeSent = resume || (o.retry?.tries ?? 0) > 0;
    const entry = this.ledger.get(o.peerSig);
    const target = entry ? this.#dir.resolve(entry.inbox) : undefined;
    const r = target ? await target.put(o.sealed.bytes) : ({ ok: false, code: 'E_RECIPIENT' } as const);
    if (o.task.state !== 'approved') {
      o.retry = undefined;
      this.#log.emit('send.settled', this.name, { id: short(outId), state: o.task.state, code: r.ok ? 'ok' : r.code });
      return;
    }
    const delivered = r.ok || (maybeSent && r.code === 'E_DUPLICATE');
    if (!delivered) {
      if ('transient' in r && r.transient) {
        const tries = (o.retry?.tries ?? 0) + 1;
        const wait = Math.min(this.#retryCfg.maxSec, this.#retryCfg.baseSec * 2 ** Math.min(tries - 1, 20));
        o.retry = { tries, nextAt: this.nowSec() + wait, lastCode: r.relayCode ?? r.code };
        this.#log.emit('send.retry', this.name, { id: short(outId), tries, wait_sec: wait, code: r.code, ...(r.relayCode ? { relay_code: r.relayCode } : {}) });
        return;
      }
      o.retry = undefined;
      o.task.advance('canceled', this.nowSec(), `${maybeSent ? 'relay_refused_after_wait' : 'relay_refused'}:${r.relayCode ?? r.code}`);
      this.#log.emit('send.fail', this.name, { id: short(outId), code: r.code, ...(r.relayCode ? { relay_code: r.relayCode } : {}) });
      this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
      return;
    }
    const tries = o.retry?.tries ?? 0;
    o.retry = undefined;
    o.task.advance(o.task.role === 'requester' ? 'submitted' : isDeclineHeader(h) ? h.state : 'completed', this.nowSec());
    this.#log.emit('send', this.name, { id: short(outId), to: short(o.peerSig), size: o.sealed.bytes.length, ...(tries > 0 || resume ? { retried: tries } : {}), ...(!r.ok ? { dup: true } : {}) });
    this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state });
  }

  async retryPending(): Promise<number> {
    if (this.#log.unwritable) return 0;
    let n = 0;
    for (const [id, o] of [...this.#out]) {
      if (!this.#awaiting(o) || this.#sending.has(id)) continue;
      if (isExpired(o.sealed.header.created, o.sealed.header.ttl, this.nowSec())) {
        try { await this.send(id); } catch (e) { this.reportError('retry', e); }
        n++; continue;
      }
      if (this.nowSec() < (o.retry?.nextAt ?? 0)) continue;
      try { await this.send(id); } catch (e) {
        this.reportError('retry', e);
        if (this.#log.unwritable) break;
        if (!(e instanceof StateError || e instanceof Reject)) { o.retry = { tries: (o.retry?.tries ?? 0) + 1, nextAt: this.nowSec() + this.#retryCfg.maxSec, lastCode: 'error' }; n++; continue; }
        if (!TERMINAL.includes(o.task.state)) { o.task.advance('canceled', this.nowSec(), String((e as { code?: string }).code ?? 'error')); this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state }); }
      }
      n++;
    }
    return n;
  }

  async sendApproved(): Promise<{ id: string; outcome?: SendOutcome; error?: string }[]> {
    const done: { id: string; outcome?: SendOutcome; error?: string }[] = [];
    if (this.#log.unwritable) return done;
    for (const [id, o] of [...this.#out]) {
      if (o.supersededBy || this.#sending.has(id) || this.#gate.status(id) !== 'approved') continue;
      try { await this.send(id); done.push({ id, outcome: this.sendOutcome(id) }); }
      catch (e) {
        this.reportError('send', e);
        if (this.#log.unwritable) break;
        const code = String((e as { code?: string }).code ?? 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40);
        if (e instanceof StateError || e instanceof Reject) {
          if (!TERMINAL.includes(o.task.state)) {
            const to = o.task.role === 'responder' && o.task.state === 'input-required' ? 'rejected' : 'canceled';
            try { o.task.advance(to, this.nowSec(), code); this.#log.emit('task.state', this.name, { task: short(o.task.id), state: o.task.state }); } catch { /* 遷移できない状態は、そのまま */ }
          }
          this.#gate.close(id, code);
        }
        done.push({ id, outcome: this.sendOutcome(id), error: code });
      }
    }
    return done;
  }

  outboundIds(): string[] { return [...this.#out.keys()]; }
  outboundInfo(outId: string): { peer: string; kind: string; created: number; role: string; state: string } | undefined {
    const o = this.#out.get(outId);
    return o ? { peer: o.peerSig, kind: String(o.sealed.header.kind), created: o.sealed.header.created, role: o.task.role, state: o.task.state } : undefined;
  }

  async pump(limit = PUMP_LIMIT): Promise<{ accepted: number; rejected: number; held?: number }> {
    this.syncApprovals();
    if (this.#quietUntil > this.nowSec() + this.#heldPollSec) this.#quietUntil = this.nowSec() + this.#heldPollSec;
    if (this.#heldPollSec > 0 && this.nowSec() < this.#quietUntil) return { accepted: 0, rejected: 0, ...(this.#held.size > 0 ? { held: this.#held.size } : {}) };
    const items = await this.inbox.fetch(this.identity.pub.sig, limit);
    let accepted = 0, rejected = 0;
    const held: InboxItem[] = [];
    const seenIds = new Set<string>();
    for (const it of items) {
      seenIds.add(it.id);
      if (this.#held.has(it.id) && this.#unknownSender(it.bytes)) { held.push(it); continue; }
      const v = this.receive(it.bytes);
      if (!v.ok && v.code === 'E_SENDER_UNKNOWN') {
        if (!this.#held.has(it.id)) { this.#held.set(it.id, this.nowSec()); this.#log.emit('recv.held', this.name, { id: short(it.id) }); }
        held.push(it); continue;
      }
      this.#held.delete(it.id);
      try {
        if (v.ok) { accepted++; await this.dispatch(v.accepted!); } else rejected++;
      } catch (e) { this.reportError('dispatch', e); }
      await this.inbox.ack(this.identity.pub.sig, [it.id], v.ok ? 'accepted' : 'rejected');
    }
    if (held.length > HOLD_MAX) {
      const drop = [...held].sort((a, b) => a.storedAt - b.storedAt).slice(0, held.length - HOLD_MAX);
      for (const it of drop) { this.#held.delete(it.id); this.#log.emit('recv.held_dropped', this.name, { id: short(it.id) }); }
      await this.inbox.ack(this.identity.pub.sig, drop.map((x) => x.id), 'rejected');
      rejected += drop.length;
    }
    if (items.length < limit) for (const id of [...this.#held.keys()]) if (!seenIds.has(id)) this.#held.delete(id);
    if (items.length > 0 && accepted + rejected === 0) this.#quietUntil = this.nowSec() + this.#heldPollSec;
    const nHeld = Math.min(held.length, HOLD_MAX);
    return { accepted, rejected, ...(nHeld > 0 ? { held: nHeld } : {}) };
  }
  #unknownSender(bytes: Uint8Array): boolean {
    try { return !this.ledger.get(parseWire(bytes).wire.h.from); } catch { return false; }
  }
  wake(): void { this.#quietUntil = 0; }
  heldCount(): number { return this.#held.size; }
}
