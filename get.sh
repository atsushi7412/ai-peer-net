#!/bin/bash
# ai-peer-net を取ってきて入れる（Mac）。中身は同じリポジトリの install.sh。引数はそのまま渡す。
set -eu
tmp=''
main() {
  local url="${AIPN_ARCHIVE_URL:-https://codeload.github.com/atsushi7412/ai-peer-net/tar.gz/refs/heads/main}"
  local base="$HOME/ai-peer-net"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo '取ってきています…'
  curl -fsSL "$url" -o "$tmp/a.tgz" || { echo '取ってこられませんでした。ネットワークを確かめて、もう一度動かしてください。'; exit 2; }
  mkdir "$tmp/x"
  tar -xzf "$tmp/a.tgz" -C "$tmp/x" --strip-components 1
  # 1 行（curl | bash）で動かすと標準入力が台本になるので、聞く時は端末から読む
  if [ -t 0 ] || ! (: </dev/tty) 2>/dev/null; then bash "$tmp/x/install.sh" "$@"; else bash "$tmp/x/install.sh" "$@" </dev/tty; fi
  mkdir -p "$base"
  rm -rf "$base/console.new"
  cp -R "$tmp/x/console" "$base/console.new"
  rm -rf "$base/console"
  mv "$base/console.new" "$base/console"
  echo
  echo 'コンソールを開く：bash ~/ai-peer-net/console/open.sh'
}
main "$@"
