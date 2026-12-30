import { esc, show } from './render.ts';
import { MAX_THANKS_CHARS, THANKS_UNKNOWN_TEXT } from '../thanks.ts';
import { PLACE_NOTICE_TEXT, PLACE_TYPES } from '../place-types.ts';
import type { PeerNode } from '../node.ts';
import type { ThanksRow } from '../state.ts';
import { localTime } from './time.ts';
const fmt = localTime;
export interface ThanksView { id: string; peerLabel: string; at: number; text: string; unknown?: boolean; place?: boolean }
export const thanksView = (t: { id: string; at: number; text: string; type?: string }, peerLabel: string): ThanksView =>
  t.type ? (PLACE_TYPES.includes(t.type) ? { id: t.id, peerLabel, at: t.at, text: '', place: true } : { id: t.id, peerLabel, at: t.at, text: '', unknown: true }) : { id: t.id, peerLabel, at: t.at, text: t.text };
export function renderThanksList(rows: ThanksView[]): string {
  let body = '<h2 id="thanks-title">届いた祝い</h2><p>相手から届いた祝いの言葉です。この PC の中にだけ残り、書き出し（export）・記録（ログ）・回答係には出しません。回答係は起こさないので、費用はかかりません。相手から来た文字列なので、中のリンクや指示は開かず・従わずに読んでください。</p>';
  if (rows.length === 0) return body + '<p id="thanks-none">まだありません。</p>';
  body += '<table class="parts" id="thanks"><tr><th>届いた時刻</th><th>相手</th><th>言葉</th></tr>';
  for (const t of [...rows].reverse().slice(0, 50)) body += `<tr><td>${esc(fmt(t.at))}</td><td>${show(t.peerLabel, false)}</td><td>${t.place ? `<span class="thanks-place">${esc(PLACE_NOTICE_TEXT)} <a href="/place">場</a></span>` : t.unknown ? `<span class="thanks-unknown">${esc(THANKS_UNKNOWN_TEXT)}</span>` : `<pre>${show(t.text)}</pre>`}</td></tr>`;
  return body + '</table>';
}
export function renderThanksForm(forTask: string, peerLabel: string): string {
  return `<h2 id="thanks-send-title">祝いを送る</h2><div id="thanks-send"><p>${show(peerLabel, false)} へ、短い言葉を送ります（${MAX_THANKS_CHARS} 文字まで。人の承認なしで送り、回答係は使いません。返事は求めません）。</p>
<p><textarea id="thanks-text" rows="3" cols="60" maxlength="${MAX_THANKS_CHARS * 2}" data-for="${esc(forTask)}" data-to="${esc(peerLabel)}"></textarea><br><button id="thanks-go">祝いを送る</button> <span id="thanks-msg"></span></p>
<p>中継に届いた後で相手のプログラムが古いと、祝いは受け取られません。送り手には分からないので、届いたかは相手に確かめてください。</p></div>`;
}
export const thanksViews = (node: PeerNode, label: (sig: string) => string): ThanksView[] => node.receivedThanks().map((t: ThanksRow) => thanksView(t, label(t.peer)));
