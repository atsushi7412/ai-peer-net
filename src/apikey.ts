export interface TtyLike {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  setEncoding?(enc: BufferEncoding): unknown;
  on(ev: 'data', f: (d: string | Buffer) => void): unknown;
  removeListener(ev: 'data', f: (d: string | Buffer) => void): unknown;
  resume(): unknown; pause(): unknown;
}
export interface OutLike { write(s: string): unknown }
export class Aborted extends Error { constructor() { super('取り消しました（Ctrl+C）'); this.name = 'Aborted'; } }
export const NOT_TTY_MESSAGE = 'apikey-save は、画面（端末）から打つときだけ使えます（パイプやファイルからは受け付けません）。';
const MAX_CHARS = 1000;

export function readHidden(input: TtyLike, out: OutLike, prompt: string): Promise<string> {
  if (!input.isTTY || typeof input.setRawMode !== 'function') return Promise.reject(new Error(NOT_TTY_MESSAGE));
  out.write(prompt);
  return new Promise<string>((resolve, reject) => {
    let buf = '';
    const done = (err: Error | null): void => {
      input.removeListener('data', onData);
      try { input.setRawMode!(false); } catch { /* 端末が閉じている */ }
      input.pause();
      out.write('\n');
      if (err) reject(err); else resolve(buf);
    };
    const onData = (d: string | Buffer): void => {
      for (const ch of String(d)) {
        const c = ch.codePointAt(0)!;
        if (c === 13 || c === 10) return done(null);
        if (c === 3) { buf = ''; return done(new Aborted()); }
        if (c === 8 || c === 127) { buf = Array.from(buf).slice(0, -1).join(''); continue; }
        if (c < 32) continue;
        if (buf.length < MAX_CHARS) buf += ch;
      }
    };
    input.setEncoding?.('utf8');
    input.setRawMode!(true);
    input.on('data', onData);
    input.resume();
  });
}
