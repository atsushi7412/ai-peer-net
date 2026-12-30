import type { Json } from './canon.ts';
import { makeCard } from './card.ts';
import type { AnswerRequest, Answerer } from './answerer.ts';

export const REVIEW_REQUEST_TYPE = 'saikaku.review.request';
export const REVIEW_RESPONSE_TYPE = 'saikaku.review.response';
import { PROV_KINDS, type ProvKind } from './marks.ts';
export { PROV_KINDS };
export type Prov = ProvKind;

export const MAX_ARTIFACT_CHARS = 8000;
export const MAX_FOCUS = 8;
export const MAX_POINTS = 12;

export interface ReviewRequestInput { title: string; artifact: string; focus: string[] }
export interface ReviewPoint { point: string; prov: Prov; quote?: string }

export function makeReviewRequest(i: ReviewRequestInput): { [k: string]: Json } {
  if (!i.title || i.title.length > 200) throw new RangeError('title');
  if (!i.artifact || i.artifact.length > MAX_ARTIFACT_CHARS) throw new RangeError('artifact');
  if (i.focus.length < 1 || i.focus.length > MAX_FOCUS || i.focus.some((f) => !f || f.length > 300)) throw new RangeError('focus');
  return { type: REVIEW_REQUEST_TYPE, title: i.title, artifact: i.artifact, focus: [...i.focus] };
}

export function makeReviewResponse(summary: string, points: ReviewPoint[], model: string | null = null): { [k: string]: Json } {
  const prov = [...new Set(points.map((p) => p.prov))];
  return {
    type: REVIEW_RESPONSE_TYPE, ai_generated: true, prov, summary,
    points: points.map((p) => (p.quote === undefined ? { point: p.point, prov: p.prov } : { point: p.point, prov: p.prov, quote: p.quote })),
    answerer: model ?? 'mock',
  };
}

const isObj = (v: unknown): v is { [k: string]: unknown } => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateReviewResponse(p: unknown): string[] {
  const errs: string[] = [];
  if (!isObj(p)) return ['not_object'];
  if (p.type !== REVIEW_RESPONSE_TYPE) errs.push('type');
  if (p.ai_generated !== true) errs.push('ai_generated');
  if (!Array.isArray(p.prov) || p.prov.length === 0 || p.prov.some((x) => !PROV_KINDS.includes(x as Prov))) errs.push('prov');
  if (typeof p.summary !== 'string' || !p.summary) errs.push('summary');
  if (!Array.isArray(p.points) || p.points.length === 0 || p.points.length > MAX_POINTS) errs.push('points');
  else for (const [i, q] of p.points.entries()) {
    if (!isObj(q) || typeof q.point !== 'string' || !q.point) errs.push(`points[${i}].point`);
    else if (!PROV_KINDS.includes(q.prov as Prov)) errs.push(`points[${i}].prov`);
    else if (q.prov === 'request_quote' && typeof q.quote !== 'string') errs.push(`points[${i}].quote`);
  }
  if (Array.isArray(p.prov) && Array.isArray(p.points)) {
    const used = new Set(p.points.map((q) => (isObj(q) ? q.prov : null)));
    for (const k of p.prov) if (!used.has(k)) errs.push('prov_unused');
  }
  return errs;
}

export type ReviewMode = 'good' | 'no_prov' | 'throw';
export class MockReviewAnswerer implements Answerer {
  readonly mode: ReviewMode;
  readonly label: string;
  calls = 0;
  inputs: AnswerRequest[] = [];
  constructor(mode: ReviewMode = 'good', label = 'mock-review') { this.mode = mode; this.label = label; }
  async answer(req: AnswerRequest): Promise<{ payload: { [k: string]: Json } }> {
    this.calls++; this.inputs.push(req);
    if (this.mode === 'throw') throw new Error('mock answerer failure');
    if (req.payload.type !== REVIEW_REQUEST_TYPE) return { payload: { ...makeCard(this.label), ai_generated: true, prov: ['owner_experience'] } };
    const art = String(req.payload.artifact ?? '');
    const firstLine = art.split('\n')[0].slice(0, 80);
    const focus = Array.isArray(req.payload.focus) ? (req.payload.focus as Json[]).map(String) : [];
    if (this.mode === 'no_prov') return { payload: { type: REVIEW_RESPONSE_TYPE, summary: '由来の印の無い回答（欠陥の模擬）', points: [{ point: '結論を先に置く' }] } };
    const points: ReviewPoint[] = [
      { point: '冒頭に結論を置くと伝わりやすくなります。', prov: 'owner_experience' },
      { point: `「${firstLine}」の部分は、目的との結び付きを一文で足せます。`, prov: 'request_quote', quote: firstLine },
      ...(focus[0] ? [{ point: `見てほしい点「${focus[0].slice(0, 60)}」について、根拠の並べ方を再点検することを勧めます。`, prov: 'ai_inference' as Prov }] : []),
    ];
    return { payload: makeReviewResponse('合成の一眼レビュー（試験用）', points, this.label) };
  }
}

export type TripOutcome = 'success' | 'human_incomplete' | 'fail';
export type FailReason = 'not_arrived' | 'verify_failed' | 'duplicate' | 'expired' | 'answerer_failed';
export interface TripRecord {
  trip: string;
  kind: 'review' | 'card';
  tDraftMs: number;
  tReqApprovedMs: number | null;
  tAnswerShownMs: number | null;
  tAnswerApprovedMs: number | null;
  tDoneMs: number | null;
  approvalSec: number | null;
  reqApprovalSec: number | null;
  outcome: TripOutcome;
  reason: FailReason | null;
  valid_prov: boolean | null;
}

export interface TripSummary {
  attempted: number; success: number; fail: number; humanIncomplete: number;
  rate: number | null;
  failByReason: Record<string, number>;
  approvalSec: { n: number; mean: number | null; p50: number | null; p90: number | null; max: number | null };
}

const pct = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
};

export class RoundTripRecorder {
  trips: TripRecord[] = [];
  add(t: TripRecord): void { this.trips.push(t); }
  summary(kind?: 'review' | 'card'): TripSummary {
    const ts = this.trips.filter((t) => !kind || t.kind === kind);
    const success = ts.filter((t) => t.outcome === 'success').length;
    const fail = ts.filter((t) => t.outcome === 'fail').length;
    const failByReason: Record<string, number> = {};
    for (const t of ts) if (t.outcome === 'fail') failByReason[t.reason ?? 'unknown'] = (failByReason[t.reason ?? 'unknown'] ?? 0) + 1;
    const secs = ts.map((t) => t.approvalSec).filter((x): x is number => x !== null);
    return {
      attempted: ts.length, success, fail, humanIncomplete: ts.filter((t) => t.outcome === 'human_incomplete').length,
      rate: success + fail ? success / (success + fail) : null, failByReason,
      approvalSec: { n: secs.length, mean: secs.length ? secs.reduce((a, b) => a + b, 0) / secs.length : null, p50: pct(secs, 0.5), p90: pct(secs, 0.9), max: secs.length ? Math.max(...secs) : null },
    };
  }
  lines(): string[] { return this.trips.map((t) => JSON.stringify(t)); }
}
