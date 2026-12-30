import { Reject, type RejectCode } from './errors.ts';
import { parseWire } from './envelope.ts';
import { INBOX_MAX_PER_RECIPIENT, MAX_WIRE_BYTES, isExpired } from './limits.ts';
import type { Clock } from './clock.ts';
import { EventLog, short } from './log.ts';

export interface InboxItem { id: string; to: string; bytes: Buffer; storedAt: number; expiresAt: number }
export type PutResult = { ok: true; id: string } | { ok: false; code: RejectCode; relayCode?: string; transient?: true };
export type AckOutcome = 'accepted' | 'rejected';
export interface DeletionRecord { id: string; to: string; reason: 'ack' | 'expired'; at: number; outcome?: AckOutcome }

export interface Inbox {
  put(bytes: Uint8Array): Promise<PutResult>;
  fetch(to: string, limit: number): Promise<InboxItem[]>;
  ack(to: string, ids: string[], outcome?: AckOutcome): Promise<number>;
  purgeExpired(): Promise<number>;
}

export class MemoryInbox implements Inbox {
  readonly name: string;
  #items = new Map<string, InboxItem>();
  #deleted: DeletionRecord[] = [];
  #clock: Clock;
  #log: EventLog;
  constructor(name: string, clock: Clock, log: EventLog) { this.name = name; this.#clock = clock; this.#log = log; }

  async put(bytes: Uint8Array): Promise<PutResult> {
    try {
      if (bytes.length > MAX_WIRE_BYTES) throw new Reject('E_TOO_LARGE');
      const { wire, id } = parseWire(bytes);
      const now = this.#clock.nowSec();
      const expiresAt = wire.h.created + wire.h.ttl;
      if (isExpired(wire.h.created, wire.h.ttl, now)) throw new Reject('E_EXPIRED');
      if (this.#items.has(id)) throw new Reject('E_DUPLICATE');
      let n = 0;
      for (const it of this.#items.values()) if (it.to === wire.h.to) n++;
      if (n >= INBOX_MAX_PER_RECIPIENT) throw new Reject('E_INBOX_FULL');
      this.#items.set(id, { id, to: wire.h.to, bytes: Buffer.from(bytes), storedAt: now, expiresAt });
      this.#log.emit('inbox.put', this.name, { id: short(id), to: short(wire.h.to), size: bytes.length });
      return { ok: true, id };
    } catch (e) {
      if (!(e instanceof Reject)) throw e;
      this.#log.emit('inbox.reject', this.name, { code: e.code, size: bytes.length });
      return { ok: false, code: e.code };
    }
  }
  async fetch(to: string, limit: number): Promise<InboxItem[]> {
    const out = [...this.#items.values()].filter((i) => i.to === to).sort((a, b) => a.storedAt - b.storedAt).slice(0, limit);
    this.#log.emit('inbox.fetch', this.name, { to: short(to), n: out.length });
    return out;
  }
  async ack(to: string, ids: string[], outcome?: AckOutcome): Promise<number> {
    let n = 0;
    for (const id of ids) {
      const it = this.#items.get(id);
      if (it && it.to === to) {
        this.#items.delete(id);
        this.#deleted.push({ id, to, reason: 'ack', at: this.#clock.nowSec(), ...(outcome ? { outcome } : {}) });
        n++;
      }
    }
    this.#log.emit('inbox.ack', this.name, { to: short(to), n });
    return n;
  }
  async purgeExpired(): Promise<number> {
    const now = this.#clock.nowSec();
    let n = 0;
    for (const it of [...this.#items.values()]) {
      if (now >= it.expiresAt) {
        this.#items.delete(it.id);
        this.#deleted.push({ id: it.id, to: it.to, reason: 'expired', at: now });
        n++;
      }
    }
    this.#log.emit('inbox.expire', this.name, { n });
    return n;
  }
  _dump(): { items: InboxItem[]; deleted: DeletionRecord[] } {
    return { items: [...this.#items.values()], deleted: [...this.#deleted] };
  }
}
