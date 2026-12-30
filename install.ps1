# AI ピア網：入れる台本（Windows。R4）。配布物の中の、この台本を 1 回動かすだけで、次を済ませる：
#   1. Node.js（24.16 以降）と Claude Code があるかを見る（無ければ、入れ方を出して止まる。何も変えない）
#   2. program フォルダを置く（前の版があれば入れ替える。ノードのフォルダ＝鍵・記録は別の場所なので残る）
#   3. 自分のメールアドレスでノードを作る（init。鍵は PC の保管庫。2 回目からは作らない）
#   4. API キーを PC の保管庫に置く（本人が貼る。画面には出ない。置いてあれば聞かない）
#   5. 自動起動を登録する（窓を出さない形。ログインのときと 10 分ごと。登録済みなら台本だけ書き直す）
#   6. 自分の AI の窓口（MCP）を足す（Claude Code・Codex のうち、入っている物だけ。この版に窓口が無ければ飛ばす）
#   7. 最後に「相手のアドレスを許可する」の 1 行を出す（打つのは本人。アドレスは配布物に入れない）
# 動かし方（配布物を展開したフォルダで）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Name <呼び名> -Email <自分のメールアドレス>
#   自動起動の通知と費用の上限を選ぶとき（付けなければ、通知はオン・1,000円）：-Notify off -CapYen 500
#   （入れ直すたびに付ける。付けずに入れ直すと既定に戻る）
#   招待コード：-Invite <招待コード>。付けなければ、初めて入れるときだけ聞く（2 回目からは聞かない）。新しいコードを受け取ったときは、付けてもう一度動かす
# 守り：PC の設定を変えるのは 4〜6 だけで、どれも本人の PC の本人の分だけ（管理者の権限は使わない）。キーの値は画面・記録に出さない。
# 試しの口（開発の試験だけが使う）：-NoApiKey・-NoAutostart・-NoMcp と、環境変数 AIPN_CLAUDE_EXE・AIPN_CODEX_EXE（窓口を足す命令の置き換え）・AIPN_POWERSHELL_EXE（自動起動の台本を動かす命令の置き換え）。
[CmdletBinding(PositionalBinding = $false)]   # 知らない口・打ち間違いの口は、値を別の口（置き場所など）に入れずに、始める前に止める
param(
  [string]$Name,
  [string]$Email,
  [string]$ProgramDir = (Join-Path $HOME 'ai-peer-net\program'),
  [string]$NodeDir,
  [string]$Invite,
  [string]$Notify,
  [string]$CapYen,
  [switch]$NoApiKey,
  [switch]$NoAutostart,
  [switch]$NoMcp
)
$ErrorActionPreference = 'Stop'
$RELAY = 'https://relay.dhruva-abhijit.com'
$MCP_NAME = 'ai-peer-net'
function Say([string]$s) { Write-Host $s }
function Step([string]$s) { Write-Host ''; Write-Host "== $s" }
function Stop-Install([string]$why, [int]$code = 2) { Write-Host ''; Write-Host "止めました：$why"; Write-Host '何も変えていないか、ここまでの分だけ済んでいます（もう一度動かしてかまいません）。'; exit $code }

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Test-Path -LiteralPath (Join-Path $Here 'src\cli.ts'))) { Stop-Install "この台本の横に src\cli.ts がありません（配布物を展開したフォルダで動かしてください）：$Here" }

# ---- 0. 呼び名とアドレス --------------------------------------------------------------------------------
if (-not $Name) { Say '入れ直す人は、前と同じ呼び名を打ってください。'; $Name = Read-Host '呼び名（英字・数字・_・- の 1〜40 文字）' }
if ($Name -notmatch '^[A-Za-z0-9_-]{1,40}$') { Stop-Install "呼び名は英字・数字・_・- の 1〜40 文字です：$Name" }
if (-not $Email) { $Email = Read-Host '自分のメールアドレス' }
if ($Email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { Stop-Install 'メールアドレスの形が違います' }
if (-not $NodeDir) { $NodeDir = Join-Path $HOME ".local\state\ai-peer-net\nodes\$Name" }
$NodeDir = [IO.Path]::GetFullPath($NodeDir).TrimEnd('\')
$hasNode = (Test-Path -LiteralPath (Join-Path $NodeDir 'identity.keystore.json')) -or (Test-Path -LiteralPath (Join-Path $NodeDir 'identity.json'))
# 招待コード：形だけを、何かを変える前に確かめる（コードは画面に出さない。使えるかは中継が決める）
if (-not $Invite -and -not $hasNode) { $Invite = Read-Host '招待コード（AIPN- で始まる文字。無いと、初めての参加は断られます。前から参加している人は、そのまま Enter）' }
$Invite = "$Invite" -replace '[\s-]', ''
if ($Invite -and $Invite -notmatch '^(AIPN)?[A-Z2-7]{32}\z') { Stop-Install '招待コードの形が違います（AIPN- で始まる、英字と数字の並びです）。受け取った文字を、初めから終わりまで写してください' }
# 自動起動の選び方：何かを変える前に確かめる。通ったのは on・off と数字だけなので、登録する行にほかの文字は入らない
$autoOpts = @()
if ($PSBoundParameters.ContainsKey('Notify')) {
  if ($Notify -cnotmatch '^(on|off)\z') { Stop-Install "-Notify は on か off です：$Notify" }
  $autoOpts += '--notify', $Notify
}
if ($PSBoundParameters.ContainsKey('CapYen')) {
  if ($CapYen -notmatch '^[1-9][0-9]{2,5}\z' -or [int]$CapYen -gt 100000) { Stop-Install "-CapYen は 100〜100000 の整数（円）です：$CapYen" }
  $autoOpts += '--cap-yen', $CapYen
}
Say "呼び名：${Name}（入れ直すときも、同じ呼び名を使い続けてください。変えると別のノードになり、許可した相手と記録は引き継がれません）"

# ---- 1. Node.js と Claude Code ----------------------------------------------------------------------------
Step '1/7 Node.js と Claude Code を確かめる'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Say 'Node.js が見つかりません。次の頁から版 24（v24.23.0 を勧めます）を入れて、新しく開いた窓でこの台本をもう一度動かしてください。'
  Say '  https://nodejs.org/dist/v24.23.0/node-v24.23.0-x64.msi'
  Stop-Install 'Node.js がありません' 3
}
$nodeExe = $nodeCmd.Source
$ver = (& $nodeExe -v).Trim()
if ($ver -notmatch '^v(\d+)\.(\d+)\.') { Stop-Install "Node.js の版が読めません：$ver" 3 }
$maj = [int]$Matches[1]; $min = [int]$Matches[2]
if ($maj -lt 24 -or ($maj -eq 24 -and $min -lt 16)) {
  Say "Node.js の版が古いです（$ver）。24.16 以降が要ります。次の頁から入れ直してください。"
  Say '  https://nodejs.org/dist/v24.23.0/node-v24.23.0-x64.msi'
  Stop-Install 'Node.js が古い' 3
}
Say "Node.js $ver（$nodeExe）"
$claudeExe = if ($env:AIPN_CLAUDE_EXE) { $env:AIPN_CLAUDE_EXE } else { (Get-Command claude -ErrorAction SilentlyContinue).Source }
if (-not $claudeExe) {
  Say 'Claude Code（回答係が使う claude）が見つかりません。PowerShell で次を打って入れ、新しく開いた窓でこの台本をもう一度動かしてください。'
  Say '  irm https://claude.ai/install.ps1 | iex'
  Say '  （入れ方の頁：https://code.claude.com/docs/ja/setup ）'
  Stop-Install 'Claude Code がありません' 3
}
Say "Claude Code：$claudeExe"
$codexExe = if ($env:AIPN_CODEX_EXE) { $env:AIPN_CODEX_EXE } else { (Get-Command codex -ErrorAction SilentlyContinue).Source }

# ---- 2. program フォルダ ----------------------------------------------------------------------------------
Step "2/7 プログラムを置く：$ProgramDir"
$srcFull = (Resolve-Path -LiteralPath $Here).Path.TrimEnd('\')
$dstFull = [IO.Path]::GetFullPath($ProgramDir).TrimEnd('\')
if ($srcFull -ieq $dstFull) { Say 'この台本は、もう置き場所から動いています（置き直しはしません）。' }
else {
  if ($dstFull -match '\\(OneDrive|iCloudDrive)\b') { Say '注意：同期するフォルダの中です。止まる原因になるので、ほかの場所を勧めます。' }
  $parent = Split-Path -Parent $dstFull
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  $tmp = "$dstFull.new"
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -Confirm:$false }
  New-Item -ItemType Directory -Path $tmp | Out-Null
  foreach ($n in 'src', 'docs', 'package.json', 'release.json', 'RELEASE-MANIFEST.json', 'install.ps1', 'install.sh') {
    $p = Join-Path $srcFull $n
    if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination $tmp -Recurse }
  }
  if (Test-Path -LiteralPath $dstFull) {
    if (-not (Test-Path -LiteralPath (Join-Path $dstFull 'src\cli.ts'))) { Remove-Item -LiteralPath $tmp -Recurse -Force -Confirm:$false; Stop-Install "置き場所に、配布物でない物があります（消しません）：$dstFull" }
    $old = "$dstFull.old"
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -Confirm:$false }
    Rename-Item -LiteralPath $dstFull -NewName (Split-Path -Leaf $old)
    Rename-Item -LiteralPath $tmp -NewName (Split-Path -Leaf $dstFull)
    Remove-Item -LiteralPath $old -Recurse -Force -Confirm:$false
    Say '前の版を新しい版に入れ替えました（ノードのフォルダはそのままです）。'
  } else {
    Rename-Item -LiteralPath $tmp -NewName (Split-Path -Leaf $dstFull)
    Say '置きました。'
  }
}
$cli = Join-Path $dstFull 'src\cli.ts'
function Invoke-PeerCli { & $nodeExe $cli @args; if ($LASTEXITCODE -ne 0) { Stop-Install "node src\cli.ts $($args[0]) が失敗しました（終了コード $LASTEXITCODE）" } }

# ---- 3. ノードを作る ---------------------------------------------------------------------------------------
Step "3/7 ノードを作る：$NodeDir"
if ($hasNode) {
  Say 'ノードは前からあります（鍵は作り直しません）。メールアドレスは、起動のときに登録し直します。'
  if ($Invite) { Invoke-PeerCli invite-code use $Invite --dir $NodeDir }
} else {
  $inviteOpt = @(); if ($Invite) { $inviteOpt = '--invite', $Invite }
  Invoke-PeerCli init --name $Name --dir $NodeDir --relay $RELAY --email $Email @inviteOpt
}

# ---- 4. API キー -------------------------------------------------------------------------------------------
Step '4/7 API キーを PC の保管庫に置く'
if ($NoApiKey) { Say '（飛ばしました：-NoApiKey）' }
else {
  $st = & $nodeExe $cli apikey-status --dir $NodeDir 2>$null | Select-Object -Last 1
  if ($st -match '"stored"\s*:\s*true') { Say 'API キーは、もう保管庫にあります（聞きません。置き直すときは apikey-save）。' }
  else {
    Say 'Anthropic の Console で作った自分の API キーを貼ります（画面には出ません。人に渡さないでください）。'
    Invoke-PeerCli apikey-save --dir $NodeDir
  }
}

# ---- 5. 自動起動 -------------------------------------------------------------------------------------------
Step '5/7 自動起動を登録する（窓を出さない形。ログインのときと 10 分ごと）'
$undoStop = @(); $undoRemove = @()
if ($NoAutostart) {
  Say '（飛ばしました：-NoAutostart）'
  if ($autoOpts.Count -gt 0) { Say '注意：-Notify と -CapYen は自動起動の選び方なので、今回は使いません（手で起動するときは、起動の行に --notify・--cap-yen を付けます）。' }
}
else {
  $script = & $nodeExe $cli autostart-commands --dir $NodeDir --api-key-from os --background --script-only @autoOpts
  if ($LASTEXITCODE -ne 0) { Stop-Install '自動起動の台本を作れませんでした' }
  $f = Join-Path $NodeDir 'autostart-install.ps1'
  [IO.File]::WriteAllText($f, ($script -join "`r`n"), [Text.UTF8Encoding]::new($true))
  # 登録する前に、動かす台本の中身をそのまま出す（何がこの PC に登録されるかを、見てから進めるように）
  Say "登録する台本の中身（このまま動かします。ファイル：$f）："
  Say '---------------------------------------------------------------------'
  foreach ($l in $script) { Write-Host $l }
  Say '---------------------------------------------------------------------'
  $undoStop = @($script | Where-Object { $_.StartsWith('# AIPN-STOP: ') } | ForEach-Object { $_.Substring(13) })
  $undoRemove = @($script | Where-Object { $_.StartsWith('# AIPN-REMOVE: ') } | ForEach-Object { $_.Substring(15) })
  $psExe = if ($env:AIPN_POWERSHELL_EXE) { $env:AIPN_POWERSHELL_EXE } else { 'powershell.exe' }
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $f
  if ($LASTEXITCODE -ne 0) { Stop-Install '自動起動の登録に失敗しました（「アクセスが拒否されました」なら、手順書の窓を出す形を使ってください）' }
  Say '登録しました。1 分ほどで、窓を出さずに動き始めます（記録はノードのフォルダの autostart.log）。'
  $notifyText = if ($Notify -eq 'off') { 'オフ' } else { 'オン' }
  $capText = if ($CapYen) { $CapYen } else { '1000' }
  Say "通知は${notifyText}、費用の上限は ${capText} 円です（変えるときは -Notify on|off・-CapYen <円> を付けて、この台本をもう一度動かします。付けない物は既定の オン・1000 円に戻ります）。"
  Say '前から動いているノードには、起動し直した時から効きます。すぐ効かせるには、最後に出る「自動起動を止める」の 2 行目だけを打ちます（10 分以内に起き直ります）。'
}

# ---- 6. 自分の AI の窓口（MCP）------------------------------------------------------------------------------
Step '6/7 自分の AI の窓口（MCP）を足す'
$mcpAdded = @()
$mcp = Join-Path $dstFull 'src\mcp.ts'   # 窓口の入った版か（起動は node src\cli.ts mcp --dir D）
if ($NoMcp) { Say '（飛ばしました：-NoMcp）' }
elseif (-not (Test-Path -LiteralPath $mcp)) { Say 'この版には、窓口がまだ入っていません（飛ばしました）。' }
else {
  Say '足すと、届いた答えと届いた依頼の本文が、あなたの AI の会話に入ります。あなたの AI から許可した相手への依頼・祝いの扱いは、参加の約束 4.1 の「MCP の窓口」の行のとおりです。'
  & $claudeExe mcp remove $MCP_NAME --scope user *> $null
  & $claudeExe mcp add --scope user $MCP_NAME -- $nodeExe $cli mcp --dir $NodeDir
  if ($LASTEXITCODE -eq 0) { $mcpAdded += "claude mcp remove $MCP_NAME --scope user"; Say 'Claude Code に足しました（外すとき：claude mcp remove ai-peer-net --scope user）。' } else { Say '注意：Claude Code に足せませんでした（ほかは続けます）。' }
  if ($codexExe) {
    & $codexExe mcp remove $MCP_NAME *> $null
    & $codexExe mcp add $MCP_NAME -- $nodeExe $cli mcp --dir $NodeDir
    if ($LASTEXITCODE -eq 0) { $mcpAdded += "codex mcp remove $MCP_NAME"; Say 'Codex に足しました（外すとき：codex mcp remove ai-peer-net）。' } else { Say '注意：Codex に足せませんでした（ほかは続けます）。' }
  } else { Say 'Codex は入っていないので、飛ばしました。' }
}

# ---- 7. 最後の 1 行 -----------------------------------------------------------------------------------------
Step '7/7 あと 1 手'
Say '招いてくれた人から受け取ったメールアドレスを、次の 1 行の <相手のアドレス> に入れて打ってください（互いに許可したら、やり取りが始まります）：'
Say ''
Say "  & '$nodeExe' '$cli' allow --dir '$NodeDir' <相手のアドレス>"
Say ''
Say '写し（才覚と知識の写し）がまだなら、あなたの AI に「AIピア網の写しの聞き取りをして」と頼むと、10 分ほどの会話で作れます。'

# ---- やめるとき（この台本が足した物の外し方）-------------------------------------------------------------
Say ''
Say '== やめるとき（この台本が足した物を外す命令。PowerShell に打ちます）'
if ($undoStop.Count -gt 0) {
  Say '自動起動を止める（1 行目でタスクを無効にし、2 行目で動いているノードを終わらせます）：'
  foreach ($c in $undoStop) { Say "  $c" }
  Say '自動起動を解除する（止めた後に打ちます。登録と台本のファイルを消します）：'
  foreach ($c in $undoRemove) { Say "  $c" }
} else { Say '自動起動：この台本では登録していません。' }
if ($mcpAdded.Count -gt 0) {
  Say '自分の AI の窓口（MCP）を外す：'
  foreach ($c in $mcpAdded) { Say "  $c" }
} else { Say '自分の AI の窓口（MCP）：この台本では足していません。' }
Say '網そのものをやめるときは、README の「参加をやめる」 を使います。'
exit 0
