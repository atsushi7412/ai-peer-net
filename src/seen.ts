import { DatabaseSync } from 'node:sqlite';

export class SeenStore {
  #db: DatabaseSync;
  constructor(path = ':memory:') {
    this.#db = new DatabaseSync(path);
    if (path !== ':memory:') this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, exp INTEGER NOT NULL)');
    this.#db.exec('CREATE TABLE IF NOT EXISTS seen_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
  }
  maxNow(): number {
    const r = this.#db.prepare("SELECT v FROM seen_meta WHERE k = 'max_now'").get() as { v: number } | undefined;
    return r ? Number(r.v) : 0;
  }
  has(id: string): boolean {
    return this.#db.prepare('SELECT 1 AS x FROM seen WHERE id = ?').get(id) !== undefined;
  }
  mark(id: string, expSec: number, nowSec?: number): void {
    this.#db.prepare('INSERT OR IGNORE INTO seen (id, exp) VALUES (?, ?)').run(id, expSec);
    if (nowSec !== undefined && nowSec > this.maxNow()) this.#db.prepare("INSERT OR REPLACE INTO seen_meta (k, v) VALUES ('max_now', ?)").run(nowSec);
  }
  purge(nowSec: number): number {
    if (nowSec > this.maxNow()) this.#db.prepare("INSERT OR REPLACE INTO seen_meta (k, v) VALUES ('max_now', ?)").run(nowSec);
    return Number(this.#db.prepare('DELETE FROM seen WHERE exp < ?').run(Math.max(nowSec, this.maxNow())).changes);
  }
  count(): number { return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM seen').get() as { n: number }).n); }
  close(): void { this.#db.close(); }
}
