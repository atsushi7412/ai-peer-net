import type { Json } from './canon.ts';

export const PLACE_ID_RE = /^p-[0-9a-f]{16}$/;
export const PLACE_INVITE_TYPE = 'saikaku.place.invite';
export const PLACE_RECORD_TYPE = 'saikaku.place.record';
export const PLACE_GIFT_TYPE = 'saikaku.place.gift';
export const PLACE_REPORT_TYPE = 'saikaku.place.report';
export const PLACE_LEAVE_TYPE = 'saikaku.place.leave';
export const PLACE_TYPES: readonly string[] = [PLACE_INVITE_TYPE, PLACE_RECORD_TYPE, PLACE_GIFT_TYPE, PLACE_REPORT_TYPE, PLACE_LEAVE_TYPE];
export const PLACE_NOTICE_TEXT = '場の知らせが届きました（案内・回の記録・問い・報告。中身は「場」の画面で読めます）';
export const MIN_PLACE_MEMBERS = 3;
export const MAX_PLACE_MEMBERS = 9;
export const PLACES_FILE = 'places.json';

export type RoundKind = 'council' | 'renga';

export interface PlaceMember {
  [k: string]: Json;
  email: string;
  short: string;
  since: number;
  first_round: number | null;
}

export interface PlaceDef {
  [k: string]: Json;
  id: string;
  name: string;
  rev: number;
  owner: string;
  members: PlaceMember[];
  order: string[];
  interval_days: number;
  kinds: RoundKind[];
  start_at: number;
}

export interface PlaceRef {
  [k: string]: Json;
  id: string;
  round: number;
  kind: RoundKind;
  seed_by?: string;
}

export interface RoundState {
  [k: string]: Json;
  n: number;
  opener: string;
  kind: RoundKind;
  status: 'open' | 'closed' | 'rest';
  opened_at: number;
  closed_at?: number;
  bundle?: string;
  task_ids?: string[];
  seed_by?: string;
  missed?: 'not_opened' | 'no_record';
}

export interface RecordLine {
  [k: string]: Json;
  who: string;
  did: 'answer' | 'seed' | 'gift' | 'report' | 'decline';
  about?: number;
  code?: string;
  first?: true;
}

export interface PlaceEntry {
  [k: string]: Json;
  def: PlaceDef;
  rounds: RoundState[];
  seed: { text: string; seed_by?: string; at: number } | null;
  auto_from_gifts: boolean;
  watch?: { done: number; order: string[] };
}
export interface PlacesFile {
  [k: string]: Json;
  v: 1;
  places: { [id: string]: PlaceEntry };
}
