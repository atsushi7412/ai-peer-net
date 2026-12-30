export interface AutostartInput {
  platform: string;
  name: string;
  nodeDir: string;
  programDir: string;
  cliPath: string;
  nodeExe: string;
  persona?: string;
  keyFromOs: boolean;
  notify?: 'on' | 'off';
  capYen?: number;
  background?: boolean;
}
export const AUTOSTART_EVERY_MIN = 10;
export const taskName = (name: string): string => `ai-peer-net-${name}`;
export const agentLabel = (name: string): string => `net.ai-peer-net.${name}`;
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const psq = (s: string): string => `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
const shq = (s: string): string => `'${s.split("'").join(`'"'"'`)}'`;
const xml = (s: string): string => s.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;').split("'").join('&apos;');
const bar = '----------------------------------------';
const block = (lines: string[]): string[] => [bar, ...lines, bar];

const CAP_YEN_MIN = 100, CAP_YEN_MAX = 100000;
function checkChoices(i: AutostartInput): void {
  if (i.notify !== undefined && i.notify !== 'on' && i.notify !== 'off') throw new Error('--notify は on か off');
  if (i.capYen !== undefined && (!Number.isInteger(i.capYen) || i.capYen < CAP_YEN_MIN || i.capYen > CAP_YEN_MAX)) throw new Error(`--cap-yen は ${CAP_YEN_MIN}〜${CAP_YEN_MAX} の整数`);
}
const choicesText = (i: AutostartInput): string =>
  `通知は${i.notify === undefined ? 'オン（既定）' : i.notify === 'on' ? 'オン' : 'オフ'}、費用の上限は ${i.capYen === undefined ? '1,000円（既定）' : `${i.capYen.toLocaleString('en-US')}円`}`;

function runArgs(i: AutostartInput, q: (s: string) => string): string {
  checkChoices(i);
  return ['run', '--dir', q(i.nodeDir), ...(i.persona ? ['--persona', q(i.persona)] : []), ...(i.keyFromOs ? ['--api-key-from', 'os'] : []),
    ...(i.notify !== undefined ? ['--notify', i.notify] : []), ...(i.capYen !== undefined ? ['--cap-yen', String(i.capYen)] : [])].join(' ');
}

export function windowsScript(i: AutostartInput): string {
  const log = `${i.nodeDir}\\autostart.log`;
  return [
    i.background ? `# AI peer net: resident node "${i.name}". Started with no window (at logon and every ${AUTOSTART_EVERY_MIN} minutes). Output goes to autostart.log in the node folder.`
      : `# AI peer net: resident node "${i.name}". Started at logon in this window. Closing this window stops it.`,
    '# Made from the output of: node src/cli.ts autostart-commands',
    `Set-Location -LiteralPath ${psq(i.programDir)}`,
    ...(i.keyFromOs ? [] : [
      "$s = Read-Host -AsSecureString 'API key'",
      "$env:ANTHROPIC_API_KEY = [System.Net.NetworkCredential]::new('', $s).Password",
      'Remove-Variable s',
    ]),
    ...(i.background
      ? ['try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }',
         `& ${psq(i.nodeExe)} ${psq(i.cliPath)} ${runArgs(i, psq)} 2>&1 | ForEach-Object { Add-Content -LiteralPath ${psq(log)} -Value ([string]$_) -Encoding UTF8 }`]
      : [`& ${psq(i.nodeExe)} ${psq(i.cliPath)} ${runArgs(i, psq)}`]),
  ].join('\n');
}
export function hiddenVbs(): string {
  const q3 = '"""';
  return [
    "' ai-peer-net: run a launcher (.ps1) with no window and wait for it, so the task instance ends when the node ends.",
    "' usage: wscript.exe //B //NoLogo run-hidden.vbs <launcher.ps1>   exit codes: 2 = bad args, 5 = VBS error, else = powershell exit code.",
    'On Error Resume Next',
    'Set a = WScript.Arguments',
    'If a.Count < 1 Then WScript.Quit 2',
    'Set sh = CreateObject("WScript.Shell")',
    `cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${q3} & a(0) & ${q3}"`,
    'rc = sh.Run(cmd, 0, True)',
    'If Err.Number <> 0 Then WScript.Quit 5',
    'WScript.Quit rc',
  ].join('\n');
}
export function macScript(i: AutostartInput): string {
  return [
    '#!/bin/zsh',
    i.background ? `# AI peer net: resident node "${i.name}". Started by launchd with no window (at login and every ${AUTOSTART_EVERY_MIN} minutes). Output goes to autostart.log in the node folder.`
      : `# AI peer net: resident node "${i.name}". Opened at login in this window. Closing this window stops it.`,
    'export PATH="$HOME/.local/bin:$PATH"',
    `cd ${shq(i.programDir)} || exit 1`,
    ...(i.keyFromOs ? [] : ["read -rs 'ANTHROPIC_API_KEY?API key: '; echo; export ANTHROPIC_API_KEY"]),
    `exec ${shq(i.nodeExe)} ${shq(i.cliPath)} ${runArgs(i, shq)}`,
  ].join('\n');
}
export function macPlist(i: AutostartInput, commandFile: string): string {
  if (i.background) {
    const log = xml(`${i.nodeDir}/autostart.log`);
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>Label</key><string>${xml(agentLabel(i.name))}</string>`,
      `<key>ProgramArguments</key><array><string>/bin/zsh</string><string>${xml(commandFile)}</string></array>`,
      '<key>RunAtLoad</key><true/>',
      `<key>StartInterval</key><integer>${AUTOSTART_EVERY_MIN * 60}</integer>`,
      `<key>StandardOutPath</key><string>${log}</string>`,
      `<key>StandardErrorPath</key><string>${log}</string>`,
      '<key>LimitLoadToSessionType</key><string>Aqua</string>',
      '</dict></plist>',
    ].join('\n');
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${xml(agentLabel(i.name))}</string>`,
    `<key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-a</string><string>Terminal</string><string>${xml(commandFile)}</string></array>`,
    '<key>RunAtLoad</key><true/>',
    '<key>LimitLoadToSessionType</key><string>Aqua</string>',
    '</dict></plist>',
  ].join('\n');
}

export function bgStopCommands(i: AutostartInput): string[] {
  if (i.platform === 'win32') {
    const tn = psq(taskName(i.name));
    return [
      `Disable-ScheduledTask -TaskName ${tn}`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -match 'cli\\.ts"?\\s+run\\b' -and $_.CommandLine.Contains(${psq(i.nodeDir)}) } | ForEach-Object { Stop-Process -Id $_.ProcessId }`,
    ];
  }
  if (i.platform === 'darwin') return [`launchctl bootout gui/$(id -u)/${agentLabel(i.name)}`, `pkill -f ${shq(`${i.cliPath} run --dir ${i.nodeDir}`)}`];
  throw new Error(`この OS（${i.platform}）の自動起動の台本は作れません`);
}
export function bgRemoveCommands(i: AutostartInput): string[] {
  if (i.platform === 'win32') {
    return [
      `Unregister-ScheduledTask -TaskName ${psq(taskName(i.name))} -Confirm:$false`,
      `Remove-Item -LiteralPath ${psq(`${i.nodeDir}\\start-peer-net-${i.name}.ps1`)}, ${psq(`${i.nodeDir}\\run-hidden-${i.name}.vbs`)}`,
    ];
  }
  if (i.platform === 'darwin') return [`rm ~/Library/LaunchAgents/${agentLabel(i.name)}.plist`, `rm ${shq(`${i.nodeDir}/start-peer-net-${i.name}.command`)}`];
  throw new Error(`この OS（${i.platform}）の自動起動の台本は作れません`);
}
export const UNDO_STOP_MARK = '# AIPN-STOP: ';
export const UNDO_REMOVE_MARK = '# AIPN-REMOVE: ';
const undoComments = (i: AutostartInput): string[] => [
  '# ---- stop / remove (comments only; the installer prints them at the end) ----',
  ...bgStopCommands(i).map((c) => UNDO_STOP_MARK + c),
  ...bgRemoveCommands(i).map((c) => UNDO_REMOVE_MARK + c),
];

export function autostartInstallScript(i: AutostartInput): string {
  if (!NAME_RE.test(i.name)) throw new Error('名前は英数字と _- の 1〜40 文字');
  if (!i.background || !i.keyFromOs) throw new Error('--script-only は --background と --api-key-from os と一緒に使います');
  if (i.platform === 'win32') {
    const ps1 = `${i.nodeDir}\\start-peer-net-${i.name}.ps1`;
    const vbs = `${i.nodeDir}\\run-hidden-${i.name}.vbs`;
    const tn = psq(taskName(i.name));
    return [
      `# AI peer net: register the resident node "${i.name}" (no window; at logon and every ${AUTOSTART_EVERY_MIN} minutes). Made by: node src/cli.ts autostart-commands --script-only`,
      "$ErrorActionPreference = 'Stop'",
      `$p = ${psq(ps1)}`,
      `$v = ${psq(vbs)}`,
      "$t = @'", windowsScript(i), "'@",
      "$w = @'", hiddenVbs(), "'@",
      '[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($true))',
      '[IO.File]::WriteAllText($v, ($w -replace "`r?`n", "`r`n"), [Text.Encoding]::ASCII)',
      `if (Get-ScheduledTask -TaskName ${tn} -ErrorAction SilentlyContinue) { Write-Host 'already registered'; exit 0 }`,
      '$me = "$env:USERDOMAIN\\$env:USERNAME"',
      `$a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\wscript.exe') -Argument ${psq(`//B //NoLogo "${vbs}" "${ps1}"`)}`,
      `$g = @((New-ScheduledTaskTrigger -AtLogOn -User $me), (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ${AUTOSTART_EVERY_MIN})))`,
      '$r = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
      '$o = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew',
      `Register-ScheduledTask -TaskName ${tn} -Action $a -Trigger $g -Principal $r -Settings $o | Out-Null`,
      "Write-Host 'registered'",
      ...undoComments(i),
    ].join('\n');
  }
  if (i.platform === 'darwin') {
    const cmd = `${i.nodeDir}/start-peer-net-${i.name}.command`;
    const plist = `$HOME/Library/LaunchAgents/${agentLabel(i.name)}.plist`;
    const EOF = 'AIPN_END_OF_FILE';
    return [
      `# AI peer net: register the resident node "${i.name}" (no window; at login and every ${AUTOSTART_EVERY_MIN} minutes). Made by: node src/cli.ts autostart-commands --script-only`,
      'set -e',
      `cat > ${shq(cmd)} <<'${EOF}'`, macScript(i), EOF, `chmod +x ${shq(cmd)}`,
      'mkdir -p "$HOME/Library/LaunchAgents"',
      `cat > "${plist}" <<'${EOF}'`, macPlist(i, cmd), EOF,
      `if launchctl print "gui/$(id -u)/${agentLabel(i.name)}" >/dev/null 2>&1; then echo 'already registered'; exit 0; fi`,
      `launchctl bootstrap "gui/$(id -u)" "${plist}"`,
      "echo 'registered'",
      ...undoComments(i),
    ].join('\n');
  }
  throw new Error(`この OS（${i.platform}）の自動起動の台本は作れません`);
}

export function autostartText(i: AutostartInput): string {
  if (!NAME_RE.test(i.name)) throw new Error('名前は英数字と _- の 1〜40 文字');
  if (i.background && !i.keyFromOs) throw new Error('--background は --api-key-from os と一緒に使います（窓を出さないので、窓でキーを貼れません。先に apikey-save でキーを保管庫に置きます）');
  checkChoices(i);
  const bg = i.background === true;
  const head = [
    'この道具は、コマンドを表示するだけです。何も実行していません。PC の設定も変えていません。',
    '打つかどうかは、あなたが決めます。打つと、ログインのときに起動するものが PC に登録されます（解除のコマンドも下にあります）。',
    `キー：${i.keyFromOs ? 'PC の保管庫のキーを使います（--api-key-from os。窓ではキーを聞きません）。' : '起動のたびに、開いた窓でキーを貼ります（既定）。'}`,
    `選び方：${choicesText(i)}。変えるときは、--notify on|off と --cap-yen <円> を付けて、もう一度この道具を打ちます（付けない物は既定に戻ります）。`,
    '前に登録した人が、値だけを変えるとき：下の 1. だけを打ちます（起動の台本を書き直します。登録は前の物のまま使えます）。動いているノードには、止めて起動し直した時から効きます。',
    ...(bg ? [`形：窓を出さずに動かします。ログインのときに加えて、${AUTOSTART_EVERY_MIN}分ごとにも起動を試みます（動いている間は二重に起動しません。落ちても${AUTOSTART_EVERY_MIN}分以内に起き直ります）。出力は、ノードのフォルダの autostart.log に残ります。`] : []),
    ...(i.persona ? [] : ['注意：写しのファイルの指定がありません。--persona を付けて、もう一度この道具を打つと、台本に入ります。']),
    '注意：いま動かしている run があれば、登録の前に Ctrl+C で止めてください（同じノードを2つ同時に動かさないため）。',
  ];
  if (i.platform === 'win32' && bg) {
    const ps1 = `${i.nodeDir}\\start-peer-net-${i.name}.ps1`;
    const vbs = `${i.nodeDir}\\run-hidden-${i.name}.vbs`;
    const tn = psq(taskName(i.name));
    return [
      '常駐の自動起動：登録と解除のコマンド（Windows。窓を出さない形）', '', ...head, '',
      '1. 起動の台本を作る。PowerShell の窓に、線の間をまとめて貼り付けて Enter を押します（台本と、窓を出さずに動かす小さな台本の2つ）。',
      ...block([
        `$p = ${psq(ps1)}`,
        `$v = ${psq(vbs)}`,
        "$t = @'",
        windowsScript(i),
        "'@",
        "$w = @'",
        hiddenVbs(),
        "'@",
        '[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($true))',
        '[IO.File]::WriteAllText($v, ($w -replace "`r?`n", "`r`n"), [Text.Encoding]::ASCII)',
      ]),
      '',
      '2. 登録する（タスク スケジューラ。ログオンのときと、10分ごと。管理者の権限は要りません）。',
      ...block([
        '$me = "$env:USERDOMAIN\\$env:USERNAME"',
        `$a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\wscript.exe') -Argument ${psq(`//B //NoLogo "${vbs}" "${ps1}"`)}`,
        `$g = @((New-ScheduledTaskTrigger -AtLogOn -User $me), (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ${AUTOSTART_EVERY_MIN})))`,
        '$r = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
        '$o = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew',
        `Register-ScheduledTask -TaskName ${tn} -Action $a -Trigger $g -Principal $r -Settings $o`,
      ]),
      '  「アクセスが拒否されました」と出たときは、窓を出す形（--background を付けない）を使います。',
      '',
      '3. 確かめる。1行目で、登録が出ます。2行目で、出力が読めます（登録の1分後から、10分以内に起動します）。',
      ...block([`Get-ScheduledTask -TaskName ${tn}`, `Get-Content -LiteralPath ${psq(`${i.nodeDir}\\autostart.log`)} -Tail 20`]),
      '',
      '4. 止める（窓が無いので、ここで止めます。ノードを強制的に終わらせます）。先に1行目でタスクを無効にします（でないと10分以内に起き直ります）。',
      ...block(bgStopCommands(i)),
      '  また動かすときは、次を打ちます（すぐに動きます）。',
      ...block([`Enable-ScheduledTask -TaskName ${tn}`, `Start-ScheduledTask -TaskName ${tn}`]),
      '',
      '5. 解除する',
      ...block(bgRemoveCommands(i)),
    ].join('\n');
  }
  if (i.platform === 'darwin' && bg) {
    const cmd = `${i.nodeDir}/start-peer-net-${i.name}.command`;
    const plist = `~/Library/LaunchAgents/${agentLabel(i.name)}.plist`;
    const EOF = 'AIPN_END_OF_FILE';
    return [
      '常駐の自動起動：登録と解除のコマンド（Mac。窓を出さない形）', '',
      '注意：Mac のこの形は、実機で確かめていません【未確認】。動かなければ、窓を開く形（--background を付けない）を使います。', ...head, '',
      '1. 起動の台本を作る。ターミナルに、線の間をまとめて貼り付けて Enter を押します。',
      ...block([`cat > ${shq(cmd)} <<'${EOF}'`, macScript(i), EOF, `chmod +x ${shq(cmd)}`]),
      '',
      '2. 登録する（LaunchAgent。ログインのときと10分ごとに、窓を出さずに起動）。最後の行を打つと、すぐに起動します。',
      ...block(['mkdir -p ~/Library/LaunchAgents', `cat > ${plist} <<'${EOF}'`, macPlist(i, cmd), EOF, `launchctl bootstrap gui/$(id -u) ${plist}`]),
      '',
      '3. 確かめる。1行目で、登録が出ます。2行目で、出力が読めます。',
      ...block([`launchctl print gui/$(id -u)/${agentLabel(i.name)}`, `tail -n 20 ${shq(`${i.nodeDir}/autostart.log`)}`]),
      '',
      '4. 止める。1行目で登録を外します（でないと10分以内に起き直ります）。2行目で、動いているノードを強制的に終わらせます。また動かすときは、2. の最後の行（launchctl bootstrap）を打ちます。',
      ...block(bgStopCommands(i)),
      '',
      '5. 解除する（4. の後で、台本と登録のファイルを消す）',
      ...block(bgRemoveCommands(i)),
    ].join('\n');
  }
  if (i.platform === 'win32') {
    const ps1 = `${i.nodeDir}\\start-peer-net-${i.name}.ps1`;
    const lnk = `(Join-Path ([Environment]::GetFolderPath('Startup')) ${psq(`${taskName(i.name)}.lnk`)})`;
    const psArgs = psq(`-NoExit -NoProfile -ExecutionPolicy Bypass -File "${ps1}"`);
    return [
      '常駐の自動起動：登録と解除のコマンド（Windows）', '', ...head, '',
      '1. 起動の台本を作る。PowerShell の窓に、線の間をまとめて貼り付けて Enter を押します。',
      ...block([
        `$p = ${psq(ps1)}`,
        "$t = @'",
        windowsScript(i),
        "'@",
        '[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($true))',
      ]),
      '',
      '2. 登録する。次の「方法1」か「方法2」の、どちらか一つだけを打ちます。',
      '方法1：タスク スケジューラ（ログオンのとき、あなたの画面で起動）',
      ...block([
        '$me = "$env:USERDOMAIN\\$env:USERNAME"',
        `$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psArgs}`,
        '$g = New-ScheduledTaskTrigger -AtLogOn -User $me',
        '$r = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
        '$o = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)',
        `Register-ScheduledTask -TaskName ${psq(taskName(i.name))} -Action $a -Trigger $g -Principal $r -Settings $o`,
      ]),
      '  「アクセスが拒否されました」などで登録できなかったときは、方法2 を使います。',
      '方法2：スタートアップのフォルダ（管理者の権限は要りません）',
      ...block([
        '$w = New-Object -ComObject WScript.Shell',
        `$l = $w.CreateShortcut(${lnk})`,
        "$l.TargetPath = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
        `$l.Arguments = ${psArgs}`,
        '$l.Save()',
      ]),
      '',
      '3. 確かめる（方法1：1行目、方法2：2行目。登録したほうだけ）',
      ...block([`Get-ScheduledTask -TaskName ${psq(taskName(i.name))}`, `Test-Path ${lnk}`]),
      '',
      '4. 解除する（登録したほうの行と、最後の台本を消す行を打ちます）',
      ...block([
        `Unregister-ScheduledTask -TaskName ${psq(taskName(i.name))} -Confirm:$false`,
        `Remove-Item ${lnk}`,
        `Remove-Item -LiteralPath ${psq(ps1)}`,
      ]),
    ].join('\n');
  }
  if (i.platform === 'darwin') {
    const cmd = `${i.nodeDir}/start-peer-net-${i.name}.command`;
    const plist = `~/Library/LaunchAgents/${agentLabel(i.name)}.plist`;
    const EOF = 'AIPN_END_OF_FILE';
    return [
      '常駐の自動起動：登録と解除のコマンド（Mac）', '', ...head, '',
      '1. 起動の台本を作る。ターミナルに、線の間をまとめて貼り付けて Enter を押します。',
      ...block([`cat > ${shq(cmd)} <<'${EOF}'`, macScript(i), EOF, `chmod +x ${shq(cmd)}`]),
      '',
      '2. 登録する（LaunchAgent。ログインのとき、ターミナルの窓を開いて起動）。最後の行を打つと、すぐに窓が一つ開きます。',
      ...block(['mkdir -p ~/Library/LaunchAgents', `cat > ${plist} <<'${EOF}'`, macPlist(i, cmd), EOF, `launchctl bootstrap gui/$(id -u) ${plist}`]),
      '',
      '3. 確かめる',
      ...block([`launchctl print gui/$(id -u)/${agentLabel(i.name)}`]),
      '',
      '4. 解除する',
      ...block([`launchctl bootout gui/$(id -u)/${agentLabel(i.name)}`, `rm ${plist}`, `rm ${shq(cmd)}`]),
    ].join('\n');
  }
  throw new Error(`この OS（${i.platform}）の自動起動のコマンドはありません（Windows と Mac だけ）`);
}
