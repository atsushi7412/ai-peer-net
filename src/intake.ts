import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_INTAKE_PER_DAY = 10;
export const MIN_INTAKE_PER_DAY = 0;
export const MAX_INTAKE_PER_DAY = 100;
export const intakeFile = (dir: string): string => join(dir, 'intake.json');

export const validIntake = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= MIN_INTAKE_PER_DAY && n <= MAX_INTAKE_PER_DAY;

export function parseIntake(v: string, name = 'intake-per-day'): number {
  const n = /^\d{1,4}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!validIntake(n)) throw new Error(`--${name} は ${MIN_INTAKE_PER_DAY}〜${MAX_INTAKE_PER_DAY} の整数（0 は依頼を受けない）`);
  return n;
}
export function readIntake(dir: string): number {
  const f = intakeFile(dir);
  if (!existsSync(f)) return DEFAULT_INTAKE_PER_DAY;
  const v = JSON.parse(readFileSync(f, 'utf8')) as { v?: unknown; perDay?: unknown } | null;
  if (!v || v.v !== 1 || !validIntake(v.perDay)) throw new Error(`${f} の形が不正です（v:1 と ${MIN_INTAKE_PER_DAY}〜${MAX_INTAKE_PER_DAY} の整数 perDay が要る）`);
  return v.perDay;
}
export function saveIntake(dir: string, perDay: number, nowSec: number): number {
  if (!validIntake(perDay)) throw new Error(`受付枠は ${MIN_INTAKE_PER_DAY}〜${MAX_INTAKE_PER_DAY} の整数`);
  const f = intakeFile(dir);
  writeFileSync(`${f}.tmp`, JSON.stringify({ v: 1, perDay, setAt: nowSec }, null, 2)); renameSync(`${f}.tmp`, f);
  return perDay;
}
export function liveIntake(dir: string, initial: number): () => number {
  let last = initial;
  return () => { try { last = readIntake(dir); } catch { /* 最後に読めた値を使う */ } return last; };
}
