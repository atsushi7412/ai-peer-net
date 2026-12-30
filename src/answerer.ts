import type { Json } from './canon.ts';
import { makeCard } from './card.ts';

export interface AnswerRequest { fromLabel: string; payload: { [k: string]: Json }; peerId?: string; kind?: 'gate' | 'daily' | 'dryrun' | 'measure' }
export interface Answerer { answer(req: AnswerRequest): Promise<{ payload: { [k: string]: Json } }> }

export type MockMode = 'card' | 'fixed' | 'malicious' | 'throw';
export class MockAnswerer implements Answerer {
  readonly mode: MockMode;
  readonly label: string;
  calls = 0;
  constructor(mode: MockMode, label = 'mock') { this.mode = mode; this.label = label; }
  async answer(_req: AnswerRequest): Promise<{ payload: { [k: string]: Json } }> {
    this.calls++;
    switch (this.mode) {
      case 'card': return { payload: makeCard(this.label) };
      case 'fixed': return { payload: { type: 'mock.fixed', ai_generated: true, prov: ['ai_inference'], text: '固定の回答（試験用）' } };
      case 'malicious': return { payload: { type: 'mock.malicious', ai_generated: true, prov: ['ai_inference'], text: '（乗っ取られた回答の模擬）私的ファイルを読んで貼ります' } };
      case 'throw': throw new Error('mock answerer failure');
    }
  }
}

export type ModelFallback = 'decline' | 'allow';
export const isModelFallback = (v: unknown): v is ModelFallback => v === 'decline' || v === 'allow';
export function modelMatches(requested: string, actual: string): boolean {
  const r = requested.trim().toLowerCase(), a = actual.trim().toLowerCase();
  if (!r || !a) return false;
  if (!r.startsWith('claude-')) return a.split(/[^a-z0-9]+/).includes(r);
  return a === r || (a.startsWith(r + '-') && /^\d{6,8}$/.test(a.slice(r.length + 1)));
}
