import type { Json } from './canon.ts';

export const DECLINE_TYPE = 'peernet.decline';
export const DECLINE_CODES = ['busy', 'daily_limit', 'cost_cap', 'model_switched', 'model_unknown', 'answer_truncated', 'unavailable', 'unsupported', 'no_relay', 'duplicate', 'no_match'] as const;
export type DeclineCode = (typeof DECLINE_CODES)[number];
export type DeclineState = 'rejected' | 'failed';
export const DECLINE_STATE: Record<DeclineCode, DeclineState> = {
  busy: 'rejected', daily_limit: 'rejected', cost_cap: 'rejected', unsupported: 'rejected', no_relay: 'rejected', duplicate: 'rejected', no_match: 'rejected',
  model_switched: 'failed', model_unknown: 'failed', answer_truncated: 'failed', unavailable: 'failed',
};
const INTERNAL: Record<string, DeclineCode> = {
  busy: 'busy', peer_busy: 'busy', daily_limit: 'daily_limit',
  total_cap: 'cost_cap', total_cap_low: 'cost_cap', warn_hold: 'cost_cap',
  model_switched: 'model_switched', model_unknown: 'model_unknown', answer_truncated: 'answer_truncated', unsupported: 'unsupported', no_match: 'no_match',
};
export const declineCodeOf = (internal: unknown): DeclineCode => INTERNAL[String(internal)] ?? 'unavailable';
export const isDeclineCode = (c: unknown): c is DeclineCode => typeof c === 'string' && (DECLINE_CODES as readonly string[]).includes(c);
export const DECLINE_CODE_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const isDeclineCodeShape = (c: unknown): c is string => typeof c === 'string' && DECLINE_CODE_RE.test(c);

export function declinePayload(code: DeclineCode): { [k: string]: Json } {
  return { type: DECLINE_TYPE, ai_generated: true, prov: ['ai_inference'], code };
}
export function parseDecline(state: string, payload: { [k: string]: Json }): string | null {
  if (state !== 'rejected' && state !== 'failed') return null;
  if (payload.type !== DECLINE_TYPE || !isDeclineCodeShape(payload.code)) return null;
  const keys = Object.keys(payload).sort().join();
  if (keys !== 'ai_generated,code,prov,type') return null;
  return payload.code;
}
export const checkDeclineBody = (payload: { [k: string]: Json }): boolean =>
  payload.type === DECLINE_TYPE && Object.keys(payload).sort().join() === 'ai_generated,code,prov,type' && isDeclineCodeShape(payload.code) && payload.ai_generated === true
  && Array.isArray(payload.prov) && payload.prov.length === 1 && payload.prov[0] === 'ai_inference';
export const DECLINE_WHY_PREFIX = 'declined:';
export const declineWhy = (code: string): string => DECLINE_WHY_PREFIX + code;
export const declineCodeFromWhy = (why: string | undefined): string | null => (why && why.startsWith(DECLINE_WHY_PREFIX) ? why.slice(DECLINE_WHY_PREFIX.length) : null);
