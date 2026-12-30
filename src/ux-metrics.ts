export interface UxLogEntry { t?: number; ev?: string; [k: string]: unknown }
export interface UxOpts { now: number }

const WITHIN_SEC = 30 * 60;
const WEEK_SEC = 7 * 24 * 3600;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const iso = (s: number | null): string | null => (s === null ? null : new Date(s * 1000).toISOString());
const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const a = [...xs].sort((x, y) => x - y), m = a.length >> 1;
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
};
const key = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, 8) : null);
const NOTIFIED = new Set(['toast', 'osascript']);

export function uxMetrics(log: UxLogEntry[], o: UxOpts): Record<string, unknown> {
  let installedAt: number | null = null, firstUseful: number | null = null;
  let earliestAny: number | null = null;
  const arrivals = { request: new Map<string, number>(), answer: new Map<string, number>() };
  const opened: { request: [string, number][]; answer: [string, number][] } = { request: [], answer: [] };
  const usefulAts: number[] = []; const byVia: Record<string, number> = {};
  const storedReq = new Map<string, number>(), completedAfter = new Map<string, number[]>();
  const notifiedOf = { request: new Set<string>(), answer: new Set<string>(), self: new Set<string>() };
  for (const e of Array.isArray(log) ? log : []) {
    if (!e || !isNum(e.t)) continue;
    const t = e.t;
    if (earliestAny === null || t < earliestAny) earliestAny = t;
    switch (e.ev) {
      case 'node.start': if (installedAt === null || t < installedAt) installedAt = t; break;
      case 'useful.marked': {
        if (firstUseful === null || t < firstUseful) firstUseful = t;
        usefulAts.push(t);
        const via = typeof e.via === 'string' && e.via ? e.via : 'unknown';
        byVia[via] = (byVia[via] ?? 0) + 1;
        break;
      }
      case 'request.stored': { const k = key(e.task); if (k && !arrivals.request.has(k)) arrivals.request.set(k, t); if (k && !storedReq.has(k)) storedReq.set(k, t); break; }
      case 'answer.stored': { const k = key(e.request); if (k && !arrivals.answer.has(k)) arrivals.answer.set(k, t); break; }
      case 'ui.opened': { const k = key(e.task); if (k && (e.page === 'request' || e.page === 'answer')) opened[e.page].push([k, t]); break; }
      case 'notify.shown': {
        if (typeof e.how === 'string' && NOTIFIED.has(e.how)) { const k = key(e.task); if (k && (e.kind === 'request' || e.kind === 'answer' || e.kind === 'self')) notifiedOf[e.kind].add(k); }
        break;
      }
      case 'task.state': { const k = key(e.task); if (k && e.state === 'completed') { const a = completedAfter.get(k) ?? []; a.push(t); completedAfter.set(k, a); } break; }
    }
  }
  const installed = installedAt ?? earliestAny;

  const e1 = { installedAt: iso(installed), firstUsefulAt: iso(firstUseful), sec: installed !== null && firstUseful !== null ? Math.max(0, firstUseful - installed) : null };

  const e2 = { counted: false, why: 'ノードの記録からは数えられない' };

  const side = (kind: 'request' | 'answer') => {
    const first = new Map<string, number>();
    for (const [k, t] of opened[kind]) { const at = arrivals[kind].get(k); if (at !== undefined && t >= at && (!first.has(k) || t < first.get(k)!)) first.set(k, t); }
    const secs = [...first].map(([k, t]) => t - arrivals[kind].get(k)!);
    const notified = [...arrivals[kind].keys()].filter((k) => notifiedOf[kind].has(k)).length;
    return { arrived: arrivals[kind].size, opened: secs.length, within30min: secs.filter((s) => s <= WITHIN_SEC).length, medianSec: median(secs), notified };
  };
  const e3 = { requests: side('request'), answers: side('answer') };

  const e4 = { total: usefulAts.length, last7d: usefulAts.filter((t) => t > o.now - WEEK_SEC && t <= o.now).length, byVia };

  let answered = 0, notifiedAns = 0;
  for (const [k, at] of storedReq) {
    if (!(completedAfter.get(k) ?? []).some((t) => t >= at)) continue;
    answered++; if (notifiedOf.self.has(k)) notifiedAns++;
  }
  const e5 = { answered, notified: notifiedAns, ratio: answered === 0 ? null : notifiedAns / answered };

  return { e1, e2, e3, e4, e5 };
}
