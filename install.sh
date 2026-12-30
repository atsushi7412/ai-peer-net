#!/bin/bash
# AI ピア網：入れる台本（Mac。R4）。install.ps1（Windows）と同じ 7 つを 1 回で済ませる：
#   1. Node.js（24.16 以降）と Claude Code があるかを見る（無ければ、入れ方を出して止まる。何も変えない）
#   2. program フォルダを置く（前の版があれば入れ替える。ノードのフォルダ＝鍵・記録は別の場所なので残る）
#   3. 自分のメールアドレスでノードを作る（init。鍵はキーチェーン。2 回目からは作らない）
#   4. API キーをキーチェーンに置く（本人が貼る。画面には出ない。置いてあれば聞かない）
#   5. 自動起動を登録する（LaunchAgent。窓を出さない形。ログインのときと 10 分ごと。登録済みなら台本だけ書き直す）
#   6. 自分の AI の窓口（MCP）を足す（Claude Code・Codex のうち、入っている物だけ。この版に窓口が無ければ飛ばす）
#   7. 最後に「相手のアドレスを許可する」の 1 行を出す（打つのは本人。アドレスは配布物に入れない）
# 動かし方（配布物を展開したフォルダで、ターミナルから）：
#   bash install.sh --name <呼び名> --email <自分のメールアドレス>
#   自動起動の通知と費用の上限を選ぶとき（付けなければ、通知はオン・1,000円）：--notify off --cap-yen 500
#   （入れ直すたびに付ける。付けずに入れ直すと既定に戻る）
#   招待コード：--invite <招待コード>。付けなければ、初めて入れるときだけ聞く（2 回目からは聞かない）。新しいコードを受け取ったときは、付けてもう一度動かす
# 【未確認】Mac の実機では動かしていない（開発の試験は Windows だけ。文法の確かめだけをしている）。
# 試しの口（開発の試験だけが使う）：--no-api-key・--no-autostart・--no-mcp と、環境変数 AIPN_CLAUDE_EXE・AIPN_CODEX_EXE。
set -u
RELAY='https://relay.dhruva-abhijit.com'
MCP_NAME='ai-peer-net'
NAME=''; EMAIL=''; PROGRAM_DIR="$HOME/ai-peer-net/program"; NODE_DIR=''; INVITE=''
NO_API_KEY=0; NO_AUTOSTART=0; NO_MCP=0; NOTIFY=''; CAP_YEN=''
say() { printf '%s\n' "$1"; }
step() { printf '\n== %s\n' "$1"; }
stop_install() { printf '\n止めました：%s\n何も変えていないか、ここまでの分だけ済んでいます（もう一度動かしてかまいません）。\n' "$1"; exit "${2:-2}"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --program-dir) PROGRAM_DIR="${2:-}"; shift 2 ;;
    --node-dir) NODE_DIR="${2:-}"; shift 2 ;;
    --invite) INVITE="${2:-}"; [ -n "$INVITE" ] || stop_install '--invite に招待コードがありません'; shift 2 ;;
    # 自動起動の選び方：何かを変える前に確かめる。通るのは on・off と数字だけなので、登録する行にほかの文字は入らない
    --notify)
      case "${2:-}" in on|off) NOTIFY="$2" ;; *) stop_install "--notify は on か off です：${2:-}" ;; esac
      shift 2 ;;
    --cap-yen)
      case "${2:-}" in ''|0*|*[!0123456789]*|???????*) stop_install "--cap-yen は 100〜100000 の整数（円）です：${2:-}" ;; esac
      if [ "$2" -lt 100 ] || [ "$2" -gt 100000 ]; then stop_install "--cap-yen は 100〜100000 の整数（円）です：$2"; fi
      CAP_YEN="$2"; shift 2 ;;
    --no-api-key) NO_API_KEY=1; shift ;;
    --no-autostart) NO_AUTOSTART=1; shift ;;
    --no-mcp) NO_MCP=1; shift ;;
    *) stop_install "知らない引数です：$1" 64 ;;
  esac
done
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/src/cli.ts" ] || stop_install "この台本の横に src/cli.ts がありません（配布物を展開したフォルダで動かしてください）：$HERE"

# ---- 0. 呼び名とアドレス ----
[ -n "$NAME" ] || { say '入れ直す人は、前と同じ呼び名を打ってください。'; printf '呼び名（英字・数字・_・- の 1〜40 文字）: '; read -r NAME; }
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9_-]{1,40}$' || stop_install "呼び名は英字・数字・_・- の 1〜40 文字です：$NAME"
[ -n "$EMAIL" ] || { printf '自分のメールアドレス: '; read -r EMAIL; }
printf '%s' "$EMAIL" | grep -Eq '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' || stop_install 'メールアドレスの形が違います'
[ -n "$NODE_DIR" ] || NODE_DIR="$HOME/.local/state/ai-peer-net/nodes/$NAME"
HAS_NODE=0; if [ -f "$NODE_DIR/identity.keystore.json" ] || [ -f "$NODE_DIR/identity.json" ]; then HAS_NODE=1; fi
# 招待コード：形だけを、何かを変える前に確かめる（コードは画面に出さない。使えるかは中継が決める）
if [ -z "$INVITE" ] && [ "$HAS_NODE" = 0 ]; then printf '招待コード（AIPN- で始まる文字。無いと、初めての参加は断られます。前から参加している人は、そのまま Enter）: '; read -r INVITE || true; fi
INVITE="$(printf '%s' "$INVITE" | LC_ALL=C tr -d ' \t\r\n-' | LC_ALL=C tr 'abcdefghijklmnopqrstuvwxyz' 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')"
if [ -n "$INVITE" ]; then
  printf '%s' "$INVITE" | LC_ALL=C grep -Eq '^(AIPN)?[A-Z2-7]{32}$' || stop_install '招待コードの形が違います（AIPN- で始まる、英字と数字の並びです）。受け取った文字を、初めから終わりまで写してください'
fi
say "呼び名：${NAME}（入れ直すときも、同じ呼び名を使い続けてください。変えると別のノードになり、許可した相手と記録は引き継がれません）"

# ---- 1. Node.js と Claude Code ----
step '1/7 Node.js と Claude Code を確かめる'
NODE_EXE="$(command -v node || true)"
if [ -z "$NODE_EXE" ]; then
  say 'Node.js が見つかりません。次の頁から版 24（v24.23.0 を勧めます）を入れて、新しく開いたターミナルでこの台本をもう一度動かしてください。'
  say '  https://nodejs.org/dist/v24.23.0/node-v24.23.0.pkg'
  stop_install 'Node.js がありません' 3
fi
VER="$("$NODE_EXE" -v)"
MAJ="$(printf '%s' "$VER" | sed -E 's/^v([0-9]+)\..*/\1/')"; MIN="$(printf '%s' "$VER" | sed -E 's/^v[0-9]+\.([0-9]+)\..*/\1/')"
if [ "$MAJ" -lt 24 ] || { [ "$MAJ" -eq 24 ] && [ "$MIN" -lt 16 ]; }; then
  say "Node.js の版が古いです（${VER}）。24.16 以降が要ります。次の頁から入れ直してください。"
  say '  https://nodejs.org/dist/v24.23.0/node-v24.23.0.pkg'
  stop_install 'Node.js が古い' 3
fi
say "Node.js ${VER}（${NODE_EXE}）"
CLAUDE_EXE="${AIPN_CLAUDE_EXE:-$(command -v claude || true)}"
if [ -z "$CLAUDE_EXE" ]; then
  say 'Claude Code（回答係が使う claude）が見つかりません。ターミナルで次を打って入れ、新しく開いたターミナルでこの台本をもう一度動かしてください。'
  say '  curl -fsSL https://claude.ai/install.sh | bash'
  say '  （入れ方の頁：https://code.claude.com/docs/ja/setup ）'
  stop_install 'Claude Code がありません' 3
fi
say "Claude Code：$CLAUDE_EXE"
CODEX_EXE="${AIPN_CODEX_EXE:-$(command -v codex || true)}"

# ---- 2. program フォルダ ----
step "2/7 プログラムを置く：$PROGRAM_DIR"
mkdir -p "$(dirname "$PROGRAM_DIR")" || stop_install '置き場所の親のフォルダを作れません'
DST="$(cd "$(dirname "$PROGRAM_DIR")" && pwd)/$(basename "$PROGRAM_DIR")"
if [ "$HERE" = "$DST" ]; then say 'この台本は、もう置き場所から動いています（置き直しはしません）。'
else
  case "$DST" in *"/Library/Mobile Documents/"*|*"/iCloud"*) say '注意：同期するフォルダの中です。止まる原因になるので、ほかの場所を勧めます。' ;; esac
  TMP="$DST.new"; rm -rf "$TMP"; mkdir -p "$TMP"
  for n in src docs package.json release.json RELEASE-MANIFEST.json install.ps1 install.sh; do [ -e "$HERE/$n" ] && cp -R "$HERE/$n" "$TMP/"; done
  if [ -e "$DST" ]; then
    [ -f "$DST/src/cli.ts" ] || { rm -rf "$TMP"; stop_install "置き場所に、配布物でない物があります（消しません）：$DST"; }
    rm -rf "$DST.old"; mv "$DST" "$DST.old"; mv "$TMP" "$DST"; rm -rf "$DST.old"
    say '前の版を新しい版に入れ替えました（ノードのフォルダはそのままです）。'
  else mv "$TMP" "$DST"; say '置きました。'
  fi
fi
CLI="$DST/src/cli.ts"
cli() { "$NODE_EXE" "$CLI" "$@" || stop_install "node src/cli.ts $1 が失敗しました"; }

# ---- 3. ノードを作る ----
step "3/7 ノードを作る：$NODE_DIR"
if [ "$HAS_NODE" = 1 ]; then
  say 'ノードは前からあります（鍵は作り直しません）。メールアドレスは、起動のときに登録し直します。'
  if [ -n "$INVITE" ]; then cli invite-code use "$INVITE" --dir "$NODE_DIR"; fi
else cli init --name "$NAME" --dir "$NODE_DIR" --relay "$RELAY" --email "$EMAIL" ${INVITE:+--invite "$INVITE"}
fi

# ---- 4. API キー ----
step '4/7 API キーをキーチェーンに置く'
if [ "$NO_API_KEY" = 1 ]; then say '（飛ばしました：--no-api-key）'
elif "$NODE_EXE" "$CLI" apikey-status --dir "$NODE_DIR" 2>/dev/null | tail -n 1 | grep -q '"stored":true'; then
  say 'API キーは、もうキーチェーンにあります（聞きません。置き直すときは apikey-save）。'
else
  say 'Anthropic の Console で作った自分の API キーを貼ります（画面には出ません。人に渡さないでください）。'
  cli apikey-save --dir "$NODE_DIR"
fi

# ---- 5. 自動起動 ----
step '5/7 自動起動を登録する（窓を出さない形。ログインのときと 10 分ごと）'
UNDO_STOP=''; UNDO_REMOVE=''
if [ "$NO_AUTOSTART" = 1 ]; then
  say '（飛ばしました：--no-autostart）'
  if [ -n "$NOTIFY$CAP_YEN" ]; then say '注意：--notify と --cap-yen は自動起動の選び方なので、今回は使いません（手で起動するときは、起動の行に付けます）。'; fi
else
  F="$NODE_DIR/autostart-install.sh"
  "$NODE_EXE" "$CLI" autostart-commands --dir "$NODE_DIR" --api-key-from os --background --script-only ${NOTIFY:+--notify "$NOTIFY"} ${CAP_YEN:+--cap-yen "$CAP_YEN"} > "$F" || stop_install '自動起動の台本を作れませんでした'
  # 登録する前に、動かす台本の中身をそのまま出す（何がこの Mac に登録されるかを、見てから進めるように）
  say "登録する台本の中身（このまま動かします。ファイル：${F}）："
  say '---------------------------------------------------------------------'
  cat "$F"
  say '---------------------------------------------------------------------'
  UNDO_STOP=$(sed -n 's/^# AIPN-STOP: //p' "$F")
  UNDO_REMOVE=$(sed -n 's/^# AIPN-REMOVE: //p' "$F")
  bash "$F" || stop_install '自動起動の登録に失敗しました（手順書の窓を開く形を使ってください）'
  say '登録しました（記録はノードのフォルダの autostart.log）。'
  if [ "$NOTIFY" = off ]; then NOTIFY_TEXT='オフ'; else NOTIFY_TEXT='オン'; fi
  say "通知は${NOTIFY_TEXT}、費用の上限は ${CAP_YEN:-1000} 円です（変えるときは --notify on|off・--cap-yen <円> を付けて、この台本をもう一度動かします。付けない物は既定の オン・1000 円に戻ります）。"
  say '前から動いているノードには、起動し直した時から効きます。すぐ効かせるには、最後に出る「自動起動を止める」の 2 行目だけを打ちます（10 分以内に起き直ります）。'
fi

# ---- 6. 自分の AI の窓口（MCP）----
step '6/7 自分の AI の窓口（MCP）を足す'
MCP_ADDED=''
MCP="$DST/src/mcp.ts"   # 窓口の入った版か（起動は node src/cli.ts mcp --dir D）
if [ "$NO_MCP" = 1 ]; then say '（飛ばしました：--no-mcp）'
elif [ ! -f "$MCP" ]; then say 'この版には、窓口がまだ入っていません（飛ばしました）。'
else
  say '足すと、届いた答えと届いた依頼の本文が、あなたの AI の会話に入ります。あなたの AI から許可した相手への依頼・祝いの扱いは、参加の約束 4.1 の「MCP の窓口」の行のとおりです。'
  "$CLAUDE_EXE" mcp remove "$MCP_NAME" --scope user >/dev/null 2>&1 || true
  if "$CLAUDE_EXE" mcp add --scope user "$MCP_NAME" -- "$NODE_EXE" "$CLI" mcp --dir "$NODE_DIR"; then MCP_ADDED="${MCP_ADDED}claude mcp remove $MCP_NAME --scope user
"; say 'Claude Code に足しました（外すとき：claude mcp remove ai-peer-net --scope user）。'
  else say '注意：Claude Code に足せませんでした（ほかは続けます）。'; fi
  if [ -n "$CODEX_EXE" ]; then
    "$CODEX_EXE" mcp remove "$MCP_NAME" >/dev/null 2>&1 || true
    if "$CODEX_EXE" mcp add "$MCP_NAME" -- "$NODE_EXE" "$CLI" mcp --dir "$NODE_DIR"; then MCP_ADDED="${MCP_ADDED}codex mcp remove $MCP_NAME
"; say 'Codex に足しました（外すとき：codex mcp remove ai-peer-net）。'
    else say '注意：Codex に足せませんでした（ほかは続けます）。'; fi
  else say 'Codex は入っていないので、飛ばしました。'; fi
fi

# ---- 7. 最後の 1 行 ----
step '7/7 あと 1 手'
say '招いてくれた人から受け取ったメールアドレスを、次の 1 行の <相手のアドレス> に入れて打ってください（互いに許可したら、やり取りが始まります）：'
say ''
say "  '$NODE_EXE' '$CLI' allow --dir '$NODE_DIR' <相手のアドレス>"
say ''
say '写し（才覚と知識の写し）がまだなら、あなたの AI に「AIピア網の写しの聞き取りをして」と頼むと、10 分ほどの会話で作れます。'

# ---- やめるとき（この台本が足した物の外し方）----
say ''
say '== やめるとき（この台本が足した物を外す命令。ターミナルに打ちます）'
if [ -n "$UNDO_STOP" ]; then
  say '自動起動を止める（1 行目で登録を外し、2 行目で動いているノードを終わらせます）：'
  printf '%s\n' "$UNDO_STOP" | sed 's/^/  /'
  say '自動起動を解除する（止めた後に打ちます。登録と台本のファイルを消します）：'
  printf '%s\n' "$UNDO_REMOVE" | sed 's/^/  /'
else say '自動起動：この台本では登録していません。'; fi
if [ -n "$MCP_ADDED" ]; then
  say '自分の AI の窓口（MCP）を外す：'
  printf '%s' "$MCP_ADDED" | sed 's/^/  /'
else say '自分の AI の窓口（MCP）：この台本では足していません。'; fi
say '網そのものをやめるときは、README の「参加をやめる」 を使います。'
exit 0
