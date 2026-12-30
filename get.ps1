# ai-peer-net を取ってきて入れる（Windows）。中身は同じリポジトリの install.ps1。
& {
  $ErrorActionPreference = 'Stop'
  $url = if ($env:AIPN_ARCHIVE_URL) { $env:AIPN_ARCHIVE_URL } else { 'https://codeload.github.com/atsushi7412/ai-peer-net/zip/refs/heads/main' }
  $base = Join-Path $HOME 'ai-peer-net'
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('aipn-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $tmp | Out-Null
  try {
    Write-Host '取ってきています…'
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile (Join-Path $tmp 'a.zip')
    Expand-Archive -LiteralPath (Join-Path $tmp 'a.zip') -DestinationPath (Join-Path $tmp 'x')
    $src = (Get-ChildItem -LiteralPath (Join-Path $tmp 'x') -Directory | Select-Object -First 1).FullName
    $extra = @(); if ($env:AIPN_INSTALL_ARGS) { $extra = $env:AIPN_INSTALL_ARGS -split ' ' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $src 'install.ps1') @extra
    if ($LASTEXITCODE -ne 0) { Write-Host '入れ終わっていません。上に出た理由を直して、もう一度動かしてください。'; return }
    $new = Join-Path $base 'console.new'; $dst = Join-Path $base 'console'
    New-Item -ItemType Directory -Force $base | Out-Null
    if (Test-Path -LiteralPath $new) { Remove-Item -Recurse -Force -LiteralPath $new }
    Copy-Item -Recurse -LiteralPath (Join-Path $src 'console') -Destination $new
    if (Test-Path -LiteralPath $dst) { Remove-Item -Recurse -Force -LiteralPath $dst }
    Move-Item -LiteralPath $new -Destination $dst
    Write-Host ''; Write-Host "コンソールを開く：$dst の open.cmd をダブルクリック"
  } finally { Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue }
}
