import type { Json } from './canon.ts';
import { REACH_HOPS_MAX } from './reach.ts';

export const EXPERIENCE_REQUEST_TYPE = 'saikaku.experience.request';
export const MAX_EXPERIENCE_CHARS = 4000;
export const NO_MATCH = 'NO_MATCH';

export function makeExperienceRequest(i: { text: string; reach?: boolean }): { [k: string]: Json } {
  if (typeof i.text !== 'string' || !i.text.trim() || [...i.text].length > MAX_EXPERIENCE_CHARS) throw new RangeError('text');
  return { type: EXPERIENCE_REQUEST_TYPE, text: i.text, ...(i.reach ? { reach: { hops_max: REACH_HOPS_MAX } } : {}) };
}
export const isNoMatch = (text: string): boolean => text.trim().replace(/^[`"'「『]+|[`"'」』。．.]+$/g, '').trim() === NO_MATCH;
