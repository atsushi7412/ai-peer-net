import { DatabaseSync } from 'node:sqlite';
import { Reject, type RejectCode } from './errors.ts';
import { parseWire } from './envelope.ts';
import { INBOX_MAX_PER_RECIPIENT, MAX_WIRE_BYTES, isExpired } from './limits.ts';
import type { Clock } from './clock.ts';
import { EventLog, short } from './log.ts';
import type { AckOutcome, DeletionRecord, Inbox, InboxItem, PutResult } from './inbox.ts';

export class SqliteInbox implements Inbox {
  readonly name: string;
  #db: DatabaseSync;
  #clock: Clock;
  #log: EventLog;
  constructor(name: string, clock: Clock, log: EventLog, path = ':memory:') {
    this.name = name; this.#clock = clock; this.#log = log;
    this.#db = new DatabaseSync(path);
    if (path !== ':memory:') this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, to_sig TEXT NOT NULL, bytes BLOB NOT NULL, stored_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, seq INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS items_to ON items (to_sig, seq);
      CREATE TABLE IF NOT EXISTS deleted (id TEXT NOT NULL, to_sig TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    `);
    const cols = this.#db.prepare('PRAGMA table_info(deleted)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'outcome')) this.#db.exec('ALTER TABLE deleted ADD COLUMN outcome TEXT');
    const r = this.#db.prepare("SELECT v FROM meta WHERE k = 'seq'").get() as { v: number } | undefined;
    this.#seq = r ? Number(r.v) : Number((this.#db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM items').get() as { m: number }).m);
  }
  #seq = 0;
  #nextSeq(): number { this.#seq++; this.#db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('seq', ?)").run(this.#seq); return this.#seq; }

  async put(bytes: Uint8Array): Promise<PutResult> {
    try {
      if (bytes.length > MAX_WIRE_BYTES) throw new Reject('E_TOO_LARGE');
      const { wire, id } = parseWire(bytes);
      const now = this.#clock.nowSec();
      const expiresAt = wire.h.created + wire.h.ttl;
      if (isExpired(wire.h.created, wire.h.ttl, now)) throw new Reject('E_EXPIRED');
      if (this.#db.prepare('SELECT 1 AS x FROM items WHERE id = ?').get(id) !== undefined) throw new Reject('E_DUPLICATE');
      const n = Number((this.#db.prepare('SELECT COUNT(*) AS n FROM items WHERE to_sig = ?').get(wire.h.to) as { n: number }).n);
      if (n >= INBOX_MAX_PER_RECIPIENT) throw new Reject('E_INBOX_FULL');
      this.#db.prepare('INSERT INTO items (id, to_sig, bytes, stored_at, expires_at, seq) VALUES (?, ?, ?, ?, ?, ?)').run(id, wire.h.to, Buffer.from(bytes), now, expiresAt, this.#nextSeq());
      this.#log.emit('inbox.put', this.name, { id: short(id), to: short(wire.h.to), size: bytes.length });
      return { ok: true, id };
    } catch (e) {
      if (!(e instanceof Reject)) throw e;
      this.#log.emit('inbox.reject', this.name, { code: e.code, size: bytes.length });
      return { ok: false, code: e.code as RejectCode };
    }
  }
  async fetch(to: string, limit: number): Promise<InboxItem[]> {
    const rows = this.#db.prepare('SELECT * FROM items WHERE to_sig = ? ORDER BY seq LIMIT ?').all(to, Math.max(0, Math.floor(limit))) as any[];
    const out = rows.map((r) => ({ id: r.id as string, to: r.to_sig as string, bytes: Buffer.from(r.bytes), storedAt: Number(r.stored_at), expiresAt: Number(r.expires_at) }));
    this.#log.emit('inbox.fetch', this.name, { to: short(to), n: out.length });
    return out;
  }
  async ack(to: string, ids: string[], outcome?: AckOutcome): Promise<number> {
    let n = 0;
    const now = this.#clock.nowSec();
    for (const id of ids) {
      const r = this.#db.prepare('DELETE FROM items WHERE id = ? AND to_sig = ?').run(id, to);
      if (Number(r.changes) > 0) { this.#db.prepare('INSERT INTO deleted (id, to_sig, reason, at, outcome) VALUES (?, ?, ?, ?, ?)').run(id, to, 'ack', now, outcome ?? null); n++; }
    }
    this.#log.emit('inbox.ack', this.name, { to: short(to), n });
    return n;
  }
  async purgeExpired(): Promise<number> {
    const now = this.#clock.nowSec();
    const rows = this.#db.prepare('SELECT id, to_sig FROM items WHERE expires_at <= ?').all(now) as { id: string; to_sig: string }[];
    for (const r of rows) {
      this.#db.prepare('DELETE FROM items WHERE id = ?').run(r.id);
      this.#db.prepare('INSERT INTO deleted (id, to_sig, reason, at) VALUES (?, ?, ?, ?)').run(r.id, r.to_sig, 'expired', now);
    }
    this.#log.emit('inbox.expire', this.name, { n: rows.length });
    return rows.length;
  }
  _dump(): { items: InboxItem[]; deleted: DeletionRecord[] } {
    const items = (this.#db.prepare('SELECT * FROM items ORDER BY seq').all() as any[]).map((r) => ({ id: r.id, to: r.to_sig, bytes: Buffer.from(r.bytes), storedAt: Number(r.stored_at), expiresAt: Number(r.expires_at) }));
    const deleted = (this.#db.prepare('SELECT * FROM deleted').all() as any[]).map((r) => ({ id: r.id, to: r.to_sig, reason: r.reason as 'ack' | 'expired', at: Number(r.at), ...(r.outcome ? { outcome: r.outcome as AckOutcome } : {}) }));
    return { items, deleted };
  }
  close(): void { this.#db.close(); }
}
