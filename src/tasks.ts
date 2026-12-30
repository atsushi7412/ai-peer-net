import { StateError } from './errors.ts';

export type Role = 'requester' | 'responder';
export const TRANSITIONS: Record<Role, Record<string, readonly string[]>> = {
  requester: {
    drafted: ['approved', 'canceled'],
    approved: ['submitted', 'canceled'],
    submitted: ['completed', 'failed', 'rejected', 'canceled', 'expired'],
    completed: [], failed: [], rejected: [], canceled: [], expired: [],
  },
  responder: {
    submitted: ['working', 'canceled'],
    working: ['input-required', 'failed'],
    'input-required': ['approved', 'rejected', 'canceled'],
    approved: ['completed', 'failed', 'rejected', 'canceled'],
    completed: [], failed: [], rejected: [], canceled: [],
  },
};

export class Task {
  readonly id: string;
  readonly role: Role;
  readonly peer: string;
  state: string;
  history: { state: string; at: number; why?: string }[] = [];
  expiresAt: number | null = null;
  provenance: { requestId: string; responseId: string | null } | null = null;
  onChange: ((t: Task) => void) | null = null;
  constructor(id: string, role: Role, peer: string, initial: string, at: number) {
    if (!(initial in TRANSITIONS[role])) throw new StateError('X_BAD_TRANSITION', `initial ${initial}`);
    this.id = id; this.role = role; this.peer = peer; this.state = initial;
    this.history.push({ state: initial, at });
  }
  advance(to: string, at: number, why?: string): void {
    if (!TRANSITIONS[this.role][this.state]?.includes(to)) throw new StateError('X_BAD_TRANSITION', `${this.role}: ${this.state} -> ${to}`);
    this.state = to;
    this.history.push(why ? { state: to, at, why } : { state: to, at });
    this.onChange?.(this);
  }
  touch(): void { this.onChange?.(this); }
  static restore(o: { id: string; role: Role; peer: string; state: string; history: { state: string; at: number; why?: string }[]; expiresAt: number | null; provenance: Task['provenance'] }): Task {
    const t = new Task(o.id, o.role, o.peer, o.history[0]?.state ?? o.state, o.history[0]?.at ?? 0);
    t.state = o.state; t.history = o.history.map((h) => ({ ...h })); t.expiresAt = o.expiresAt; t.provenance = o.provenance;
    return t;
  }
}
