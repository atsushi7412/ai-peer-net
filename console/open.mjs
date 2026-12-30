import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

const stop = (m) => { console.error(m); process.exit(1); };
if (Number(process.versions.node.split('.')[0]) < 24) stop(`Node.js 24 以上が要ります（今は ${process.versions.node}）。`);
let a;
try { a = parseArgs({ options: { name: { type: 'string' }, dir: { type: 'string' }, port: { type: 'string', default: '62930' }, 'node-port': { type: 'string', default: '62926' }, 'no-browser': { type: 'boolean', default: false } } }).values; }
catch (e) { stop(`指定が違います：${e.message}`); }

const root = join(homedir(), '.local', 'state', 'ai-peer-net', 'nodes');
const has = (d) => existsSync(join(d, 'state.sqlite'));
let dir = a.dir ? resolve(a.dir) : a.name ? join(root, a.name) : '';
if (!dir) {
  const names = existsSync(root) ? readdirSync(root).filter((n) => has(join(root, n))) : [];
  if (names.length === 0) stop(`ノードが見つかりません：${root}\n別の場所に置いた人は、--dir <ノードのフォルダ> を付けてください。`);
  if (names.length > 1) stop(`ノードが ${names.length} つあります（${names.join('・')}）。--name <呼び名> を付けて、どれを開くか選んでください。`);
  dir = join(root, names[0]);
}
if (!has(dir)) stop(`ノードの記録がありません：${dir}`);

const show = (url) => {
  if (a['no-browser']) return;
  const [c, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(c, args, { stdio: 'ignore', detached: true }).on('error', () => console.log(`ブラウザで開いてください：${url}`)).unref();
};
const { ConsoleServer } = await import('./server.ts');
const s = new ConsoleServer({ dir, port: Number(a.port), nodePort: Number(a['node-port']) });
try { await s.start(); }
catch (e) {
  if (e.code !== 'EADDRINUSE') stop(e.message);
  stop(`番号 ${a.port} は使われています。もう開いていれば、ブラウザで http://127.0.0.1:${a.port}/ を見てください。\n違うプログラムが使っているときは、--port 62931 を付けてください。`);
}
console.log(`P2P コンソール：${s.url}\nこの窓を開けている間だけ動きます。止めるときは、窓を閉じるか Ctrl+C を押します。`);
show(s.url);
