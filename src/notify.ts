import { spawn as nodeSpawn } from 'node:child_process';
import type { EventLog, LogEntry } from './log.ts';
import { isTestMode } from './testmode.ts';

export type NotifyKind = 'answer' | 'request' | 'self';
export type NotifyHow = 'toast' | 'osascript' | 'off' | 'failed';
export interface SpawnedLike { on?(ev: 'error', fn: (e: unknown) => void): unknown; unref?(): void }
export type SpawnFn = (cmd: string, args: string[], opts: { detached: boolean; stdio: 'ignore'; windowsHide: boolean }) => SpawnedLike;

export const MIN_GAP_MS = 5000;
const MAX_LABEL = 40;
const SEEN_MAX = 2000;
const AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

export const WIN_TEMPLATE = [
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "function D($b) { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b)) }",
  "function E($s) { [System.Security.SecurityElement]::Escape([string]$s) }",
  "$x = '<toast activationType=\"protocol\" launch=\"' + (E (D '@U@')) + '\"><visual><binding template=\"ToastGeneric\"><text>' + (E (D '@T@')) + '</text><text>' + (E (D '@B@')) + '</text></binding></visual></toast>'",
  "$d = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$d.LoadXml($x)",
  `$n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${AUMID}')`,
  "$n.Show([Windows.UI.Notifications.ToastNotification]::new($d))",
].join('\n');
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
export function winCommand(title: string, body: string, url: string): string {
  const script = WIN_TEMPLATE.replace('@T@', b64(title)).replace('@B@', b64(body)).replace('@U@', b64(url));
  return Buffer.from(script, 'utf16le').toString('base64');
}

export const MAC_SCRIPT_LINES = [
  'on run argv',
  'set r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {"閉じる", "開く"} default button "開く" giving up after 30',
  'if (button returned of r) is "開く" then do shell script "open " & quoted form of (item 3 of argv)',
  'end run',
];

export const KIND_TITLE: Record<NotifyKind, string> = { answer: '答えが届きました', request: '依頼が届きました', self: 'あなたの AI が答えを送りました' };

export function safeLabel(s: string | undefined | null): string {
  const t = (s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '相手';
  return t.length > MAX_LABEL ? `${t.slice(0, MAX_LABEL - 1)}…` : t;
}

export interface NotifyItem { kind: NotifyKind; task: string; label: string }
export interface NotifierOpts {
  baseUrl: string;
  log: EventLog; node: string;
  enabled?: boolean;                     // 既定 true。false なら出さず how:'off' を記録
  platform?: NodeJS.Platform; now?: () => number; spawn?: SpawnFn;
  peerLabel?: (kind: NotifyKind, task: string) => string | undefined;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export class Notifier {
  readonly #o: NotifierOpts;
  readonly #base: string;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #spawn: SpawnFn | undefined;
  readonly #seen = new Set<string>();
  #queue: NotifyItem[] = [];
  #lastShown = -Infinity;
  #timer = false;
  #sendJustNow = false;
  constructor(o: NotifierOpts) {
    this.#o = o;
    this.#base = o.baseUrl.replace(/\/+$/, '');
    this.#platform = o.platform ?? process.platform;
    this.#now = o.now ?? Date.now;
    this.#spawn = o.spawn ?? (isTestMode() ? undefined : (nodeSpawn as unknown as SpawnFn));
  }
  get enabled(): boolean { return this.#o.enabled !== false; }

  attach(log: EventLog = this.#o.log): void { log.onEmit = (e) => this.onEntry(e); }
  onEntry(e: LogEntry): void {
    try {
      if (e.ev.startsWith('notify.')) return;
      const wasSend = this.#sendJustNow;
      this.#sendJustNow = false;
      if (e.ev === 'answer.stored' && typeof e.request === 'string') this.notify('answer', e.request);
      else if (e.ev === 'request.stored' && typeof e.task === 'string') this.notify('request', e.task);
      else if (e.ev === 'send') this.#sendJustNow = true;
      else if (e.ev === 'task.state' && wasSend && e.state === 'completed' && typeof e.task === 'string') this.notify('self', e.task);
    } catch { /* 通知の失敗で本体を止めない */ }
  }

  notify(kind: NotifyKind, task: string): void {
    try {
      const key = `${kind}:${task}`;
      if (this.#seen.has(key)) return;
      if (this.#seen.size >= SEEN_MAX) this.#seen.clear();
      this.#seen.add(key);
      let label = '相手';
      try { label = safeLabel(this.#o.peerLabel?.(kind, task)); } catch { /* 呼び名は無くてよい */ }
      this.#queue.push({ kind, task, label });
      this.#drain();
    } catch { /* 握る */ }
  }

  #drain(): void {
    if (this.#queue.length === 0) return;
    const wait = this.#lastShown + MIN_GAP_MS - this.#now();
    if (wait > 0) {
      if (!this.#timer) {
        this.#timer = true;
        try {
          const t = (this.#o.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; }))(() => { this.#timer = false; this.flush(); }, wait);
          void t;
        } catch { this.#timer = false; }
      }
      return;
    }
    this.flush();
  }

  flush(): void {
    const items = this.#queue; this.#queue = [];
    if (items.length === 0) return;
    this.#lastShown = this.#now();
    const first = items[0];
    const more = items.length - 1;
    const how = this.#show(first, more);
    for (const it of items) {
      try { this.#o.log.emit('notify.shown', this.#o.node, { kind: it.kind, task: it.task.slice(0, 8), how }); } catch { /* 記録に書けなくても握る */ }
    }
  }

  urlOf(it: NotifyItem): string {
    return `${this.#base}/${it.kind === 'answer' ? 'answer' : 'request'}/${encodeURIComponent(it.task.slice(0, 8))}`;
  }

  #show(it: NotifyItem, more: number): NotifyHow {
    if (!this.enabled || !this.#spawn) return 'off';
    const title = KIND_TITLE[it.kind];
    const body = `${it.label}${more > 0 ? `（ほかに ${more} 件）` : ''}`;
    const url = more > 0 ? `${this.#base}/` : this.urlOf(it);
    try {
      if (this.#platform === 'win32') {
        this.#run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', winCommand(title, body, url)]);
        return 'toast';
      }
      if (this.#platform === 'darwin') {
        const args = MAC_SCRIPT_LINES.flatMap((l) => ['-e', l]);
        this.#run('osascript', [...args, '--', title, body, url]);
        return 'osascript';
      }
      return 'off';
    } catch { return 'failed'; }
  }

  #run(cmd: string, args: string[]): void {
    const c = this.#spawn!(cmd, args, { detached: this.#platform !== 'win32', stdio: 'ignore', windowsHide: true });
    c.on?.('error', (e) => {
      try { this.#o.log.emit('notify.error', this.#o.node, { code: String((e as { code?: string } | null)?.code ?? 'error').slice(0, 40) }); } catch { /* 握る */ }
    });
    c.unref?.();
  }
}
