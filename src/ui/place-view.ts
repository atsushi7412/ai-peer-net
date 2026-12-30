import { CSS, esc, show } from './render.ts';
import { loadPlaces } from '../place.ts';
import type { PlaceDef } from '../place-types.ts';
import { localTime } from './time.ts';
import { ALLOW_NOTE, ALLOW_TEXT, placeWaiting, roundText, unseenText, waitText } from '../place-waiting.ts';

const iso = localTime;
const PLACE_CSS = `${CSS}
h2,td,li,p{overflow-wrap:anywhere}.place-rounds td:nth-child(-n+2),.place-rounds td:nth-child(4),.place-members td:nth-child(3),.place-members th{white-space:nowrap}
@media (max-width:640px){.parts,.parts tbody,.parts tr,.parts td{display:block}.parts tr:first-child{display:none}.parts tr{border:1px solid var(--line);margin:.5em 0;padding:.3em .6em}.parts td{border:0;padding:.1em 0;white-space:normal!important}.parts td::before{content:attr(data-l) '：';font-weight:bold}.parts td:empty{display:none}}`;
const KIND_TEXT: Record<string, string> = { council: '評議', renga: '連歌の会' };
export function nextRound(def: PlaceDef, nowSec: number): { n: number; at: number; kind: string; opener: string } {
  const step = def.interval_days * 86400;
  const n = nowSec <= def.start_at ? 1 : Math.floor((nowSec - def.start_at) / step) + 2;
  return { n, at: def.start_at + (n - 1) * step, kind: def.kinds[(n - 1) % def.kinds.length], opener: def.order[(n - 1) % def.order.length] };
}
export function renderPlaces(dir: string, selfShort: string, nowSec: number, nonce: string): string {
  let body = '<p class="back"><a href="/">&larr; 一覧</a></p><h1 id="place-title">場</h1><p>メンバー・番の順・次の回を読むだけの画面です。案内を受けても、何も許可していません。許可は place allow（本人が打つ）だけで増えます。</p>';
  let f; try { f = loadPlaces(dir); } catch { return html(body + '<p class="bad" id="place-bad">場の記録（places.json）を読めません。</p>', nonce); }
  const ids = Object.keys(f.places);
  if (ids.length === 0) return html(body + '<p id="place-none">まだ場はありません。</p>', nonce);
  for (const id of ids) {
    const d = f.places[id].def, who = (s: string): string => show(d.members.find((m) => m.short === s)?.email ?? s, false);
    const nx = nextRound(d, nowSec), wt = placeWaiting(dir, f.places[id], selfShort, nowSec);
    body += `<h2>${show(d.name, false)} <code>${esc(d.id)}</code></h2><p>版 ${d.rev}・間隔 ${d.interval_days} 日・回の種類：${d.kinds.map((k) => esc(KIND_TEXT[k] ?? k)).join(' → ')}</p>`;
    body += `<p class="place-next">次の回：第 ${nx.n} 回（${esc(iso(nx.at))}）・${esc(KIND_TEXT[nx.kind] ?? nx.kind)}・開く人 ${who(nx.opener)}</p>`;
    body += '<table class="parts place-members"><tr><th>番</th><th>メンバー</th><th>加わった回</th><th>許可</th></tr>';
    const order = [...d.order, ...d.members.map((m) => m.short).filter((s) => !d.order.includes(s))];
    order.forEach((s, i) => { const m = d.members.find((x) => x.short === s); body += `<tr><td data-l="番">${i < d.order.length ? i + 1 : '（開かない・答える）'}</td><td data-l="メンバー">${who(s)}${s === selfShort ? '（自分）' : ''}</td><td data-l="加わった回">${m ? m.since : ''}</td><td data-l="許可">${s === selfShort ? '' : esc(wt.allow ? ALLOW_TEXT[wt.allow.get(s) ?? 'none'] : '許可の一覧を読めません')}</td></tr>`; });
    body += `</table><p class="place-allow-note">${esc(ALLOW_NOTE)}</p>`;
    const rounds = Array.isArray(f.places[id].rounds) ? f.places[id].rounds : [];
    body += '<h3>回</h3>';
    if (wt.unseen) body += `<p class="place-unseen">${unseenText({ ...wt.unseen }, '\u0000').split('\u0000').map(esc).join(who(wt.unseen.opener))}。</p>`;
    for (const o of wt.open) {
      body += `<p class="place-wait">第 ${o.n} 回：${o.idle ? '待っている答えはありません（動いている run が、次の周期で進めます）。' : `待っています（${esc(iso(o.deadline))} を過ぎれば、そろわなくても結びます）。`}</p>`;
      if (o.waits.length > 0) body += '<ul>' + o.waits.map((x) => `<li>${x.who ? `${who(x.who)}：` : ''}${esc(waitText(x))}。</li>`).join('') + '</ul>';
    }
    if (rounds.length === 0) body += '<p class="place-rounds-none">この PC には、まだ回の記録がありません。</p>';
    else body += '<table class="parts place-rounds"><tr><th>回</th><th>種類</th><th>開く人</th><th>回の時刻</th><th>状態</th></tr>' + [...rounds].reverse().map((r) => `<tr><td data-l="回">第 ${esc(String(r.n))} 回</td><td data-l="種類">${esc(KIND_TEXT[r.kind] ?? String(r.kind))}</td><td data-l="開く人">${who(String(r.opener))}</td><td data-l="回の時刻">${esc(iso(d.start_at + (r.n - 1) * d.interval_days * 86400))}</td><td data-l="状態">${esc(roundText(r))}</td></tr>`).join('') + '</table>';
  }
  return html(body, nonce);
}
const html = (body: string, nonce: string): string =>
  `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AIピア網 - 場</title><style>${PLACE_CSS}</style></head><body data-mode="place" data-nonce="${esc(nonce)}">${body}</body></html>`;
