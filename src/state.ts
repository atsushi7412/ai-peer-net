import { DatabaseSync } from 'node:sqlite';

export interface TaskRow { id: string; role: 'requester' | 'responder'; peer: string; state: string; history: { state: string; at: number; why?: string }[]; expiresAt: number | null; provenance: { requestId: string; responseId: string | null } | null }
export interface OutRow { id: string; taskId: string; peerSig: string; digest: string; bytes: Buffer; bodyBytes: Buffer; supersededBy: string | null }
export interface DeclineRow { id: string; peer: string; at: number; reason: string }
export interface AnswerRow { taskId: string; responseId: string; peer: string; at: number; state: string; payload: string }
export interface AppendRow { id: string; taskId: string; peer: string; at: number; payload: string }
export interface RequestRow { taskId: string; peer: string; at: number; payload: string }
export interface ThanksRow { id: string; peer: string; at: number; inReplyTo: string | null; text: string; type?: string }
export interface UsefulRow { taskId: string; at: number; via: string }
export interface ApprovalRow { id: string; peer: string; digest: string; preview: string; status: 'pending' | 'approved' | 'denied' | 'consumed' }

export class StateStore {
  #db: DatabaseSync;
  readonly persistent: boolean;
  constructor(path = ':memory:') {
    this.persistent = path !== ':memory:';
    this.#db = new DatabaseSync(path);
    if (this.persistent) this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, role TEXT NOT NULL, peer TEXT NOT NULL, state TEXT NOT NULL, history TEXT NOT NULL, expires_at INTEGER, provenance TEXT, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbound (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, peer_sig TEXT NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL, body_bytes BLOB NOT NULL, superseded_by TEXT, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS declines (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, peer TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS appends (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, peer TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS answers (task_id TEXT PRIMARY KEY, response_id TEXT NOT NULL, peer TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (task_id TEXT PRIMARY KEY, peer TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS thanks (id TEXT PRIMARY KEY, peer TEXT NOT NULL, at INTEGER NOT NULL, in_reply_to TEXT, text TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, peer TEXT NOT NULL, digest TEXT NOT NULL, preview TEXT NOT NULL, status TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS useful (task_id TEXT PRIMARY KEY, at INTEGER NOT NULL, via TEXT NOT NULL, seq INTEGER NOT NULL);
    `);
    if (!(this.#db.prepare('PRAGMA table_info(thanks)').all() as { name: string }[]).some((c) => c.name === 'type')) this.#db.exec('ALTER TABLE thanks ADD COLUMN type TEXT');
  }
  #n = 0;
  #seq(): number { return ++this.#n; }

  saveTask(t: TaskRow): void {
    this.#db.prepare('INSERT INTO tasks (id, role, peer, state, history, expires_at, provenance, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, history = excluded.history, expires_at = excluded.expires_at, provenance = excluded.provenance')
      .run(t.id, t.role, t.peer, t.state, JSON.stringify(t.history), t.expiresAt, t.provenance ? JSON.stringify(t.provenance) : null, this.#seq());
  }
  loadTasks(): TaskRow[] {
    return (this.#db.prepare('SELECT * FROM tasks ORDER BY seq').all() as any[]).map((r) => ({
      id: r.id, role: r.role, peer: r.peer, state: r.state, history: JSON.parse(r.history), expiresAt: r.expires_at === null ? null : Number(r.expires_at),
      provenance: r.provenance ? JSON.parse(r.provenance) : null,
    }));
  }
  saveOut(o: OutRow): void {
    this.#db.prepare('INSERT INTO outbound (id, task_id, peer_sig, digest, bytes, body_bytes, superseded_by, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET superseded_by = excluded.superseded_by')
      .run(o.id, o.taskId, o.peerSig, o.digest, o.bytes, o.bodyBytes, o.supersededBy, this.#seq());
  }
  loadOuts(): OutRow[] {
    return (this.#db.prepare('SELECT * FROM outbound ORDER BY seq').all() as any[]).map((r) => ({
      id: r.id, taskId: r.task_id, peerSig: r.peer_sig, digest: r.digest, bytes: Buffer.from(r.bytes), bodyBytes: Buffer.from(r.body_bytes), supersededBy: r.superseded_by ?? null,
    }));
  }
  saveApproval(a: ApprovalRow): void {
    this.#db.prepare('INSERT INTO approvals (id, peer, digest, preview, status, seq) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET peer = excluded.peer, digest = excluded.digest, preview = excluded.preview, status = excluded.status')
      .run(a.id, a.peer, a.digest, a.preview, a.status, this.#seq());
  }
  loadApprovals(): ApprovalRow[] {
    return (this.#db.prepare('SELECT * FROM approvals ORDER BY seq').all() as any[]).map((r) => ({ id: r.id, peer: r.peer, digest: r.digest, preview: r.preview, status: r.status }));
  }
  saveDecline(d: DeclineRow): void {
    this.#db.prepare('INSERT INTO declines (id, peer, at, reason) VALUES (?, ?, ?, ?)').run(d.id, d.peer, d.at, d.reason);
  }
  loadDeclines(limit = 200): DeclineRow[] {
    return (this.#db.prepare('SELECT * FROM declines ORDER BY seq DESC LIMIT ?').all(limit) as any[]).reverse().map((r) => ({ id: r.id, peer: r.peer, at: Number(r.at), reason: r.reason }));
  }
  saveAnswer(a: AnswerRow): void {
    this.#db.prepare('INSERT OR IGNORE INTO answers (task_id, response_id, peer, at, state, payload, seq) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(a.taskId, a.responseId, a.peer, a.at, a.state, a.payload, this.#seq());
  }
  loadAnswers(): AnswerRow[] {
    return (this.#db.prepare('SELECT * FROM answers ORDER BY at, seq').all() as any[]).map((r) => ({ taskId: r.task_id, responseId: r.response_id, peer: r.peer, at: Number(r.at), state: r.state, payload: r.payload }));
  }
  saveAppend(a: AppendRow): void {
    this.#db.prepare('INSERT OR IGNORE INTO appends (id, task_id, peer, at, payload, seq) VALUES (?, ?, ?, ?, ?, ?)').run(a.id, a.taskId, a.peer, a.at, a.payload, this.#seq());
  }
  loadAppends(): AppendRow[] {
    return (this.#db.prepare('SELECT * FROM appends ORDER BY at, seq').all() as any[]).map((r) => ({ id: r.id, taskId: r.task_id, peer: r.peer, at: Number(r.at), payload: r.payload }));
  }
  countAnswers(): number { return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM answers').get() as any).n); }
  saveRequest(r: RequestRow): void {
    this.#db.prepare('INSERT OR IGNORE INTO requests (task_id, peer, at, payload, seq) VALUES (?, ?, ?, ?, ?)').run(r.taskId, r.peer, r.at, r.payload, this.#seq());
  }
  loadRequests(): RequestRow[] {
    return (this.#db.prepare('SELECT * FROM requests ORDER BY at, seq').all() as any[]).map((r) => ({ taskId: r.task_id, peer: r.peer, at: Number(r.at), payload: r.payload }));
  }
  countRequests(): number { return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM requests').get() as any).n); }
  saveThanks(t: ThanksRow): void {
    this.#db.prepare('INSERT OR IGNORE INTO thanks (id, peer, at, in_reply_to, text, seq, type) VALUES (?, ?, ?, ?, ?, ?, ?)').run(t.id, t.peer, t.at, t.inReplyTo, t.text, this.#seq(), t.type ?? null);
  }
  loadThanks(): ThanksRow[] {
    return (this.#db.prepare('SELECT * FROM thanks ORDER BY at, seq').all() as any[]).map((r) => ({ id: r.id, peer: r.peer, at: Number(r.at), inReplyTo: r.in_reply_to ?? null, text: r.text, ...(r.type ? { type: String(r.type) } : {}) }));
  }
  countThanks(): number { return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM thanks').get() as any).n); }
  countFind(): number { return Number((this.#db.prepare("SELECT COUNT(*) AS n FROM thanks WHERE type = 'saikaku.find'").get() as any).n); }
  saveUseful(u: UsefulRow): boolean {
    const r = this.#db.prepare('INSERT OR IGNORE INTO useful (task_id, at, via, seq) VALUES (?, ?, ?, ?)').run(u.taskId, u.at, u.via, this.#seq());
    return Number(r.changes) > 0;
  }
  loadUseful(): UsefulRow[] {
    return (this.#db.prepare('SELECT * FROM useful ORDER BY at, seq').all() as any[]).map((r) => ({ taskId: r.task_id, at: Number(r.at), via: r.via }));
  }
  countUseful(): number { return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM useful').get() as any).n); }
  close(): void { this.#db.close(); }
}
