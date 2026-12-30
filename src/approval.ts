import { StateError } from './errors.ts';
import type { EventLog } from './log.ts';
import { short } from './log.ts';
import type { StateStore } from './state.ts';

export interface PendingView { id: string; peer: string; digest: string; preview: string; status: 'pending' | 'approved' | 'denied' | 'consumed' }
interface Rec extends PendingView {}

export interface OwnerChannel {
  list(): PendingView[];
  approve(id: string, presentedDigest: string): void;
  deny(id: string): void;
  cancel(id: string): void;
}

export class ApprovalGate {
  #recs = new Map<string, Rec>();
  #log: EventLog;
  #node: string;
  #channelIssued = false;
  #store: StateStore | null;
  #auto: boolean;
  constructor(node: string, log: EventLog, store: StateStore | null = null, o: { auto?: boolean } = {}) {
    this.#node = node; this.#log = log; this.#store = store; this.#auto = o.auto === true;
    if (store) {
      for (const a of store.loadApprovals()) {
        let status = a.status;
        if (!this.#auto && status === 'approved') {
          status = 'pending';
          store.saveApproval({ ...a, status });
          log.emit('approval.reset', node, { id: short(a.id) });
        } else if (this.#auto && status === 'pending') {
          status = 'approved';
          store.saveApproval({ ...a, status });
          log.emit('approval.grant', node, { id: short(a.id), by: 'auto' });
        }
        this.#recs.set(a.id, { ...a, status });
      }
    }
  }
  get auto(): boolean { return this.#auto; }
  #save(r: Rec): void { this.#store?.saveApproval({ id: r.id, peer: r.peer, digest: r.digest, preview: r.preview, status: r.status }); }
  has(id: string): boolean { return this.#recs.has(id); }

  closeOrphans(known: ReadonlySet<string>): number {
    let n = 0;
    for (const r of this.#recs.values()) {
      if ((r.status === 'pending' || r.status === 'approved') && !known.has(r.id)) {
        r.status = 'denied'; this.#save(r); n++;
        this.#log.emit('approval.close', this.#node, { id: short(r.id), why: 'orphan' });
      }
    }
    return n;
  }

  submit(id: string, peer: string, digest: string, preview: string, o: { preApproved?: boolean } = {}): void {
    const granted = this.#auto || o.preApproved === true;
    const rec: Rec = { id, peer, digest, preview, status: granted ? 'approved' : 'pending' };
    this.#recs.set(id, rec); this.#save(rec);
    this.#log.emit('approval.request', this.#node, { id: short(id), digest: short(digest) });
    if (granted) this.#log.emit('approval.grant', this.#node, { id: short(id), by: this.#auto ? 'auto' : 'decline' });
  }
  close(id: string, why: string): boolean {
    const r = this.#recs.get(id);
    if (!r || (r.status !== 'pending' && r.status !== 'approved')) return false;
    r.status = 'denied'; this.#save(r);
    this.#log.emit('approval.close', this.#node, { id: short(id), why: why.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40) });
    return true;
  }
  list(): PendingView[] { return [...this.#recs.values()].map((r) => ({ ...r })); }
  status(id: string): PendingView['status'] | undefined { return this.#recs.get(id)?.status; }

  ownerChannel(): OwnerChannel {
    if (this.#channelIssued) throw new StateError('X_NOT_APPROVED', 'owner channel already issued');
    this.#channelIssued = true;
    return {
      list: () => [...this.#recs.values()].map((r) => ({ ...r })),
      approve: (id, presentedDigest) => {
        const r = this.#recs.get(id);
        if (!r || r.status !== 'pending') throw new StateError('X_NOT_APPROVED', 'nothing pending');
        if (presentedDigest !== r.digest) throw new StateError('X_APPROVAL_MISMATCH');
        r.status = 'approved'; this.#save(r);
        this.#log.emit('approval.grant', this.#node, { id: short(id) });
      },
      deny: (id) => {
        const r = this.#recs.get(id);
        if (!r || r.status !== 'pending') throw new StateError('X_NOT_APPROVED', 'nothing pending');
        r.status = 'denied'; this.#save(r);
        this.#log.emit('approval.deny', this.#node, { id: short(id) });
      },
      cancel: (id) => {
        const r = this.#recs.get(id);
        if (!r || r.status !== 'approved') throw new StateError('X_NOT_APPROVED', 'nothing to cancel');
        r.status = 'denied'; this.#save(r);
        this.#log.emit('approval.cancel', this.#node, { id: short(id) });
      },
    };
  }

  consume(id: string, digest: string): void {
    const r = this.#recs.get(id);
    if (!r) throw new StateError('X_NOT_APPROVED', 'no record');
    if (r.status === 'consumed') throw new StateError('X_APPROVAL_USED');
    if (r.status !== 'approved') throw new StateError('X_NOT_APPROVED', r.status);
    if (r.digest !== digest) throw new StateError('X_APPROVAL_MISMATCH');
    r.status = 'consumed'; this.#save(r);
  }
}
