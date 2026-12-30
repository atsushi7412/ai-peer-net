import type { Json } from './canon.ts';

export const PROV_KINDS = ['owner_experience', 'ai_inference', 'request_quote'] as const;
export type ProvKind = (typeof PROV_KINDS)[number];

export function checkResponseMarks(payload: { [k: string]: Json }): 'ai_generated' | 'prov' | null {
  if (payload.ai_generated !== true) return 'ai_generated';
  const p = payload.prov;
  if (!Array.isArray(p) || p.length === 0 || p.length > PROV_KINDS.length) return 'prov';
  if (p.some((x) => typeof x !== 'string' || !(PROV_KINDS as readonly string[]).includes(x))) return 'prov';
  if (new Set(p).size !== p.length) return 'prov';
  return null;
}
