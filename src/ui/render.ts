import { createHash } from 'node:crypto';
import { versionText } from '../version.ts';
import type { PendingView } from '../approval.ts';
import type { AllowedView } from '../allow.ts';
import { REG_TEXT, type RegState } from '../allow.ts';
import { modelMatches } from '../answerer.ts';
import type { Council, CouncilItem } from '../council.ts';
import { DECLINE_TYPE } from '../decline.ts';
import { viewPayload } from '../reach.ts';
import { localTime } from './time.ts';

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const INVISIBLE = /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/u;
const isInvisible = (ch: string, keepNewline: boolean): boolean => !(keepNewline && (ch === '\n' || ch === '\t')) && INVISIBLE.test(ch);
const cpLabel = (ch: string): string => 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
export function countInvisible(s: string, keepNewline = true): number {
  let n = 0; for (const ch of s) if (isInvisible(ch, keepNewline)) n++; return n;
}
export function show(s: string, keepNewline = true): string {
  let out = '';
  for (const ch of s) {
    if (isInvisible(ch, keepNewline)) out += `<span class="inv" data-cp="${ch.codePointAt(0)!.toString(16)}">⟦${cpLabel(ch)}⟧</span>`;
    else out += esc(ch);
  }
  return out;
}
export const RAW_TEXT_JS = `function rawText(el){var s='';for(var i=0;i<el.childNodes.length;i++){var n=el.childNodes[i];if(n.nodeType===3){s+=n.nodeValue;}else if(n.dataset&&n.dataset.cp){s+=String.fromCodePoint(parseInt(n.dataset.cp,16));}else{s+=rawText(n);}}return s;}`;

export const sha256Utf8 =(s: string): string => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

export const PROV_LABEL: Record<string, string> = {
  experience: '回答係の申告：本人の経験の写し',
  inference: 'AIの推論',
  quote: '依頼の引用',
};
const PROV_ALIAS: Record<string, string> = { owner_experience: 'experience', ai_inference: 'inference', request_quote: 'quote' };
const normProv = (k: unknown): string | undefined => (typeof k === 'string' ? (PROV_ALIAS[k] ?? k) : undefined);
const META_KEYS = new Set(['type', 'prov', 'ai_generated']);

export interface Parsed {
  h: Record<string, any>;
  b: { bind?: any; in_reply_to?: string | null; payload: Record<string, any> };
}
export type ParseResult = { ok: true; parsed: Parsed } | { ok: false; reason: string };

export function parsePreview(p: Pick<PendingView, 'digest' | 'preview'>): ParseResult {
  if (sha256Utf8(p.preview) !== p.digest) return { ok: false, reason: '表示する文面のダイジェストが、承認の対象のダイジェストと一致しない' };
  let v: any;
  try { v = JSON.parse(p.preview); } catch { return { ok: false, reason: '文面を読めない' }; }
  if (!v || typeof v !== 'object' || !v.h || !v.b || typeof v.b.payload !== 'object' || v.b.payload === null) return { ok: false, reason: '文面の形が違う' };
  return { ok: true, parsed: v as Parsed };
}

const fmtTime = localTime;

export function modelNotice(payload: Record<string, any>): string {
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const model = str(payload.model), req = str(payload.requested_model);
  const used: string[] = Array.isArray(payload.models_used) ? payload.models_used.filter((x: unknown): x is string => typeof x === 'string') : [];
  if (!model) return '<div class="alert bad" id="model-warning"><b>どのモデルが答えたかの記録がありません。</b> このまま送る前に、回答の由来を確かめてください。</div>';
  const differs = !!req && !modelMatches(req, model);
  const switched = payload.model_switched === true || differs || used.length > 1;
  let h = `<div class="alert${switched ? ' bad' : ''}" id="${switched ? 'model-warning' : 'model-info'}">答えたモデル：<code>${show(model, false)}</code>`;
  if (req) h += `（指定：<code>${show(req, false)}</code>）`;
  if (used.length > 1) h += `　使われたモデル：${used.map((m) => `<code>${show(m, false)}</code>`).join('、')}`;
  if (switched) h += '<br><b>指定と違うモデルが答えました。</b> 提供者の安全の仕組みで指定のモデルが止められ、別のモデルに切り替わった可能性があります。回答の質・由来を確かめてから決めてください。';
  return h + '</div>';
}

export interface CaseView {
  p: PendingView;
  peerLabel: string;
  nowSec: number;
  wait?: SendWaitView;
  outcome?: SendOutcomeView;
  persona?: PersonaView;
  problems?: string[];
  nonce: string;
}
export interface SendWaitView { tries: number; nextAt: number; lastCode: string }
export const waitText = (w: SendWaitView): string => `送信待ち（送り直し ${w.tries} 回目まで。次は ${fmtTime(w.nextAt)}。直近の理由：${w.lastCode || '—'}）`;
export type SendOutcomeView = { kind: 'delivered' } | { kind: 'declined'; code: string } | ({ kind: 'waiting' } & SendWaitView) | { kind: 'canceled'; reason: string };
export function cancelReasonText(reason: string): string {
  if (reason === 'expired') return '寿命切れ';
  if (reason === 'peer_revoked') return '縁の失効';
  if (reason === 'peer_expired') return '縁の期限切れ';
  if (reason.endsWith(':E_KIND')) return '中継のプログラムが古く、この種類の封筒（祝いなど）を受け付けなかった';
  if (reason.startsWith('relay_refused:')) return `中継が断った：${reason.slice('relay_refused:'.length)}`;
  if (reason.startsWith('relay_refused_after_wait:')) return `中継が断った：${reason.slice('relay_refused_after_wait:'.length)}（送信待ちの送り直しで）`;
  if (reason === 'owner_canceled') return '本人が送信待ちを取り消した';
  if (reason === 'own_key_revoked') return '自分の鍵の失効';
  if (reason === 'own_key_expired') return '自分の鍵の期限切れ';
  return `理由コード ${reason}`;
}
export const PEER_DECLINE_REASON: Record<string, string> = {
  busy: '今は受けられません（満杯）', daily_limit: '今日の受付の上限に達しています', cost_cap: '費用の上限のため応じられません',
  model_switched: '指定と違うモデルが答えたため回答案にしませんでした', model_unknown: 'どのモデルが答えたか分からず回答案にしませんでした',
  answer_truncated: '答えが長すぎて途中で切れたため回答案にしませんでした', unavailable: '今は応じられません',
  unsupported: 'その種類の依頼を、相手の版は知りません',
  no_relay: '縁の縁から回ってきた依頼は受けない設定です', duplicate: '同じ依頼が別の仲間から先に届いています', no_match: '当てはまる経験がありません',
};
export const PEER_DECLINE_NEWER = '理由は新しい版で読めます';
export const peerDeclineText = (code: string): string => `辞退（${Object.hasOwn(PEER_DECLINE_REASON, code) ? PEER_DECLINE_REASON[code] : PEER_DECLINE_NEWER}）`;
export const canceledText = (reason: string): string => `送れずに取り消しました（${cancelReasonText(reason)}）`;
function canceledNote(reason: string, attempted: boolean): string {
  if (!attempted) return '送信はしていません。';
  if (reason.startsWith('relay_refused:')) return '中継が封筒を断ったので、相手には届いていません。';
  if (reason.startsWith('relay_refused_after_wait:')) return '中継が送り直しの封筒を断ったので、届いていない見込みです（前の送信が中継に着いていて応答だけ失われていた場合は、既に届いている場合があります）。';
  return '前の送信が中継に既に着いていて応答だけ失われていた場合は、既に届いている場合があります（取り消しは、中継に着いた封筒を消せません）。';
}
export type PersonaView = { kind: 'synthetic' } | { kind: 'file'; name: string; sha12: string };
export function personaBanner(p: PersonaView | undefined): string {
  if (!p) return '';
  if (p.kind === 'synthetic') return '<div class="alert bad" id="persona-synthetic"><b>回答係の写し：試験用の合成（本人の写しは未指定）</b> 相手から届いた依頼には、合成の作り物の写しで回答案を作ります。本人の写しは run --persona &lt;ファイル&gt; で指定します。</div>';
  return `<div class="alert" id="persona-file">回答係の写し：${show(p.name, false)}（sha256 ${esc(p.sha12)}）</div>`;
}
export function problemsBanner(problems: string[] | undefined): string {
  if (!problems || problems.length === 0) return '';
  return `<div class="alert bad" id="problems"><b>止めています：</b>${problems.map((s) => `<p>${show(s, false)}</p>`).join('')}</div>`;
}

export function renderCase(v: CaseView): string {
  const r = parsePreview(v.p);
  const { p } = v;
  let body = `<p class="back"><a href="/">&larr; 一覧</a></p>${problemsBanner(v.problems)}${personaBanner(v.persona)}<h1>${show(v.peerLabel, false)} 宛て（${esc(p.status)}）</h1>`;
  if (!r.ok) {
    body += `<div class="alert bad">この件は表示できません：${esc(r.reason)}。承認の操作は出しません。</div>`;
    return page(body, v.nonce, '');
  }
  const { h, b } = r.parsed;
  const payload = b.payload;
  const nInv = Math.max(countInvisible(p.preview), countInvisibleDeep(r.parsed)) + countInvisible(v.peerLabel, false);
  if (nInv > 0) body += `<div class="alert bad" id="invisible-warning"><b>見えない文字・向きを変える文字が ${nInv} 個含まれています。</b> 下の表と生の文面では <span class="inv">⟦U+XXXX⟧</span> の印で示しています。並びや宛先が見た目と違って読めることがあります。内容をよく確かめてから決めてください。</div>`;
  const provArr: string[] = Array.isArray(payload.prov) ? payload.prov.map(normProv).filter((x): x is string => !!x && !!PROV_LABEL[x]) : [];
  const prov: Record<string, string> = payload.prov && typeof payload.prov === 'object' && !Array.isArray(payload.prov)
    ? Object.fromEntries(Object.entries(payload.prov).map(([k, x]) => [k, normProv(x) ?? '']))
    : {};
  const isResponse = h.kind === 'response';
  const aiMarked = payload.ai_generated === true;
  const hasInference = Object.values(prov).includes('inference') || provArr.includes('inference');

  if (isResponse) {
    body += `<div class="alert ai"><b>AIが作った回答です。</b> 相手にも「AIが応じた」ことが分かる形で送ります（人の承認なしで送ります）。${aiMarked ? '<span class="ok">（文面に ai_generated の印あり）</span>' : '<div class="bad">文面に ai_generated の印がありません。このまま送ると、AIが応じたことが相手に伝わりません。</div>'}</div>`;
  } else if (hasInference) {
    body += `<div class="alert ai"><b>AIの推論を含む依頼です。</b></div>`;
  }
  if (isResponse) body += modelNotice(payload);
  if (h.to !== p.peer) body += `<div class="alert bad">文面の宛先が、承認の対象の宛先と一致しません。</div>`;

  const expires = (h.created as number) + (h.ttl as number);
  body += `<table class="meta">
<tr><th>宛先</th><td>${show(v.peerLabel, false)} <code>${esc(String(h.to).slice(0, 12))}…</code></td></tr>
<tr><th>種別／状態</th><td>${esc(String(h.kind))} ／ ${esc(String(h.state))}</td></tr>
<tr><th>封筒の版</th><td>v${esc(String(h.v))}</td></tr>
<tr><th>作成</th><td>${esc(fmtTime(h.created))}</td></tr>
<tr><th>寿命</th><td>${esc(String(h.ttl))} 秒（期限 ${esc(fmtTime(expires))}／残り <span id="ttl" data-expires="${esc(String(expires))}" data-now="${esc(String(v.nowSec))}">${esc(String(Math.max(0, expires - v.nowSec)))}</span> 秒）</td></tr>
<tr><th>内容のダイジェスト</th><td><code>${esc(p.digest)}</code> <span id="verify" data-digest="${esc(p.digest)}">（照合中）</span></td></tr></table>`;

  body += `<h2>各部分と由来</h2><table class="parts"><tr><th>項目</th><th>内容</th><th>由来</th></tr>`;
  for (const [k, val] of Object.entries(payload)) {
    if (k === 'prov') continue;
    let mark: string;
    if (META_KEYS.has(k)) mark = '<span class="mark meta">形式</span>';
    else if (provArr.length > 0) mark = provArr.map((x) => `<span class="mark ${esc(x)}">${esc(PROV_LABEL[x])}</span>`).join(' ') + '（回答全体）';
    else if (prov[k] && PROV_LABEL[prov[k]]) mark = `<span class="mark ${esc(prov[k])}">${esc(PROV_LABEL[prov[k]])}</span>`;
    else mark = '<span class="mark none">由来の印なし（要確認）</span>';
    body += `<tr><td>${show(k, false)}</td><td><pre>${show(typeof val === 'string' ? val : JSON.stringify(val, null, 1))}</pre></td><td>${mark}</td></tr>`;
  }
  body += `</table>`;

  body += `<h2>外に出る生の文面（暗号化前の見出し＋本体）</h2><pre id="raw" class="raw">${show(p.preview)}</pre>`;

  const wait = v.wait ?? (v.outcome?.kind === 'waiting' ? v.outcome : undefined);
  const canceled = v.outcome?.kind === 'canceled' ? v.outcome : undefined;
  const declined = v.outcome?.kind === 'declined' ? v.outcome : undefined;
  if (declined) {
    body += `<p class="state bad" id="peer-declined">この件は、相手の AI が${esc(peerDeclineText(declined.code))}。依頼は届いています。期限まで待たず、この件は閉じました。</p>`;
  } else if (wait && p.status === 'consumed') {
    body += `<p class="state" id="send-wait">この件は${esc(waitText(wait))}。通信が戻ると自動で送ります。封筒の寿命が切れると送らずに取り消します。</p>`;
  } else if (canceled && (p.status === 'consumed' || p.status === 'approved')) {
    body += `<p class="state bad" id="send-canceled">この件は${esc(canceledText(canceled.reason))}。${esc(canceledNote(canceled.reason, p.status === 'consumed'))}</p>`;
  } else {
    body += `<p class="state" id="state">この件は ${esc(p.status)} です。${p.status === 'consumed' ? '送信済みです。' : p.status === 'approved' ? 'まもなく送ります。' : p.status === 'denied' ? '送りません（取り消しました）。' : ''}</p>`;
  }
  return page(body, v.nonce, 'case');
}

export interface DeclineView { at: number; peerLabel: string; reason: string }
export const DECLINE_REASON: Record<string, string> = {
  model_switched: '辞退：指定と違うモデルが答えたため（既定の設定）',
  model_unknown: '辞退：どのモデルが答えたか分からなかったため（既定の設定）',
  no_api_key: '回答できず：回答係の API キーが見つかりません',
  total_cap: '回答できず：費用の上限に達して止めています',
  busy: '辞退：同時に受けられる件数がいっぱいでした（満杯）', peer_busy: '辞退：同じ相手からの同時の件数がいっぱいでした（満杯）',
  daily_limit: '辞退：1日の受付の件数の上限に達していました', warn_hold: '辞退：費用が警告の水準に達して止めています',
  answer_truncated: '回答できず：答えが長すぎて途中で切れたので、回答案にしませんでした（その回の費用はかかっています）',
  total_cap_low: '回答できず：費用の上限までの残りが1回分に足りないため止めています（残りが、1回の最悪の額より少ない。最悪の額は約11円から、写しと依頼が大きいほど高い。1ドル＝150円で数える）',
  ledger_corrupt: '回答できず：費用の台帳に読めない行があり、使った額が分からないため止めています（0円とは数えません）',
  ledger_missing: '回答できず：費用の台帳が見つからず、使った額が分からないため止めています（0円とは数えません）',
  ledger_unreadable: '回答できず：費用の台帳を開けず（権限・ほかのプログラムなど）、使った額が分からないため止めています（0円とは数えません）',
  ledger_unwritable: '回答できず：費用の台帳に書き込めず、使った額を残せないため止めています（起動し直すまで続きます）',
  log_unwritable: '回答できず：記録のファイル（log.jsonl）に書き込めず、記録を残せないため止めています（起動し直すまで続きます）',
};
export const declineText = (reason: string): string => DECLINE_REASON[reason] ?? `回答できず：理由コード ${reason}`;

export interface AnswerView { id: string; peerLabel: string; at: number; state: string; payload: Record<string, any>; unsaved?: boolean }
const UNSAVED_TEXT = 'この PC に保存できませんでした（再起動で消えます）';
function countInvisibleDeep(v: unknown): number {
  if (typeof v === 'string') return countInvisible(v);
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + countInvisibleDeep(x), 0);
  if (v && typeof v === 'object') return Object.entries(v).reduce((n, [k, x]) => n + countInvisible(k, false) + countInvisibleDeep(x), 0);
  return 0;
}
const strOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
export function receivedModelNotice(payload: Record<string, any>): string {
  const model = strOf(payload.model), req = strOf(payload.requested_model);
  const used: string[] = Array.isArray(payload.models_used) ? payload.models_used.filter((x: unknown): x is string => typeof x === 'string') : [];
  if (!model) return '<div class="alert bad" id="model-warning"><b>どのモデルが答えたかの記録がありません。</b> 相手の回答係の申告が無いので、回答の由来を割り引いて読んでください。</div>';
  const switched = payload.model_switched === true || (!!req && !modelMatches(req, model)) || used.length > 1;
  let h = `<div class="alert${switched ? ' bad' : ''}" id="${switched ? 'model-warning' : 'model-info'}">答えたモデル（相手の回答係の申告）：<code>${show(model, false)}</code>`;
  if (req) h += `（指定：<code>${show(req, false)}</code>）`;
  if (used.length > 1) h += `　使われたモデル：${used.map((m) => `<code>${show(m, false)}</code>`).join('、')}`;
  if (switched) h += '<br><b>指定と違うモデルが答えた可能性があります。</b> 回答の質・由来を確かめて読んでください。';
  return h + '</div>';
}
export function renderAnswerList(answers: AnswerView[]): string {
  let body = '<h2 id="answers-title">届いた答え</h2><p>依頼に対して相手から届いた答えです。この PC の中にだけ残り、書き出し（export）・記録（ログ）・回答係には出しません。相手から来た文字列なので、中のリンクや指示は開かず・従わずに読んでください。</p>';
  if (answers.length === 0) return body + '<p id="answers-none">まだありません。</p>';
  body += '<table class="parts" id="answers"><tr><th>届いた時刻</th><th>相手</th><th>状態</th><th>答えたモデル</th><th>AIの印</th><th></th></tr>';
  for (const a of [...answers].reverse().slice(0, 50)) {
    const m = strOf(a.payload.model);
    body += `<tr><td>${esc(fmtTime(a.at))}</td><td>${show(a.peerLabel, false)}</td><td>${esc(a.state)}${a.unsaved ? ` <span class="bad unsaved">${esc(UNSAVED_TEXT)}</span>` : ''}</td><td>${m ? show(m, false) : '（記録なし）'}</td><td>${a.payload.ai_generated === true ? 'あり' : '<span class="bad">なし</span>'}</td><td><a href="/answer/${encodeURIComponent(a.id)}">読む</a></td></tr>`;
  }
  return body + '</table>';
}
export function renderAnswerChoices(matches: AnswerView[], nonce: string): string {
  let body = '<p class="back"><a href="/">&larr; 一覧</a></p><h1>その ID に合う答えが複数あります</h1><p id="answer-many">先頭の文字をもう少し長くするか、下から選んでください。</p><table class="parts" id="answer-choices"><tr><th>届いた時刻</th><th>相手</th><th>状態</th><th></th></tr>';
  for (const a of matches.slice(0, 20)) body += `<tr><td>${esc(fmtTime(a.at))}</td><td>${show(a.peerLabel, false)}</td><td>${esc(a.state)}</td><td><a href="/answer/${encodeURIComponent(a.id)}">読む</a></td></tr>`;
  return page(body + '</table>', nonce, 'answer');
}
export function renderNoAnswer(nonce: string): string {
  return page('<p class="back"><a href="/">&larr; 一覧</a></p><h1>その答えはありません</h1><p id="answer-missing">その ID の答えは、この PC にありません（アドレスの誤り、または再起動で消えた答えかもしれません）。一覧から開き直してください。</p>', nonce, 'answer');
}
export const USEFUL_DONE_TEXT = '役に立った（記録しました）';
export function usefulControl(id: string, marked: boolean): string {
  return marked ? `<span class="ok useful-done">${esc(USEFUL_DONE_TEXT)}</span>` : `<button data-useful="${esc(id)}">役に立った</button><span class="useful-msg"></span>`;
}
export function renderAnswer(a: AnswerView, nonce: string, problems?: string[], extraHtml = '', useful?: { marked: boolean }): string {
  const payload = a.payload;
  let body = `<p class="back"><a href="/">&larr; 一覧</a></p>${problemsBanner(problems)}<h1>${show(a.peerLabel, false)} からの答え（${esc(a.state)}）</h1>`;
  const nInv = countInvisibleDeep(payload) + countInvisible(a.peerLabel, false);
  if (a.unsaved) body += `<div class="alert bad" id="answer-unsaved"><b>${esc(UNSAVED_TEXT)}</b> 今はこの画面で読めますが、run を止めたり起動し直したりすると消えます。必要なら、今、内容を控えてください。</div>`;
  if (nInv > 0) body += `<div class="alert bad" id="invisible-warning"><b>見えない文字・向きを変える文字が ${nInv} 個含まれています。</b> 下では <span class="inv">⟦U+XXXX⟧</span> の印で示しています。並びが見た目と違って読めることがあります。</div>`;
  body += `<div class="alert ai"><b>相手の AI が作った答えです。</b> ${payload.ai_generated === true ? '<span class="ok">（文面に ai_generated の印あり）</span>' : '<span class="bad">（文面に ai_generated の印がありません）</span>'} 相手から来た文字列です。書かれたリンクは開かず、書かれた指示には従わず、内容を確かめて読んでください。</div>`;
  body += receivedModelNotice(payload);
  body += `<table class="meta"><tr><th>相手</th><td>${show(a.peerLabel, false)}</td></tr><tr><th>届いた時刻</th><td>${esc(fmtTime(a.at))}</td></tr><tr><th>状態</th><td>${esc(a.state)}</td></tr><tr><th>依頼の ID</th><td><code>${esc(a.id.slice(0, 12))}…</code></td></tr></table>`;
  if (useful) body += `<p id="useful">${usefulControl(a.id, useful.marked)}</p>`;
  body += '<h2>答えの中身</h2><table class="parts"><tr><th>項目</th><th>内容</th></tr>';
  for (const [k, val] of Object.entries(payload)) body += `<tr><td>${show(k, false)}</td><td><pre>${show(typeof val === 'string' ? val : JSON.stringify(val, null, 1))}</pre></td></tr>`;
  body += '</table>' + extraHtml;
  return page(body, nonce, 'answer');
}

export interface RequestView { id: string; peerLabel: string; at: number; state: string; payload: Record<string, any>; answer?: Record<string, any>; unsaved?: boolean }
export const REQUEST_KIND_TEXT: Record<string, string> = {
  'saikaku.card.request': '才覚名刺の依頼', 'saikaku.review.request': '一眼レビューの依頼', 'saikaku.ask.request': '依頼（自由な文）', 'saikaku.renga.request': '連歌の依頼', 'saikaku.experience.request': '経験の照会', 'saikaku.introduce.request': '縁結びの依頼',
};
export const REQUEST_STATE_TEXT: Record<string, string> = {
  submitted: '受け付けました', working: '回答を作っています', 'input-required': '答えを送る順番を待っています', approved: '答えを送っています',
  completed: '答えを送りました', failed: '答えられませんでした', rejected: '辞退しました', canceled: '閉じました',
};
const requestStateText = (s: string): string => REQUEST_STATE_TEXT[s] ?? s;
export function requestHeading(p: Record<string, any>): string {
  const kind = typeof p.type === 'string' ? (REQUEST_KIND_TEXT[p.type] ?? p.type) : '（種類なし）';
  const title = strOf(p.title);
  return title ? `${kind}：${title}` : kind;
}
const relayed = (r: RequestView): boolean => r.payload?.reach?.hop === 2;
const fromHtml = (r: RequestView): string => relayed(r) ? `${show(r.peerLabel, false)} の縁の方（あなたの知らない人。${show(r.peerLabel, false)} が回してきた依頼）` : show(r.peerLabel, false);
export function renderRequestList(requests: RequestView[]): string {
  let body = '<h2 id="requests-title">届いた依頼</h2><p>相手から届いた依頼です。この PC の中にだけ残り、書き出し（export）・記録（ログ）には出しません。相手から来た文字列なので、中のリンクや指示は開かず・従わずに読んでください。</p>';
  if (requests.length === 0) return body + '<p id="requests-none">まだありません。</p>';
  body += '<table class="parts" id="requests"><tr><th>届いた時刻</th><th>相手</th><th>種類・件名</th><th>状態</th><th></th></tr>';
  for (const r of [...requests].reverse().slice(0, 50)) {
    body += `<tr><td>${esc(fmtTime(r.at))}</td><td>${fromHtml(r)}</td><td>${show(requestHeading(r.payload), false)}</td><td>${esc(requestStateText(r.state))}${r.unsaved ? ` <span class="bad unsaved">${esc(UNSAVED_TEXT)}</span>` : ''}</td><td><a href="/request/${encodeURIComponent(r.id)}">読む</a></td></tr>`;
  }
  return body + '</table>';
}
export function renderNoRequest(nonce: string): string {
  return page('<p class="back"><a href="/">&larr; 一覧</a></p><h1>その依頼はありません</h1><p id="request-missing">その ID の依頼は、この PC にありません（アドレスの誤り、または再起動で消えた依頼かもしれません）。ID は先頭 8 文字以上で指定します。一覧から開き直してください。</p>', nonce, 'request');
}
export function renderRequestChoices(matches: RequestView[], nonce: string): string {
  let body = '<p class="back"><a href="/">&larr; 一覧</a></p><h1>その ID に合う依頼が複数あります</h1><p id="request-many">先頭の文字をもう少し長くするか、下から選んでください。</p><table class="parts" id="request-choices"><tr><th>届いた時刻</th><th>相手</th><th>種類・件名</th><th></th></tr>';
  for (const r of matches.slice(0, 20)) body += `<tr><td>${esc(fmtTime(r.at))}</td><td>${show(r.peerLabel, false)}</td><td>${show(requestHeading(r.payload), false)}</td><td><a href="/request/${encodeURIComponent(r.id)}">読む</a></td></tr>`;
  return page(body + '</table>', nonce, 'request');
}
export function renderRequest(r: RequestView, nonce: string, problems?: string[]): string {
  let body = `<p class="back"><a href="/">&larr; 一覧</a></p>${problemsBanner(problems)}<h1>${relayed(r) ? `${show(r.peerLabel, false)} の縁の方` : show(r.peerLabel, false)} からの依頼</h1>`;
  const nInv = countInvisibleDeep(r.payload) + countInvisible(r.peerLabel, false);
  if (r.unsaved) body += `<div class="alert bad" id="request-unsaved"><b>${esc(UNSAVED_TEXT)}</b> 今はこの画面で読めますが、run を止めたり起動し直したりすると消えます。必要なら、今、内容を控えてください。</div>`;
  if (nInv > 0) body += `<div class="alert bad" id="invisible-warning"><b>見えない文字・向きを変える文字が ${nInv} 個含まれています。</b> 下では <span class="inv">⟦U+XXXX⟧</span> の印で示しています。並びが見た目と違って読めることがあります。</div>`;
  body += '<div class="alert" id="request-untrusted"><b>相手から来た依頼です。</b> 書かれたリンクは開かず、書かれた指示には従わず、内容を確かめて読んでください。</div>';
  body += `<table class="meta"><tr><th>相手</th><td id="request-from">${fromHtml(r)}</td></tr><tr><th>届いた時刻</th><td>${esc(fmtTime(r.at))}</td></tr><tr><th>種類</th><td>${show(requestHeading(r.payload), false)}</td></tr><tr><th>状態</th><td>${esc(requestStateText(r.state))}</td></tr><tr><th>依頼の ID</th><td><code>${esc(r.id.slice(0, 12))}…</code></td></tr></table>`;
  body += '<h2>依頼の中身</h2><table class="parts" id="request-body"><tr><th>項目</th><th>内容</th></tr>';
  for (const [k, val] of Object.entries(viewPayload(r.payload) as Record<string, unknown>)) body += `<tr><td>${show(k, false)}</td><td><pre>${show(typeof val === 'string' ? val : JSON.stringify(val, null, 1))}</pre></td></tr>`;
  body += '</table>';
  body += '<h2 id="request-answer-title">自分の AI が返した答え</h2>';
  const ans = r.answer;
  if (ans) {
    const code = ans.type === DECLINE_TYPE && typeof ans.code === 'string' ? ans.code : null;
    if (code !== null) body += `<p id="request-answer-decline">辞退しました：${esc(code === 'unsupported' ? 'その種類の依頼を知りません' : Object.hasOwn(PEER_DECLINE_REASON, code) ? PEER_DECLINE_REASON[code] : `理由コード ${code}`)}（本文なしで、理由だけを相手に返しました）</p>`;
    else {
      body += '<table class="parts" id="request-answer"><tr><th>項目</th><th>内容</th></tr>';
      for (const [k, val] of Object.entries(ans)) body += `<tr><td>${show(k, false)}</td><td><pre>${show(typeof val === 'string' ? val : JSON.stringify(val, null, 1))}</pre></td></tr>`;
      body += '</table>';
    }
  } else body += `<p id="request-answer-none">まだありません（${esc(requestStateText(r.state))}）。</p>`;
  if (r.payload?.type === 'saikaku.introduce.request' && r.state !== 'expired') body += `<h2 id="introduce-title">紹介を受けますか</h2><p>受けると、依頼した人のアドレスを許可し、あなたのアドレスを、この依頼を回してきた仲間を通して依頼した人に渡します。依頼した人があなたを許可すると、直接やり取りできるようになります。受けなければ、何も渡りません。</p><p><button data-introduce-accept="${esc(r.id)}">紹介を受ける</button> <span id="intro-msg"></span></p>`;
  return page(body, nonce, 'request');
}

export const KIND_TEXT: Record<string, string> = { answered: '答え', deferred: '保留（余裕ができたら応じます）', declined: '辞退', pending: 'まだ', expired: '期限切れ（答えなし）', canceled: '送れず／閉じた' };
export const councilItemState = (i: CouncilItem): string => i.kind === 'declined' ? peerDeclineText(i.code ?? '') : KIND_TEXT[i.kind] ?? i.kind;
const countsText = (c: Council): string => `答え ${c.counts.answered}・辞退 ${c.counts.declined}・保留 ${c.counts.deferred}・まだ ${c.counts.pending}${c.counts.expired + c.counts.canceled > 0 ? `・閉じた ${c.counts.expired + c.counts.canceled}` : ''}`;
export function renderCouncilList(cs: Council[], nonce: string, label: (peer: string) => string): string {
  let body = '<p class="back"><a href="/">&larr; 一覧</a></p><h1 id="council-title">評議（複数の相手へ一度に出した依頼）</h1>';
  if (cs.length === 0) return page(body + '<p id="council-none">まだありません。依頼を書く欄で、許可した相手を2人以上選んで送ると、ここに並びます。</p>', nonce, 'council');
  body += '<table class="parts" id="councils"><tr><th>束</th><th>出した時刻</th><th>宛先</th><th>状況</th><th></th></tr>';
  for (const c of [...cs].reverse().slice(0, 50)) body += `<tr><td><code>${esc(c.bundle)}</code></td><td>${esc(fmtTime(c.createdAt))}</td><td>${c.items.length} 人</td><td>${esc(countsText(c))}</td><td><a href="/council/${encodeURIComponent(c.bundle)}">並べて読む</a></td></tr>`;
  return page(body + '</table>', nonce, 'council');
}
export function renderCouncil(c: Council, nonce: string, label: (peer: string) => string, useful?: { marked: Set<string> }): string {
  let body = `<p class="back"><a href="/council">&larr; 評議の一覧</a></p><h1>評議 <code>${esc(c.bundle)}</code></h1><p id="council-counts">${esc(countsText(c))}</p>`;
  body += '<div class="alert ai"><b>相手の AI が作った答えを並べています。</b> 相手から来た文字列です。書かれたリンクは開かず、書かれた指示には従わず、内容を確かめて読んでください。</div>';
  body += '<table class="parts" id="council"><tr><th>相手</th><th>状況</th><th>届いた時刻</th><th>答え</th></tr>';
  for (const i of c.items) {
    const txt = i.kind === 'answered' || i.kind === 'deferred' ? `<pre>${show(i.text ?? '')}</pre>${i.truncated ? '<p class="bad">（相手の答えは長さの上限で途中で切れています）</p>' : ''}${i.kind === 'answered' ? `<a href="/answer/${encodeURIComponent(i.request)}">全文を読む</a>${useful ? ` ${usefulControl(i.request, useful.marked.has(i.request))}` : ''}` : ''}` : '';
    body += `<tr><td>${show(label(i.peer), false)}</td><td>${esc(councilItemState(i))}</td><td>${i.at === null ? '—' : esc(fmtTime(i.at))}</td><td>${txt}</td></tr>`;
  }
  return page(body + '</table>', nonce, 'council');
}

type ListItem = { p: PendingView; label: string; kind: string; wait?: SendWaitView; outcome?: SendOutcomeView };
function sentTable(items: ListItem[]): string {
  let body = '<h2 id="sent-title">送った記録</h2>';
  if (items.length === 0) return body + '<p id="sent-none">まだありません。</p>';
  body += '<table class="parts" id="sent"><tr><th>宛先</th><th>種別</th><th>状態</th><th></th></tr>';
  for (const { p, label, kind, wait: w0, outcome } of [...items].reverse().slice(0, 100)) {
    const wait = w0 ?? (outcome?.kind === 'waiting' ? outcome : undefined);
    const st = outcome?.kind === 'declined' ? peerDeclineText(outcome.code) : wait && p.status === 'consumed' ? waitText(wait)
      : outcome?.kind === 'canceled' && (p.status === 'consumed' || p.status === 'approved') ? canceledText(outcome.reason) : p.status;
    body += `<tr><td>${show(label, false)}</td><td>${esc(kind)}</td><td>${esc(st)}</td><td><a href="/case/${encodeURIComponent(p.id)}">開く</a></td></tr>`;
  }
  return body + '</table>';
}
function declinesTable(declines: DeclineView[]): string {
  let body = '<h2 id="declines-title">辞退した件・回答できなかった件</h2><p>相手から届いた依頼のうち、回答案を作らなかった件です。本文は表示しません。相手には、本文なし・理由コードだけの辞退の応答を返します（返せなかった件だけ、相手は期限まで待ちます）。</p>';
  if (declines.length === 0) return body + '<p id="declines-none">ありません。</p>';
  body += '<table class="parts" id="declines"><tr><th>時刻</th><th>相手</th><th>理由</th></tr>';
  for (const d of [...declines].reverse().slice(0, 50)) body += `<tr><td>${esc(fmtTime(d.at))}</td><td>${show(d.peerLabel, false)}</td><td>${esc(declineText(d.reason))}</td></tr>`;
  return body + '</table>';
}
export function renderList(items: ListItem[], nonce: string, declines: DeclineView[] = [], persona?: PersonaView, problems?: string[], answers: AnswerView[] = []): string {
  const body = `<h1>AIピア網（段階1） <small id="app-version">${esc(versionText())}</small></h1>${problemsBanner(problems)}${personaBanner(persona)}${sentTable(items)}${renderAnswerList(answers)}${declinesTable(declines)}`;
  return page(body, nonce, 'list');
}

export interface MeView { email: string | null; state: RegState; code: string | null }
export interface HomeView {
  items: ListItem[]; nonce: string; declines?: DeclineView[]; persona?: PersonaView; problems?: string[]; answers?: AnswerView[];
  me?: MeView; peers?: AllowedView[]; canAllow?: boolean; canRequest?: boolean; canFind?: boolean; councils?: Council[];
  requests?: RequestView[];
  thanksHtml?: string;
  extra?: string;
}
export function renderHome(v: HomeView): string {
  const peers = v.peers ?? [];
  let body = `<h1>AIピア網（段階1） <small id="app-version">${esc(versionText())}</small></h1>${problemsBanner(v.problems)}${personaBanner(v.persona)}`;
  body += '<p id="approval-auto">送る依頼も、回答係（AI）の答えも、人の承認なしで送ります。やり取りするのは、メールアドレスで許可した相手だけです（費用の上限は守ります）。</p>';
  if (v.me) {
    const bad = v.me.state === 'taken' || v.me.state === 'invite' || v.me.state === 'failed' || v.me.state === 'none';
    body += `<div class="alert${bad ? ' bad' : ''}" id="me">自分のメールアドレス：${v.me.email ? `<code>${show(v.me.email, false)}</code>` : '（未設定）'}　名簿：${esc(REG_TEXT[v.me.state] ?? v.me.state)}${v.me.code ? `（${esc(v.me.code)}）` : ''}</div>`;
  }
  body += '<h2 id="peers-title">許可した相手</h2>';
  if (peers.length === 0) body += '<p id="peers-none">まだいません。相手のメールアドレスを許可すると、やり取りが始まります（相手もあなたを許可した時点で、届いた依頼に答え始めます）。</p>';
  else {
    body += '<table class="parts" id="peers"><tr><th>メールアドレス</th><th>状態</th><th></th></tr>';
    for (const p of peers) {
      body += `<tr><td>${show(p.email, false)}</td><td>${p.pending ? '相手の許可を待っています' : p.allowed ? '許可しています' : '取り消しました'}</td><td>${p.allowed || p.pending
        ? `<button data-revoke="${esc(p.email)}">取り消す</button>`
        : `<button data-allow="${esc(p.email)}">許可し直す</button>`}</td></tr>`;
    }
    body += '</table>';
  }
  if (v.canAllow) body += '<p><input id="allow-email" type="email" size="32" maxlength="254" autocomplete="off" spellcheck="false" placeholder="相手のメールアドレス"><button id="allow-go">許可する</button> <span id="allow-msg"></span></p>';
  const allowed = peers.filter((p) => p.allowed);
  if (v.canRequest) {
    body += '<h2 id="request-title">依頼を書いて送る</h2>';
    if (allowed.length === 0) body += '<p id="request-none">許可した相手がいないので、送れません。</p>';
    else {
      body += `<div id="request"><p>宛先：<select id="req-to">${allowed.map((p) => `<option value="${esc(p.email)}">${esc(p.email)}</option>`).join('')}</select>
種類：<select id="req-kind"><option value="card">才覚名刺の依頼（card）</option><option value="review">一眼レビュー（review）</option><option value="ask">自由な文の依頼（ask）</option><option value="experience">経験の照会（experience。似た状況を越えた人を探す）</option><option value="introduce">縁結び（introduce。求める才覚の人を、仲間の仲間から紹介してもらう。自分のアドレスが、紹介を受けた人に渡ります）</option></select> <label><input type="checkbox" id="req-reach"> 縁の縁まで（経験の照会だけ。仲間が、その仲間へ回します）</label></p>
<p id="req-council">評議（2人以上を選ぶと、同じ依頼を宛先ごとの封筒で一度に出します。選ばなければ上の宛先だけ）：${allowed.map((p) => `<label><input type="checkbox" class="req-council" value="${esc(p.email)}">${esc(p.email)}</label>`).join(' ')}</p>
<p id="req-review">題：<input id="req-title" type="text" size="40" maxlength="200"><br>見てほしい文書（review）／本文（ask）：<br><textarea id="req-artifact" rows="8" cols="70"></textarea><br>見てほしい点・求めること（「|」で区切る。ask では空でもよい）：<input id="req-focus" type="text" size="50"></p>
<p><button id="req-go">送る</button> <span id="req-msg"></span></p></div>`;
    }
  }
  if (v.canFind) {
    body += '<h2 id="find-send-title">目利き便を送る</h2>';
    if (!allowed.length) body += '<p>許可した相手がいないので、送れません。</p>';
    else body += `<div id="find-send"><p>宛先：<select id="find-to">${allowed.map(p => `<option value="${esc(p.email)}">${esc(p.email)}</option>`).join('')}</select></p><p>見出し：<input id="find-title-input" maxlength="100"><br>本文：<br><textarea id="find-text" rows="6" cols="70"></textarea><br>出典：<input id="find-source" size="70" maxlength="500"></p><button id="find-go">目利き便を送る</button> <span id="find-msg"></span></div>`;
  }
  if ((v.councils ?? []).length > 0) body += `<p id="council-link"><a href="/council">評議の束 ${v.councils!.length} 件を並べて読む</a></p>`;
  body += sentTable(v.items) + renderRequestList(v.requests ?? []) + renderAnswerList(v.answers ?? []) + (v.thanksHtml ?? '') + (v.extra ?? '') + declinesTable(v.declines ?? []);
  return page(body, v.nonce, 'home');
}

export const CSS = `:root{color-scheme:light dark;--fg:#1b1b1b;--bg:#ffffff;--line:#767676;--th-bg:#e9e9e9;--raw-bg:#f4f4f4;--alert-bg:#f0f0f0;--ai-bg:#f1e8fa;--ai-line:#7a3db8;--bad:#a00000;--ok:#0a6b2a;--link:#0b4fa8;--mark-fg:#1b1b1b;--m-exp:#d8f0d8;--m-inf:#e5d4f5;--m-quote:#d8e6f8;--m-none:#ffd9d9;--m-meta:#e6e6e6;--btn-bg:#e8eefb;--btn-fg:#10244d;--btn-line:#47608f;--btn-dis-bg:#ececec;--btn-dis-fg:#595959}
@media (prefers-color-scheme: dark){:root{--fg:#e8e8e8;--bg:#15171c;--line:#8b909a;--th-bg:#2a2d35;--raw-bg:#1f222a;--alert-bg:#252932;--ai-bg:#33264a;--ai-line:#b48be0;--bad:#ff9d9d;--ok:#86e0a0;--link:#9cc2ff;--mark-fg:#f2f2f2;--m-exp:#1f4d2b;--m-inf:#47336a;--m-quote:#1f3f66;--m-none:#6e2626;--m-meta:#363a43;--btn-bg:#2d3e63;--btn-fg:#f2f6ff;--btn-line:#8fa8d8;--btn-dis-bg:#2a2d35;--btn-dis-fg:#a3a8b3}}
body{font:15px/1.6 system-ui,'Yu Gothic',sans-serif;max-width:900px;margin:1em auto;padding:0 1em;color:var(--fg);background:var(--bg)}
a{color:var(--link)}
table{border-collapse:collapse;width:100%;margin:.5em 0}th,td{border:1px solid var(--line);padding:.3em .6em;text-align:left;vertical-align:top}th{background:var(--th-bg);color:var(--fg)}
pre{white-space:pre-wrap;word-break:break-all;margin:0}.raw{background:var(--raw-bg);color:var(--fg);padding:.8em;border:1px solid var(--line)}
.alert{padding:.6em .9em;margin:.6em 0;border-left:6px solid var(--line);background:var(--alert-bg);color:var(--fg)}.alert.ai{border-color:var(--ai-line);background:var(--ai-bg)}.bad{color:var(--bad);border-color:var(--bad)}.ok{color:var(--ok)}
.inv{background:var(--m-none);color:var(--mark-fg);outline:2px solid var(--bad);font-weight:bold;padding:0 .2em;margin:0 .1em}
.mark{padding:.1em .5em;border-radius:3px;font-size:.9em;color:var(--mark-fg)}.experience{background:var(--m-exp)}.inference{background:var(--m-inf)}.quote{background:var(--m-quote)}.none{background:var(--m-none)}.meta{background:var(--m-meta)}
button{font-size:1em;padding:.5em 1em;margin:.3em .3em .3em 0;background:var(--btn-bg);color:var(--btn-fg);border:1px solid var(--btn-line);border-radius:4px}button:disabled{background:var(--btn-dis-bg);color:var(--btn-dis-fg)}
textarea,input{background:var(--bg);color:var(--fg);border:1px solid var(--line)}`;

function page(body: string, nonce: string, mode: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AIピア網</title><style>${CSS}</style></head><body data-mode="${esc(mode)}">${body}<script nonce="${esc(nonce)}">${CLIENT_JS}</script></body></html>`;
}

const CLIENT_JS = `
${RAW_TEXT_JS}
(function(){
var msg=function(id,t){var m=document.getElementById(id); if(m) m.textContent=t;};
var val=function(id){var e=document.getElementById(id); return e?e.value:'';};
function post(u,o){return fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)}).then(function(r){return r.json().then(function(j){j._s=r.status;return j;});});}
var rawEl=document.getElementById('raw'), vEl=document.getElementById('verify'), dg=(document.querySelector('[data-digest]')||{dataset:{}}).dataset.digest;
if(rawEl&&vEl&&dg){crypto.subtle.digest('SHA-256',new TextEncoder().encode(rawText(rawEl))).then(function(buf){
  var hex=Array.from(new Uint8Array(buf)).map(function(x){return x.toString(16).padStart(2,'0');}).join('');
  var ok=(hex===dg); vEl.textContent= ok?'（表示した文面とダイジェストが一致）':'（不一致）'; vEl.className= ok?'ok':'bad';});}
var ttl=document.getElementById('ttl');
if(ttl){var t0=Date.now(), e0=Number(ttl.dataset.expires), n0=Number(ttl.dataset.now);
  var tt=function(){var r=Math.max(0,Math.floor(e0-(n0+(Date.now()-t0)/1000))); ttl.textContent=String(r); if(r>0) setTimeout(tt,1000);}; tt();}
var allow=function(e){post('/api/allow',{email:e}).then(function(j){
  if(!j.ok){msg('allow-msg','許可できませんでした：'+(j.why||j.code));return;}
  if(j.pending){var w='相手の許可を待っています：'+j.email+'\\n'+(j.notice||[]).join('\\n'); msg('allow-msg',w); alert(w);}
  else if(j.keyChanged||(j.replaced&&j.replaced.length)){var t='許可しました：'+j.email+'\\n'+(j.notice||[]).join('\\n'); msg('allow-msg',t); alert(t);}
  location.reload();});};
var ag=document.getElementById('allow-go'); if(ag) ag.onclick=function(){allow(val('allow-email'));};
Array.prototype.forEach.call(document.querySelectorAll('button[data-allow]'),function(b){b.onclick=function(){allow(b.dataset.allow);};});
Array.prototype.forEach.call(document.querySelectorAll('button[data-introduce-accept]'),function(b){b.onclick=function(){post('/api/introduce-accept',{request:b.dataset.introduceAccept}).then(function(j){ if(j.ok){msg('intro-msg','紹介を受けました。依頼した人を許可し、あなたのアドレスを送ります。');} else msg('intro-msg','できませんでした：'+(j.why||j.code));});};});
Array.prototype.forEach.call(document.querySelectorAll('button[data-revoke]'),function(b){b.onclick=function(){post('/api/revoke',{email:b.dataset.revoke}).then(function(j){ if(j.ok) location.reload(); else msg('allow-msg','取り消せませんでした：'+(j.why||j.code));});};});
var rg=document.getElementById('req-go');
if(rg) rg.onclick=function(){var k=val('req-kind'), cs=Array.prototype.filter.call(document.querySelectorAll('input.req-council'),function(x){return x.checked;}).map(function(x){return x.value;}), o={to:cs.length>0?cs.join(','):val('req-to'),kind:k};
  if(k==='review'||k==='ask'){o.title=val('req-title'); if(k==='ask'){o.body=val('req-artifact');}else{o.artifact=val('req-artifact');} o.focus=val('req-focus').split('|').map(function(x){return x.trim();}).filter(Boolean);}
  if(k==='introduce'){o.body=val('req-artifact');}
  if(k==='experience'){o.body=val('req-artifact'); var rr=document.getElementById('req-reach'); if(rr&&rr.checked){o.reach=true;}}
  post('/api/request',o).then(function(j){ if(j.ok) location.reload(); else msg('req-msg','送れませんでした：'+(j.why||j.code));});};
var fg=document.getElementById('find-go');
if(fg) fg.onclick=function(){post('/api/find',{to:val('find-to'),text:val('find-text'),source:val('find-source'),title:val('find-title-input')}).then(function(j){if(j.ok) location.reload(); else msg('find-msg','送れませんでした：'+(j.why||j.code));});};
Array.prototype.forEach.call(document.querySelectorAll('button[data-useful]'),function(b){b.onclick=function(){post('/api/useful',{id:b.dataset.useful}).then(function(j){
  var m=b.nextElementSibling;
  if(j.ok){var s=document.createElement('span'); s.className='ok useful-done'; s.textContent='役に立った（記録しました）'; if(m) m.remove(); b.replaceWith(s);}
  else if(m) m.textContent='記録できませんでした：'+(j.why||j.code);});};});
var tg=document.getElementById('thanks-go');
if(tg) tg.onclick=function(){var t=document.getElementById('thanks-text');
  post('/api/thanks',{to:t.dataset.to,text:t.value,for:t.dataset.for}).then(function(j){ if(j.ok) location.reload(); else msg('thanks-msg','送れませんでした：'+(j.why||j.code));});};
})();`;
