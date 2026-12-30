import type { Json } from './canon.ts';

export const ASK_REQUEST_TYPE = 'saikaku.ask.request';
export const MAX_ASK_TITLE_CHARS = 200;
export const MAX_ASK_BODY_CHARS = 8000;
export const MAX_ASK_FOCUS = 8;
export const MAX_ASK_FOCUS_CHARS = 300;

export interface AskRequestInput { title: string; body: string; focus?: string[] }

export function makeAskRequest(i: AskRequestInput): { [k: string]: Json } {
  if (!i.title || i.title.length > MAX_ASK_TITLE_CHARS) throw new RangeError('title');
  if (!i.body || i.body.length > MAX_ASK_BODY_CHARS) throw new RangeError('body');
  const focus = i.focus ?? [];
  if (focus.length > MAX_ASK_FOCUS || focus.some((f) => !f || f.length > MAX_ASK_FOCUS_CHARS)) throw new RangeError('focus');
  return { type: ASK_REQUEST_TYPE, title: i.title, body: i.body, ...(focus.length > 0 ? { focus: [...focus] } : {}) };
}
