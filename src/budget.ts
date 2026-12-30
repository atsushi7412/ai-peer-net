import { localDate, type CostLedger, type LedgerKind } from './ledger.ts';
import type { Clock } from './clock.ts';
import type { EventLog } from './log.ts';
import { DEFAULT_INTAKE_PER_DAY } from './intake.ts';

export interface BudgetConfig {
  totalCapYen: number;
  yenPerUsd: number;
  fxUpdated: string;
  warnRatio: number;
  dailyMax: number;
  maxConcurrent: number;
  perPeerConcurrent: number;
  allowPastWarn: boolean;
  unknownCostUsd: number;
}
export const DEFAULT_BUDGET: BudgetConfig = {
  totalCapYen: 15000, yenPerUsd: 150, fxUpdated: '2026-12-06', warnRatio: 0.8,
  dailyMax: DEFAULT_INTAKE_PER_DAY, maxConcurrent: 1, perPeerConcurrent: 1, allowPastWarn: false, unknownCostUsd: 0.5,
};

export const MAX_OUTPUT_TOKENS = 2000;
export interface Prices { input: number; cacheWrite: number; output: number }
export const SONNET_PRICES: Prices = { input: 2, cacheWrite: 2.5, output: 10 };
export const HIGHEST_PRICES: Prices = { input: 10, cacheWrite: 12.5, output: 50 };
export const pricesFor = (model: string): Prices => (/^(sonnet|claude-sonnet-5|claude-sonnet-5-5)$/.test(model) ? SONNET_PRICES : HIGHEST_PRICES);
export const BUILTIN_INPUT_TOKENS = 4000;
export const MAX_API_CALLS = 2;
export function perCallUsd(model: string, inputBytes: number, maxOutputTokens: number = MAX_OUTPUT_TOKENS): number {
  const p = pricesFor(model);
  const microUsd = (BUILTIN_INPUT_TOKENS + maxOutputTokens + Math.max(0, inputBytes)) * Math.max(p.input, p.cacheWrite) + maxOutputTokens * p.output;
  return Math.ceil(microUsd / 100) / 10000;
}
export function worstCallUsd(model: string, inputBytes: number, maxOutputTokens: number = MAX_OUTPUT_TOKENS): number {
  return MAX_API_CALLS * perCallUsd(model, inputBytes, maxOutputTokens);
}
export const MIN_CALL_USD = worstCallUsd('sonnet', 0);
export function callBudgetUsd(remainingYen: number, yenPerUsd: number, ceilingUsd: number): number | null {
  const usd = Math.floor(Math.min(ceilingUsd, remainingYen / yenPerUsd) * 10000 + 1e-6) / 10000;
  return Number.isFinite(usd) && usd >= MIN_CALL_USD ? usd : null;
}
export function passBudgetUsd(remainingYen: number, yenPerUsd: number, ceilingUsd: number, oneCallUsd: number): number | null {
  const usd = callBudgetUsd(remainingYen, yenPerUsd, ceilingUsd);
  return usd === null ? null : Math.min(usd, oneCallUsd);
}

export type DenyReason = 'busy' | 'peer_busy' | 'daily_limit' | 'total_cap' | 'warn_hold';
export type BudgetLevel = 'ok' | 'warn80' | 'stop100';
export interface BudgetStatus {
  level: BudgetLevel; totalYen: number; capYen: number; ratio: number;
  dailyCount: number; dailyMax: number; inFlight: number; yenPerUsd: number; fxUpdated: string;
}
export type Admission = { ok: true; release: () => void } | { ok: false; reason: DenyReason };

export class BudgetGuard {
  readonly cfg: BudgetConfig;
  #ledger: CostLedger; #clock: Clock; #log: EventLog | null;
  #inFlight = 0; #peers = new Map<string, number>();
  #alerted = false;
  #dailyMaxOf: (() => number) | null;
  alerts: { totalYen: number; capYen: number }[] = [];
  constructor(ledger: CostLedger, clock: Clock, log: EventLog | null = null, cfg: Partial<BudgetConfig> = {}, dailyMaxOf: (() => number) | null = null) {
    this.#ledger = ledger; this.#clock = clock; this.#log = log; this.cfg = { ...DEFAULT_BUDGET, ...cfg }; this.#dailyMaxOf = dailyMaxOf;
  }
  dailyMax(): number { return this.#dailyMaxOf ? this.#dailyMaxOf() : this.cfg.dailyMax; }
  totalYen(): number { return this.#ledger.totalUsd(this.cfg.unknownCostUsd) * this.cfg.yenPerUsd; }
  remainingYen(): number { return this.cfg.totalCapYen - this.totalYen(); }
  status(): BudgetStatus {
    const totalYen = this.totalYen();
    const ratio = totalYen / this.cfg.totalCapYen;
    const level: BudgetLevel = ratio >= 1 ? 'stop100' : ratio >= this.cfg.warnRatio ? 'warn80' : 'ok';
    return {
      level, totalYen, capYen: this.cfg.totalCapYen, ratio,
      dailyCount: this.#ledger.countOnDate(localDate(this.#clock.nowSec()), 'daily'), dailyMax: this.dailyMax(),
      inFlight: this.#inFlight, yenPerUsd: this.cfg.yenPerUsd, fxUpdated: this.cfg.fxUpdated,
    };
  }
  admit(peer: string, kind: LedgerKind): Admission {
    const s = this.status();
    this.#notify(s);
    const deny = (reason: DenyReason): Admission => { try { this.#log?.emit('budget.deny', 'answerer', { reason, kind }); } catch { /* 記録できなくても断る */ } return { ok: false, reason }; };
    if (s.level === 'stop100') return deny('total_cap');
    if (s.level === 'warn80' && kind !== 'daily' && !this.cfg.allowPastWarn) return deny('warn_hold');
    if (this.#inFlight >= this.cfg.maxConcurrent) return deny('busy');
    if ((this.#peers.get(peer) ?? 0) >= this.cfg.perPeerConcurrent) return deny('peer_busy');
    if (kind === 'daily' && s.dailyCount >= s.dailyMax) return deny('daily_limit');
    this.#inFlight++; this.#peers.set(peer, (this.#peers.get(peer) ?? 0) + 1);
    let done = false;
    return { ok: true, release: () => {
      if (done) return; done = true;
      this.#inFlight--; this.#peers.set(peer, (this.#peers.get(peer) ?? 1) - 1);
      try { this.#notify(this.status()); } catch { /* 台帳が読めなければ、次の起動の前の検査（admit）で止める */ }
    } };
  }
  #notify(s: BudgetStatus): void {
    if (s.ratio >= this.cfg.warnRatio && !this.#alerted) {
      this.#alerted = true;
      this.alerts.push({ totalYen: Math.round(s.totalYen), capYen: s.capYen });
      try { this.#log?.emit('budget.warn80', 'answerer', { total_yen: Math.round(s.totalYen), cap_yen: s.capYen }); } catch { }
    }
  }
}
