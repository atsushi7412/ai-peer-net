#!/bin/bash
# P2P コンソールを開く（Mac）。使い方：bash open.sh
command -v node >/dev/null 2>&1 || { echo 'Node.js が見つかりません。ノードを入れた時と同じターミナルで動かしてください。'; exit 1; }
exec node --no-warnings "$(cd "$(dirname "$0")" && pwd)/open.mjs" "$@"
