import type { Identity } from './keys.ts';
import type { RelayInbox } from './inbox-relay.ts';
import { INVITE_NEEDED_TEXT } from './invite.ts';

export const STATUS_FETCH_LIMIT = 100;
export const RELAY_CALLS_PER_MIN = 120;

export type RelayReader = Pick<RelayInbox, 'deletions' | 'fetch'>;

export class RelayRateLimited extends Error {
  readonly code = 'R_RATE';
  constructor() {
    super(`中継の頻度の上限（宛先の箱ごとに 1 分あたり ${RELAY_CALLS_PER_MIN} 回の呼び出し。動いている run の取り出し・受領確認と共有）に当たりました。1 分ほど待ってから打ち直してください。何も変えていません。`);
    this.name = 'RelayRateLimited';
  }
}

export interface DeletionView { id: string; reason: string; at: number; time: string; outcome: string | null }
export interface RelayStatus {
  relay: string;
  checkedAt: number; checkedTime: string;
  deletions: DeletionView[];
  remaining: { count: number; atLeast: boolean };
}

const iso = (sec: number): string => (Number.isFinite(sec) ? new Date(sec * 1000).toISOString().replace('.000Z', 'Z') : '?');
const clean = (v: unknown, max = 64): string => String(v ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?').slice(0, max);

export class RelayStatusError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${message}（${code}）`); this.name = 'RelayStatusError'; this.code = code; }
}
const ADVICE: Record<string, string> = {
  R_STALE: 'この PC の時計が中継の時刻とずれているようです。PC の日付・時刻を自動で合わせる設定にして（時刻を今すぐ同期して）、もう一度打ってください。',
  R_AUTH: 'この鍵は、中継の許可の一覧に無いようです（または署名が合いません）。自分では直せないので、運営に知らせてください。',
  R_AUDIENCE: '宛先の中継が違うようです（node.json の中継と、署名の宛先が合いません）。運営に知らせてください。',
  R_REPLAY: '同じ要求が二重に届いたと中継が判断しました。少し待って、もう一度打ってください。続くようなら運営に知らせてください。',
  R_BAD_REQUEST: '中継が要求の形を受け付けませんでした。配布物の版が古い・壊れている可能性があります。運営に知らせてください。',
  R_INVITE: `${INVITE_NEEDED_TEXT}。`,
  R_VERSION: '中継が要求の版を受け付けませんでした。配布物の版が古い可能性があります。運営に知らせてください。',
};
async function guarded<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); }
  catch (e) {
    const msg = e instanceof Error ? e.message : '';
    const code = /\b(R_[A-Z_]{3,40})\b/.exec(msg)?.[1];
    if (code === 'R_RATE') throw new RelayRateLimited();
    if (code) throw new RelayStatusError(code, ADVICE[code] ?? '中継が要求を受け付けませんでした。しばらくしてからもう一度打ってください。続くようなら運営に知らせてください。');
    throw new RelayStatusError('NETWORK', '中継につながれない、または返事が読めませんでした。インターネットにつながっているか（会社の回線・VPN・ウイルス対策のソフトが止めていないか）を確かめて、しばらくしてからもう一度打ってください。何も変えていません。');
  }
}

export function readOnlyRelay(inbox: Pick<RelayInbox, 'deletions' | 'fetch'>): RelayReader {
  return Object.freeze({ deletions: () => inbox.deletions(), fetch: (to: string, limit: number) => inbox.fetch(to, limit) }) as RelayReader;
}

export async function readRelayStatus(inbox: RelayReader, identity: Identity, relay: string, nowSec: number): Promise<RelayStatus> {
  const del = await guarded(() => inbox.deletions());
  const items = await guarded(() => inbox.fetch(identity.pub.sig, STATUS_FETCH_LIMIT));
  const n = items.length;
  const deletions = del
    .map((d) => ({ id: clean(d.id, 128), reason: clean(d.reason), at: Number(d.at), time: iso(Number(d.at)), outcome: d.outcome === undefined ? null : clean(d.outcome) }))
    .sort((a, b) => a.at - b.at);
  return { relay, checkedAt: nowSec, checkedTime: iso(nowSec), deletions, remaining: { count: n, atLeast: n >= STATUS_FETCH_LIMIT } };
}

export const SWEEP_NOTE = '注記：中継は取り出しのたびに、期限切れ・許可外の封筒を掃除して削除の記録に足します。削除の記録を先に読むので、この回の掃除の分は、この回の出力に出ないことがあります（次に打つと出ます）。';
export const remainingText = (r: RelayStatus['remaining']): string => (r.atLeast ? `${r.count} 件以上（数えられるのは ${STATUS_FETCH_LIMIT} 件まで）` : `${r.count} 件`);
