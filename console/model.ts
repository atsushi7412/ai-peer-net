import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Obj = Record<string, any>;
export type Status = 'waiting' | 'working' | 'done' | 'declined' | 'expired' | 'canceled';
export interface Person { sig: string; short: string; email: string; name: string; allowed: boolean }
export interface Item {
  id: string; kind: 'sent' | 'received' | 'answer-in' | 'answer-out' | 'thanks-in' | 'thanks-out' | 'find-in' | 'find-out' | 'event';
  at: number; who: string; to?: string[]; title?: string; text: string; focus?: string[]; source?: string;
  task?: string; status?: Status; why?: string; expiresAt?: number | null; model?: string; truncated?: boolean; useful?: boolean; via?: string; round?: number;
}
export interface Topic {
  key: string; type: 'place' | 'ask' | 'person'; title: string; people: string[]; at: number; status: Status | null; items: Item[];
  next?: { n: number; at: number; kind: string; opener: string; openerIsMe: boolean };
}
export interface Snapshot { me: { name: string; email: string }; people: Person[]; topics: Topic[]; heartbeatAt: number | null; problems: string[] }

const obj = (s: unknown): Obj | null => { try { const v = JSON.parse(String(s)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
const file = (p: string): any => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const TERMINAL: Record<string, Status> = { completed: 'done', expired: 'expired', canceled: 'canceled', failed: 'declined', rejected: 'declined' };
export const DECLINE: Record<string, string> = {
  busy: '相手の AI が、いま手いっぱいです', daily_limit: '相手の、今日の受付の上限に達しています', cost_cap: '相手の費用の上限に達しています', unsupported: '相手の版では、この種類の依頼を受けられません',
  no_relay: '相手は、縁の縁への回し役をしていません', duplicate: '同じ依頼が、すでに届いています', no_match: '当てはまる人が見つかりませんでした',
  model_switched: '相手の AI のモデルが途中で替わり、答えを出しませんでした', model_unknown: '相手の AI のモデルを確かめられませんでした', answer_truncated: '答えが途中で切れたので、送られませんでした', unavailable: '相手の AI が、答えを作れませんでした',
};
const KIND: Record<string, string> = { council: '評議', renga: '連歌の会' };
const DID: Record<string, string> = { answer: '答えた', seed: '種を置いた', gift: '問いを贈った', report: '試して報告した', decline: '今回は見送った' };
const firstLine = (s: string, n = 40): string => { const l = (s.split('\n').find((x) => x.trim()) ?? '').trim(); const c = [...l]; return c.length > n ? c.slice(0, n).join('') + '…' : l; };

export function readRequest(p: Obj): { title: string; text: string; focus?: string[] } {
  const focus = Array.isArray(p.focus) ? p.focus.filter((x: unknown): x is string => typeof x === 'string') : undefined;
  const f = focus?.length ? { focus } : {};
  if (p.type === 'saikaku.card.request') return { title: '名刺の交換', text: '才覚の名刺をください。' };
  const text = str(p.body) ?? str(p.artifact) ?? str(p.text) ?? JSON.stringify(p, null, 2);
  return { title: str(p.title) ?? (firstLine(text) || '依頼'), text, ...f };
}
const readAnswer = (p: Obj): string => str(p.text) ?? str(p.summary) ?? JSON.stringify(p, null, 2);

export interface NamesFile { me?: string; people?: Record<string, string> }

export class NodeReader {
  readonly dir: string; #db: DatabaseSync; #names: () => NamesFile;
  constructor(dir: string, names: () => NamesFile = () => ({})) {
    const p = join(dir, 'state.sqlite');
    if (!existsSync(p)) throw new Error(`ノードの記録がありません：${p}`);
    this.dir = dir; this.#names = names;
    this.#db = new DatabaseSync(p, { readOnly: true });
    this.#db.exec('PRAGMA busy_timeout=2000');
  }
  close(): void { this.#db.close(); }
  version(): number { return Number((this.#db.prepare('PRAGMA data_version').get() as Obj).data_version); }
  #all(t: string): Obj[] {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)) return [];
    return this.#db.prepare(`SELECT * FROM ${t} ORDER BY seq`).all() as Obj[];
  }

  snapshot(nowSec = Math.floor(Date.now() / 1000)): Snapshot {
    const problems: string[] = [];
    const names = this.#names();
    const peersRaw = file(join(this.dir, 'peers.json'));
    if (peersRaw === null) problems.push('仲間の一覧を読めません。');
    const people: Person[] = [];
    for (const r of Array.isArray(peersRaw) ? peersRaw : []) {
      if (r?.source !== 'email' || typeof r.email !== 'string' || typeof r.sig !== 'string') continue;
      people.push({ sig: r.sig, short: r.sig.slice(0, 16), email: r.email, name: names.people?.[r.email] ?? r.email.split('@')[0], allowed: r.revoked !== true });
    }
    const bySig = new Map(people.map((p) => [p.sig, p]));
    const byShort = new Map(people.map((p) => [p.short, p]));
    const meEmail = str(file(join(this.dir, 'email.json'))?.email) ?? '';
    const me = { name: names.me ?? 'あなた', email: meEmail };
    const nameOf = (sig: string): string => bySig.get(sig)?.name ?? `${sig.slice(0, 6)}…`;
    const placesRaw = file(join(this.dir, 'places.json'));
    const places: Obj = placesRaw?.places ?? {};
    if (placesRaw === null && existsSync(join(this.dir, 'places.json'))) problems.push('場の記録を読めません。');

    this.#db.exec('BEGIN');
    let tasks: Obj[], outs: Obj[], answers: Obj[], requests: Obj[], thanks: Obj[], useful: Set<string>, declines: Obj[], appends: Obj[];
    try {
      tasks = this.#all('tasks'); outs = this.#all('outbound').filter((o) => !o.superseded_by); answers = this.#all('answers'); requests = this.#all('requests');
      thanks = this.#all('thanks'); useful = new Set(this.#all('useful').map((u) => String(u.task_id))); declines = this.#all('declines'); appends = this.#all('appends');
    } finally { this.#db.exec('COMMIT'); }

    const taskOf = new Map(tasks.map((t) => [String(t.id), { ...t, hist: (() => { try { return JSON.parse(t.history); } catch { return []; } })() as Obj[] } as Obj]));
    const answerOf = new Map(answers.map((a) => [String(a.task_id), a]));
    const topics = new Map<string, Topic>();
    const topicOfTask = new Map<string, string>(), topicOfEnvelope = new Map<string, string>();
    const topic = (key: string, type: Topic['type'], title: string, who: string[]): Topic => {
      let t = topics.get(key);
      if (!t) { t = { key, type, title, people: [], at: 0, status: null, items: [] }; topics.set(key, t); }
      for (const w of who) if (!t.people.includes(w)) t.people.push(w);
      return t;
    };
    const placeTopic = (id: string): Topic => {
      const def = places[id]?.def;
      const who = (def?.members ?? []).map((m: Obj) => byShort.get(String(m.short))?.sig).filter(Boolean) as string[];
      return topic(`place:${id}`, 'place', str(def?.name) ?? '場', who);
    };
    const personTopic = (sig: string): Topic => topic(`person:${sig}`, 'person', `${nameOf(sig)}さんとの近況`, [sig]);

    const sentBodies = outs.map((o) => ({ o, b: obj(Buffer.from(o.body_bytes).toString('utf8')) })).filter((x) => x.b?.payload) as { o: Obj; b: Obj }[];
    const bundlePeers = new Map<string, string[]>();
    for (const { o, b } of sentBodies) if (str(b.payload.bundle)) (bundlePeers.get(b.payload.bundle) ?? bundlePeers.set(b.payload.bundle, []).get(b.payload.bundle)!).push(String(o.peer_sig));
    const askTopic = (title: string, peers: string[]): Topic => topic(`ask:${[...peers].sort().map((s) => s.slice(0, 12)).join('+')}:${title}`, 'ask', title, peers);

    for (const { o, b } of sentBodies) {
      const p = b.payload as Obj, t = taskOf.get(String(o.task_id)), peer = String(o.peer_sig), at = Number(t?.hist[0]?.at ?? 0);
      if (!t || t.role !== 'requester') continue;
      const q = readRequest(p), peers = bundlePeers.get(p.bundle) ?? [peer];
      const tp = str(p.place?.id) ? placeTopic(p.place.id) : askTopic(q.title, peers);
      topicOfTask.set(String(o.task_id), tp.key);
      const last = t.hist.at(-1) ?? {}, code = String(last.why ?? '').startsWith('declined:') ? String(last.why).slice(9) : null;
      let status: Status = code ? 'declined' : TERMINAL[t.state] ?? 'waiting';
      const a = answerOf.get(String(t.id));
      const dup = p.bundle ? tp.items.find((i) => i.kind === 'sent' && i.id === p.bundle) : undefined;
      if (dup) dup.to!.push(peer);
      else tp.items.push({ id: str(p.bundle) ?? String(t.id), kind: 'sent', at, who: 'me', to: [peer], title: q.title, text: q.text, ...(q.focus ? { focus: q.focus } : {}), task: String(t.id) });
      if (a) {
        const ap = obj(a.payload) ?? {};
        topicOfEnvelope.set(String(a.response_id), tp.key);
        if (status === 'done') tp.items.push({ id: `a:${t.id}`, kind: 'answer-in', at: Number(a.at), who: peer, text: readAnswer(ap), task: String(t.id), status, ...(str(ap.model) ? { model: ap.model } : {}), ...(ap.truncated === true ? { truncated: true } : {}), useful: useful.has(String(t.id)) });
      }
      if (!a || status !== 'done') tp.items.push({ id: `w:${t.id}`, kind: 'event', at: status === 'waiting' ? at : Number(last.at ?? at), who: peer, text: '', task: String(t.id), status, expiresAt: t.expires_at ?? null, ...(code ? { why: DECLINE[code] ?? '相手は今回は答えませんでした（理由は新しい版で読めます）' } : {}) });
    }
    for (const r of appends) {
      const key = topicOfTask.get(String(r.task_id)), p = obj(r.payload), tp = key ? topics.get(key) : undefined;
      if (!tp || !p) continue;
      const ans = p.answer && typeof p.answer === 'object' ? readAnswer(p.answer) : String(p.answer ?? '');
      tp.items.push({ id: `x:${r.id}`, kind: 'answer-in', at: Number(r.at), who: String(r.peer), via: 'その縁の方', text: ans });
    }

    for (const r of requests) {
      const p = obj(r.payload); if (!p) { problems.push('読めない依頼が 1 件あります。'); continue; }
      const q = readRequest(p), peer = String(r.peer), t = taskOf.get(String(r.task_id));
      const tp = str(p.place?.id) ? placeTopic(p.place.id) : askTopic(q.title, [peer]);
      topicOfTask.set(String(r.task_id), tp.key);
      const own = sentBodies.find((x) => String(x.o.task_id) === String(r.task_id));
      const status: Status = t ? TERMINAL[t.state] ?? 'working' : 'working';
      tp.items.push({ id: String(r.task_id), kind: 'received', at: Number(r.at), who: peer, title: q.title, text: q.text, ...(q.focus ? { focus: q.focus } : {}), task: String(r.task_id), status, ...(Number.isInteger(p.place?.round) ? { round: p.place.round } : {}) });
      if (own) {
        const ap = own.b.payload as Obj;
        topicOfEnvelope.set(String(own.o.id), tp.key);
        if (ap.type !== 'peernet.decline') tp.items.push({ id: `o:${own.o.id}`, kind: 'answer-out', at: Number(t?.hist.at(-1)?.at ?? r.at), who: 'me', to: [peer], text: readAnswer(ap), task: String(r.task_id), ...(str(ap.model) ? { model: ap.model } : {}) });
        else tp.items.push({ id: `w:${r.task_id}`, kind: 'event', at: Number(t?.hist.at(-1)?.at ?? r.at), who: 'me', text: '', task: String(r.task_id), status: 'declined', why: DECLINE[ap.code] ?? '答えられませんでした' });
      } else if (status === 'working') tp.items.push({ id: `w:${r.task_id}`, kind: 'event', at: Number(r.at), who: 'me', text: '', task: String(r.task_id), status });
      else if (status !== 'done') tp.items.push({ id: `w:${r.task_id}`, kind: 'event', at: Number(t?.hist.at(-1)?.at ?? r.at), who: 'me', text: '', task: String(r.task_id), status, ...(declines.some((d) => String(r.task_id).startsWith(String(d.id))) ? { why: '自分の AI は答えられませんでした' } : {}) });
    }

    const findSeen = new Map<string, Item>();
    for (const { o, b } of sentBodies) {
      const p = b.payload as Obj, peer = String(o.peer_sig), t = taskOf.get(String(o.task_id)), at = Number(t?.hist[0]?.at ?? 0), id = String(o.id);
      if (p.type === 'saikaku.thanks') {
        const key = b.in_reply_to ? topicOfEnvelope.get(String(b.in_reply_to)) : undefined;
        const tp = (key && topics.get(key)) || personTopic(peer);
        tp.items.push({ id, kind: 'thanks-out', at, who: 'me', to: [peer], text: String(p.text ?? '') });
        topicOfTask.set(String(o.task_id), tp.key);
      } else if (p.type === 'saikaku.find') {
        const k = JSON.stringify([p.title, p.text, p.source]), hit = findSeen.get(k);
        if (hit) { hit.to!.push(peer); const tp = topics.get(topicOfTask.get(hit.id)!)!; if (!tp.people.includes(peer)) tp.people.push(peer); topicOfTask.set(String(o.task_id), tp.key); continue; }
        const title = str(p.title) || firstLine(String(p.text ?? '')), tp = topic(`find:${id}`, 'ask', title, [peer]);
        const it: Item = { id, kind: 'find-out', at, who: 'me', to: [peer], title, text: String(p.text ?? ''), ...(str(p.source) ? { source: p.source } : {}) };
        tp.items.push(it); findSeen.set(k, it); topicOfTask.set(id, tp.key); topicOfTask.set(String(o.task_id), tp.key);
      } else if (p.type === 'saikaku.place.invite' && str(p.place?.id) && places[p.place.id]) {
        const tp = placeTopic(p.place.id), prev = tp.items.find((i) => i.kind === 'event' && i.via === 'invite' && Math.abs(i.at - at) < 120);
        if (prev) prev.to!.push(peer); else tp.items.push({ id, kind: 'event', at, who: 'me', to: [peer], via: 'invite', text: '場の案内を送りました' });
      }
    }
    const rounds = Object.entries(places).flatMap(([id, e]: [string, any]) => (e?.rounds ?? []).map((r: Obj) => ({ id, r })));
    for (const r of thanks) {
      const peer = String(r.peer), at = Number(r.at), id = String(r.id);
      if (!r.type || r.type === 'saikaku.thanks') {
        const key = r.in_reply_to ? topicOfEnvelope.get(String(r.in_reply_to)) : undefined;
        const rd = key ? undefined : rounds.find((x) => x.r.closed_at && String(x.r.opener) === peer.slice(0, 16) && Math.abs(Number(x.r.closed_at) - at) <= 120);
        const tp = (key && topics.get(key)) || (rd ? placeTopic(rd.id) : personTopic(peer));
        tp.items.push({ id, kind: 'thanks-in', at, who: peer, text: String(r.text) });
      } else if (r.type === 'saikaku.find') {
        const p = obj(r.text); if (!p) continue;
        const title = str(p.title) || firstLine(String(p.text ?? '')), tp = topic(`find:${id}`, 'ask', title, [peer]);
        tp.items.push({ id, kind: 'find-in', at, who: peer, title, text: String(p.text ?? ''), ...(str(p.source) ? { source: p.source } : {}) });
      } else if (r.type === 'saikaku.introduce.accept') personTopic(peer).items.push({ id, kind: 'event', at, who: peer, text: '紹介を受けた方がいます。許可は、ノードの画面から行えます' });
      else if (String(r.type).startsWith('saikaku.place.')) { /* 回の記録などは places.json の側から出す */ }
      else personTopic(peer).items.push({ id, kind: 'event', at, who: peer, text: '知らない種類の知らせが届きました（新しい版で読めます）' });
    }
    const short = (s: string): string => byShort.get(s)?.name ?? me.name;
    for (const [id, e] of Object.entries(places) as [string, Obj][]) {
      const def = e?.def; if (!def || !Array.isArray(def.order) || !Array.isArray(def.kinds) || !def.order.length || !def.kinds.length) { problems.push('読めない場があります。'); continue; }
      const tp = placeTopic(id);
      for (const r of e.rounds ?? []) {
        const k = KIND[r.kind] ?? r.kind;
        tp.items.push({ id: `r:${id}:${r.n}`, kind: 'event', at: Number(r.opened_at), who: '', round: r.n, via: 'round', text: r.status === 'rest' ? `第 ${r.n} 回は休みでした` : `第 ${r.n} 回 ${k}・${short(String(r.opener))}さんが開きました` });
        if (r.closed_at) tp.items.push({ id: `c:${id}:${r.n}`, kind: 'event', at: Number(r.closed_at), who: '', round: r.n, via: 'closed', text: `第 ${r.n} 回が結ばれました`, ...(Array.isArray(r.lines) ? { focus: r.lines.map((l: Obj) => `${short(String(l.who))}さん：${DID[l.did] ?? l.did}`) } : {}) });
      }
      const step = def.interval_days * 86400, n = nowSec <= def.start_at ? 1 : Math.floor((nowSec - def.start_at) / step) + 2, op = String(def.order[(n - 1) % def.order.length]);
      tp.next = { n, at: def.start_at + (n - 1) * step, kind: KIND[def.kinds[(n - 1) % def.kinds.length]] ?? '', opener: short(op), openerIsMe: !byShort.has(op) };
    }

    const rank: Record<string, number> = { 'round': 0 };
    for (const t of topics.values()) {
      t.items.sort((a, b) => a.at - b.at || (rank[a.via ?? ''] ?? 1) - (rank[b.via ?? ''] ?? 1));
      t.at = Math.max(0, ...t.items.map((i) => i.at));
      const open = t.items.filter((i) => i.status === 'waiting' || i.status === 'working');
      const lastState = t.items.filter((i) => i.status).at(-1)?.status ?? null;
      t.status = open.some((i) => i.status === 'working') ? 'working' : open.length ? 'waiting' : lastState;
    }
    const hb = Date.parse(file(join(this.dir, 'heartbeat.json'))?.at ?? '');
    return { me, people, topics: [...topics.values()].filter((t) => t.items.length || t.type === 'place').sort((a, b) => b.at - a.at), heartbeatAt: Number.isFinite(hb) ? hb : null, problems: [...new Set(problems)] };
  }
}
