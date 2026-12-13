param([switch]$SkipEmergency, [switch]$OnlyEmergency)

# Ics Desk - Windows acceptance test run (GitHub Actions windows-latest)
# Drives two real instances of the built app, captures screenshots and logs,
# and writes test-artifacts/report.json + report.md.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$root  = (Get-Location).Path
$art   = Join-Path $root 'test-artifacts'
$shots = Join-Path $art 'shots'
$logs  = Join-Path $art 'logs'
New-Item -ItemType Directory -Force -Path $shots, $logs | Out-Null
$node  = (Get-Command node).Source
$cdpJs = Join-Path $root 'test\cdp.js'
$harnessLog = Join-Path $logs 'harness.log'

$report = [ordered]@{}
$procs  = @{}
$watchers = @()

function Log([string]$m) {
  $s = "[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss'), $m
  Write-Host $s
  Add-Content -LiteralPath $harnessLog -Value $s
}
# ---- heartbeat -------------------------------------------------------------
# A second thread writes the statement we are on every three seconds. When the
# run dies silently, the last heartbeat names where it stopped, not just the
# last thing that happened to be printed.
$global:deskStep = 'boot'
$global:deskHeartbeat = Join-Path $logs 'heartbeat.log'
$hbTimer = New-Object System.Timers.Timer 3000
$hbTimer.AutoReset = $true
Register-ObjectEvent -InputObject $hbTimer -EventName Elapsed -SourceIdentifier deskHb -Action {
  try { Add-Content -LiteralPath $global:deskHeartbeat -Value ("[hb " + (Get-Date -Format 'HH:mm:ss') + "] " + $global:deskStep) } catch {}
} | Out-Null
$hbTimer.Start()

function Clip([string]$s, [int]$n) { if ($null -eq $s) { return '' }; if ($s.Length -le $n) { return $s }; return $s.Substring(0, $n) }
function Node([string[]]$a, [int]$TimeoutSec = 30) {
  $global:deskStep = 'node: ' + ($a -join ' ')
  # Every devtools call is bounded. One that stops answering used to hang the
  # whole acceptance run until the job timeout, which is exactly how run #80
  # died; now it is logged as a timeout and the run carries on to its verdict.
  $tag = [guid]::NewGuid().ToString('N').Substring(0, 8)
  $o = Join-Path $env:TEMP ("cdp-" + $tag + ".out")
  $e = Join-Path $env:TEMP ("cdp-" + $tag + ".err")
  $args2 = @($cdpJs) + $a
  try {
    $p = Start-Process -FilePath $node -ArgumentList $args2 -PassThru -NoNewWindow -RedirectStandardOutput $o -RedirectStandardError $e
  } catch {
    Log ("node " + ($a -join ' ') + " FAILED to start: " + $_)
    return '{"ok":false,"error":"start-failed"}'
  }
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
    Log ("node " + ($a -join ' ') + " TIMED OUT after " + $TimeoutSec + "s")
    Remove-Item $o, $e -ErrorAction SilentlyContinue
    return '{"ok":false,"error":"timeout"}'
  }
  $out = @()
  if (Test-Path $o) { $out += Get-Content -LiteralPath $o }
  if (Test-Path $e) { $out += Get-Content -LiteralPath $e }
  Remove-Item $o, $e -ErrorAction SilentlyContinue
  return ($out -join "`n")
}
function Eval([int]$port, [string]$snip, $arg) {
  $a = @('eval', "$port", $snip)
  if ($null -ne $arg) { $a += [string]$arg }
  $raw = Node $a
  Log ("eval[$port] $snip -> " + (Clip ($raw -replace "\s+", ' ') 600))
  try { return ($raw | ConvertFrom-Json) } catch { return [pscustomobject]@{ ok = $false; error = $raw } }
}
function Shot([int]$port, [string]$name) {
  $global:deskStep = 'shot: ' + $name
  $p = Join-Path $shots ($name + '.png')
  # A single stuck screenshot must not hang the whole check: give it 20s, then
  # kill it, log it, and carry on. An earlier run sat here until the job timeout.
  $so = Join-Path $logs ('shot_' + $name + '.out')
  $se = Join-Path $logs ('shot_' + $name + '.err')
  try {
    $proc = Start-Process -FilePath $node -ArgumentList @($cdpJs, 'shot', "$port", "$p") -PassThru -NoNewWindow -RedirectStandardOutput $so -RedirectStandardError $se
    # A screenshot is evidence, never a check: a window that is covered can take
    # the compositor a long time, so it gets five seconds and no more.
    if (-not $proc.WaitForExit(5000)) {
      try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
      Log "shot $name skipped (took longer than 5s)"
      return
    }
    Log ("shot $name -> exit " + $proc.ExitCode + " file=" + (Test-Path $p))
  } catch {
    Log "shot $name FAILED: $_"
  }
}
function DesktopShot([string]$name) {
  $p = Join-Path $shots ($name + '.png')
  try {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $bmp.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Log "desktop shot $name ($($b.Width)x$($b.Height))"
  } catch { Log "desktop shot $name FAILED: $_" }
}
function Wait-Port([int]$port, [int]$secs) {
  $raw = Node @('wait', "$port", "$secs") ($secs + 15)
  Log "wait $port -> $raw"
  return ($raw -match '"ok":true')
}
function Start-App([string]$exe, [string]$tag, [int]$port, [string]$appDataDir, [string]$userDataDir) {
  $out = Join-Path $logs "$tag.out.log"
  $err = Join-Path $logs "$tag.err.log"
  $oldAppData = $env:APPDATA
  if ($appDataDir) {
    New-Item -ItemType Directory -Force -Path $appDataDir | Out-Null
    $env:APPDATA = $appDataDir
  }
  $argList = @("--remote-debugging-port=$port", '--enable-logging', '--v=0')
  if ($userDataDir) { $argList += "--user-data-dir=$userDataDir" }
  Log "start $tag : $exe $($argList -join ' ') (APPDATA=$env:APPDATA)"
  $p = Start-Process -FilePath $exe -ArgumentList $argList -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  $env:APPDATA = $oldAppData
  $procs[$tag] = $p
  return $p
}
function Kill-App {
  Get-Process -Name 'Ics Desk' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
function Start-Watch([int]$port, [string]$tag) {
  $out = Join-Path $logs "$tag.console.jsonl"
  $p = Start-Process -FilePath $node -ArgumentList @($cdpJs, 'watch', "$port", "$out") -PassThru -WindowStyle Hidden
  $watchers += $p
  return $p
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public class WinCap {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static bool Save(IntPtr h, string path) {
    RECT r;
    if (!GetWindowRect(h, out r)) return false;
    int w = r.Right - r.Left, ht = r.Bottom - r.Top;
    if (w <= 0 || ht <= 0) return false;
    using (var bmp = new Bitmap(w, ht))
    using (var g = Graphics.FromImage(bmp)) {
      IntPtr hdc = g.GetHdc();
      bool ok = PrintWindow(h, hdc, 2);
      g.ReleaseHdc(hdc);
      bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
      return ok;
    }
  }
}
'@

# ---------------------------------------------------------------- 0. environment
Log '=== stage 0: environment probe ==='
if ($OnlyEmergency) { Log 'mode: emergency stage only' } else { Log 'mode: full acceptance run' }
if ($SkipEmergency) { Log 'mode: the emergency stage is left out of this run' }
$env0 = [ordered]@{}
try {
  $env0.screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { "$($_.DeviceName) $($_.Bounds.Width)x$($_.Bounds.Height) primary=$($_.Primary)" })
} catch { $env0.screens = @("error: $_") }
$env0.sessionId = (Get-Process -Id $PID).SessionId
$env0.userInteractive = [Environment]::UserInteractive
$env0.user = "$env:USERNAME"
$env0.computer = "$env:COMPUTERNAME"
try { $env0.os = (Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).Version } catch {}
$env0.cursor = "$([System.Windows.Forms.Cursor]::Position.X),$([System.Windows.Forms.Cursor]::Position.Y)"
$report['environment'] = $env0
Log ($env0 | ConvertTo-Json -Compress)
DesktopShot '00-desktop-probe'

# ---------------------------------------------------------------- 1. server
Log '=== stage 1: start signaling server ==='
$serverOut = Join-Path $logs 'server.out.log'
$serverErr = Join-Path $logs 'server.err.log'
$procs['server'] = Start-Process -FilePath $node -ArgumentList @('server/server.js') -WorkingDirectory $root -PassThru -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr
$health = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 700
  try { $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 3; break } catch {}
}
$report['server'] = [ordered]@{ healthAtStart = $health; pid = $procs['server'].Id }
Log ("server health: " + ($health | ConvertTo-Json -Compress))

# ---------------------------------------------------------------- locate build
$exeAll = @(Get-ChildItem -Path $env:RUNNER_TEMP -Recurse -Filter 'Ics Desk*.exe' -ErrorAction SilentlyContinue)
$unpacked = $exeAll | Where-Object { $_.Name -eq 'Ics Desk.exe' } | Select-Object -First 1
$portable = $exeAll | Where-Object { $_.Name -match '^Ics Desk [0-9]' } | Select-Object -First 1
$setup    = $exeAll | Where-Object { $_.Name -match 'Setup' } | Select-Object -First 1
$report['build'] = [ordered]@{
  unpacked = if ($unpacked) { $unpacked.FullName } else { $null }
  portable = if ($portable) { $portable.FullName } else { $null }
  installer = if ($setup) { $setup.FullName } else { $null }
  allExe = @($exeAll | ForEach-Object { "$($_.FullName) [$([math]::Round($_.Length/1MB,1)) MB]" })
}
Log ('build artifacts: ' + ($report['build'] | ConvertTo-Json -Compress))
if (-not $unpacked) { Log 'FATAL: no win-unpacked exe found' }
$exe = if ($unpacked) { $unpacked.FullName } else { $portable.FullName }

# ---------------------------------------------------------------- 2. packaged exe, point 1 (launch + id)
Log '=== stage 2: launch packaged app (point 1) ==='
$point1 = [ordered]@{}
try {
  Kill-App
  $launchExe = if ($portable) { $portable.FullName } else { $unpacked.FullName }
  $point1['launchedExe'] = $launchExe
  $p = Start-App $launchExe 'packaged' 9332 $null
  $ok = Wait-Port 9332 90
  if (-not $ok -and $portable) {
    Start-Sleep -Seconds 2
    $point1['portableProcessStarted'] = [bool](Get-Process -Name 'Ics Desk' -ErrorAction SilentlyContinue)
    Log 'portable exe did not expose devtools; falling back to win-unpacked for the id test'
    Kill-App
    $launchExe = $unpacked.FullName
    $point1['launchedExe'] = $launchExe + ' (fallback: portable artifact did not forward --remote-debugging-port)'
    $p = Start-App $launchExe 'packaged' 9332 $null
    $ok = Wait-Port 9332 90
  }
  $point1['windowOpen'] = $ok
  if ($ok) {
    Start-Watch 9332 'packaged'
    Eval 9332 'log-install' $null | Out-Null
    Start-Sleep -Seconds 2
    $st = Eval 9332 'state' $null
    $point1['firstState'] = $st.value
    Shot 9332 '01-packaged-main'
    $id1 = (Eval 9332 'id' $null).value
    $point1['deviceIdFirstRun'] = $id1
    Log "device id first run: $id1"
    Start-Sleep -Seconds 1
    # restart
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Kill-App
    $p2 = Start-App $launchExe 'packaged-restart' 9332 $null
    $ok2 = Wait-Port 9332 90
    $point1['restartWindowOpen'] = $ok2
    if ($ok2) {
      Start-Watch 9332 'packaged-restart'
      Eval 9332 'log-install' $null | Out-Null
      Start-Sleep -Seconds 2
      $id2 = (Eval 9332 'id' $null).value
      $point1['deviceIdAfterRestart'] = $id2
      $point1['idStable'] = ($id1 -eq $id2)
      Shot 9332 '02-packaged-main-after-restart'
      $st2 = Eval 9332 'state' $null
      $point1['secondState'] = $st2.value
      # point 2 evidence while this instance is alive
      $report['server']['healthAfterConnect'] = $null
      try { $report['server']['healthAfterConnect'] = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 3 } catch {}
      $dbFile = Join-Path $root 'server\data.json'
      if (Test-Path $dbFile) {
        Start-Sleep -Milliseconds 800
        $dbTxt = Get-Content -LiteralPath $dbFile -Raw
        Copy-Item $dbFile (Join-Path $logs 'server-data.json') -Force
        $report['server']['dataJson'] = $dbTxt
        $report['server']['recordsDevice'] = ($dbTxt -match [regex]::Escape([string]$id2))
        $report['server']['recordedIds'] = @(([regex]::Matches($dbTxt, '"\d{9}"')) | ForEach-Object { $_.Value })
      }
      Log ("server health after connect: " + ($report['server']['healthAfterConnect'] | ConvertTo-Json -Compress))
    }
    Stop-Process -Id $p2.Id -Force -ErrorAction SilentlyContinue
    Kill-App
  }
} catch { $point1['error'] = "$_" ; Log "stage2 error: $_" }
$report['point1_launch_and_id'] = $point1

# ---------------------------------------------------------------- 3. two instances, session
Log '=== stage 3: two instances on the same machine ==='
$p3 = [ordered]@{}
$hostPort = 9341
$ctlPort = 9342
$ctlAppData = Join-Path $env:RUNNER_TEMP 'ics-appdata-controller'
try {
  Kill-App
  $hostP = Start-App $exe 'host' $hostPort $null
  if (-not (Wait-Port $hostPort 90)) { throw 'host instance never exposed devtools' }
  Start-Watch $hostPort 'host'
  Eval $hostPort 'log-install' $null | Out-Null
  Start-Sleep -Seconds 2
  $hostId = (Eval $hostPort 'id' $null).value
  $p3['hostId'] = $hostId
  $p3['hostState'] = (Eval $hostPort 'state' $null).value
  Shot $hostPort '03-host-main'

  # A second instance needs its own app copy and profile: the app takes a
  # single-instance lock at startup and quits if another copy holds it.
  $ctlDir = Join-Path $env:RUNNER_TEMP 'ics-copy'
  if (-not (Test-Path $ctlDir)) { Copy-Item -Recurse -Force (Split-Path $exe) $ctlDir }
  $ctlExe = Join-Path $ctlDir (Split-Path $exe -Leaf)
  $p3['controllerExe'] = $ctlExe
  $ctlP = Start-App $ctlExe 'controller' $ctlPort $ctlAppData (Join-Path $env:RUNNER_TEMP 'udd-ctl')
  if (-not (Wait-Port $ctlPort 90)) { throw 'controller instance never exposed devtools' }
  Start-Watch $ctlPort 'controller'
  Eval $ctlPort 'log-install' $null | Out-Null
  Start-Sleep -Seconds 2
  $ctlId = (Eval $ctlPort 'id' $null).value
  $p3['controllerId'] = $ctlId
  $p3['twoInstancesAlive'] = [bool](-not $hostP.HasExited -and -not $ctlP.HasExited)
  $p3['hostExited'] = $hostP.HasExited
  $p3['controllerExited'] = $ctlP.HasExited
  Shot $ctlPort '04-controller-main'

  if (-not $ctlId -or $ctlId -eq $hostId) { throw "controller has no separate device id (host=$hostId ctl=$ctlId)" }

  # type the host id into the connect field
  $plain = ($hostId -replace '\D', '')
  Eval $ctlPort 'set-peer' $plain | Out-Null
  Start-Sleep -Milliseconds 400
  Shot $ctlPort '05-connect-id-typed'
  $p3['peerInputAfterType'] = (Eval $ctlPort 'state' $null).value.peerInput
  Eval $ctlPort 'click-sel' '#connect' | Out-Null
  Start-Sleep -Milliseconds 900
  Shot $ctlPort '06-connecting-overlay'
  $p3['connectingState'] = (Eval $ctlPort 'state' $null).value

  # wait for the in-app approval panel on the host
  # The approval moved into the app window, so there is no native dialog to find
  # any more. Wait until the host renderer reports the request, then click the
  # full-control button in the panel. Clicking before the panel has painted does
  # nothing, so give it a moment and take a picture first.
  Log 'waiting for the in-app approval panel on the host...'
  $p3['permissionDialogAppeared'] = $false
  $gotRequest = $false
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline -and -not $gotRequest) {
    $st = Eval $hostPort 'state' $null
    if ($st.value -and $st.value.peerId) { $gotRequest = $true; $p3['hostSawRequest'] = $st.value.peerId }
    else { Start-Sleep -Milliseconds 700 }
  }
  $p3['approvalPanelAppeared'] = $gotRequest
  if ($gotRequest) {
    Start-Sleep -Seconds 2
    Shot $hostPort '07-approval-panel'
    DesktopShot '07b-desktop-with-approval-panel'
    $click = Eval $hostPort 'click-sel' '#apControl'
    $p3['invokedButton'] = '#apControl (full control)'
    Log ("clicked the approval panel -> " + ($click | ConvertTo-Json -Compress))
  } else {
    Log 'the host never reported an incoming request within 45s'
    DesktopShot '07b-desktop-no-panel'
  }

  # wait for the session to go live on the controller
  Log 'waiting for the session to go live on the controller...'
  $live = $null
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    $s = Eval $ctlPort 'stats' $null
    if ($s.ok -and $s.value -and $s.value.connectionState -eq 'connected') { $live = $s.value; break }
    Start-Sleep -Seconds 2
  }
  $p3['controllerStatsFirstLive'] = $live

  # Skipped in -OnlyEmergency mode, which exists to check the emergency
  # shortcut without paying for the rest of the run.
  if (-not $OnlyEmergency) {
    # A static desktop gives the encoder almost nothing to send, so a frame count
    # taken on it proves nothing. Paint a full-screen animation for a few seconds
    # and wait for real frames, then take it down again before the rest of the run.
    $animOk = $false
    try {
      $global:deskStep = 'start animation'
      $anim = Start-Process -FilePath 'powershell' -ArgumentList @('-NoProfile', '-File', (Join-Path $root 'test\animate.ps1'), '-Seconds', '30') -PassThru
      $animOk = $true
      $p3['animationPid'] = $anim.Id
      Log "animation started pid=$($anim.Id)"
    } catch { $p3['animationError'] = "$_"; Log "animation failed: $_" }
    $framesSeen = 0
    $framesDeadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $framesDeadline) {
      $fs = Eval $ctlPort 'stats' $null
      if ($fs.value -and $fs.value.inbound -and [int]$fs.value.inbound.framesDecoded -gt 0) { $framesSeen = [int]$fs.value.inbound.framesDecoded; break }
      Start-Sleep -Seconds 2
    }
    $p3['framesDecodedSeen'] = $framesSeen
    $p3['animationStarted'] = $animOk
    Log "frames decoded at the controller: $framesSeen"
    if ($animOk) { try { Stop-Process -Id $anim.Id -Force -ErrorAction SilentlyContinue } catch {} }
    Start-Sleep -Seconds 4
    $p3['controllerStatsAfter4s'] = (Eval $ctlPort 'stats' $null).value
    $p3['controllerStateLive'] = (Eval $ctlPort 'state' $null).value
    $p3['hostStateLive'] = (Eval $hostPort 'state' $null).value
    Shot $ctlPort '08-controller-session'
    Shot $hostPort '09-host-session-active'
    DesktopShot '10-desktop-session'

    # point 4a: quality indicator
    Start-Sleep -Seconds 3
    $p3['qualityIndicator'] = (Eval $ctlPort 'state' $null).value | Select-Object stats, qDot, timer, video
    Shot $ctlPort '11-quality-indicator'

    # point 4b: mouse injection
    $p3['mouse'] = [ordered]@{}
    try {
      [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(5, 5)
      Start-Sleep -Milliseconds 300
      $before = "$([System.Windows.Forms.Cursor]::Position.X),$([System.Windows.Forms.Cursor]::Position.Y)"
      Eval $ctlPort 'focus-video' $null | Out-Null
      $raw = Node @('mouse', "$ctlPort", '#screen', '0.25', '0.75')
      Log "mouse dispatch -> $raw"
      Start-Sleep -Milliseconds 1200
      $after = "$([System.Windows.Forms.Cursor]::Position.X),$([System.Windows.Forms.Cursor]::Position.Y)"
      $p3['mouse']['before'] = $before
      $p3['mouse']['after'] = $after
      $p3['mouse']['moved'] = ($before -ne $after)
      # second move to a different spot
      Node @('mouse', "$ctlPort", '#screen', '0.8', '0.2') | Out-Null
      Start-Sleep -Milliseconds 1200
      $p3['mouse']['after2'] = "$([System.Windows.Forms.Cursor]::Position.X),$([System.Windows.Forms.Cursor]::Position.Y)"
    } catch { $p3['mouse']['error'] = "$_" }

    # point 4c: keyboard injection
    $p3['keyboard'] = [ordered]@{}
    try {
      Eval $hostPort 'keys-install' $null | Out-Null
      $wshell = New-Object -ComObject WScript.Shell
      $global:deskStep = 'AppActivate host'
      $wshell.AppActivate($procs['host'].Id) | Out-Null
      Start-Sleep -Milliseconds 800
      Eval $ctlPort 'focus-video' $null | Out-Null
      $raw = Node @('key', "$ctlPort", 'KeyA,KeyB,KeyC')
      Log "key dispatch -> $raw"
      Start-Sleep -Milliseconds 1500
      $p3['keyboard']['hostKeys'] = (Eval $hostPort 'keys-get' $null).value
      $p3['keyboard']['worked'] = (@($p3['keyboard']['hostKeys']).Count -ge 3)
    } catch { $p3['keyboard']['error'] = "$_" }

    # chat
    $p3['chat'] = [ordered]@{}
    try {
      Eval $ctlPort 'panel-open' $null | Out-Null
      Eval $ctlPort 'chat-send' 'hello from the controller' | Out-Null
      Start-Sleep -Seconds 2
      $p3['chat']['controller'] = (Eval $ctlPort 'state' $null).value.msgs
      $p3['chat']['host'] = (Eval $hostPort 'state' $null).value.msgs
      Shot $ctlPort '12-controller-chat-panel'
    } catch { $p3['chat']['error'] = "$_" }

    # file transfer
    $p3['file'] = [ordered]@{}
    try {
      $sent = (Eval $ctlPort 'file-send' '83886080').value
      $p3['file']['requestedBytes'] = $sent
      Start-Sleep -Milliseconds 700
      Shot $ctlPort '13-controller-file-transfer-progress'
      $p3['file']['progressText'] = (Eval $ctlPort 'state' $null).value.xfers
      $dl = Join-Path $env:USERPROFILE 'Downloads\IcsDesk'
      $f = $null
      $deadline = (Get-Date).AddSeconds(90)
      while ((Get-Date) -lt $deadline) {
        if (Test-Path $dl) { $f = Get-ChildItem -LiteralPath $dl -Filter 'ics-test.bin' -ErrorAction SilentlyContinue | Select-Object -First 1 }
        if ($f -and $f.Length -ge 83886080) { break }
        Start-Sleep -Seconds 2
      }
      if ($f) { $p3['file']['received'] = "$($f.FullName) $($f.Length) bytes" ; $p3['file']['sizeMatch'] = ($f.Length -eq 83886080) }
      else { $p3['file']['received'] = $null; $p3['file']['sizeMatch'] = $false }
      $p3['file']['controllerXfers'] = (Eval $ctlPort 'state' $null).value.xfers
      $p3['file']['hostXfers'] = (Eval $hostPort 'state' $null).value.xfers
      Shot $ctlPort '14-controller-file-transfer-done'
    } catch { $p3['file']['error'] = "$_" }
  }

  # The emergency shortcut is driven through the Windows shell (AppActivate +
  # SendKeys). That call has blocked this process for the whole job timeout more
  # than once, so it now runs in a child process with a hard 20 second bound: a
  # block costs that child, never the run. The full gate leaves the stage out
  # with -SkipEmergency; the emergency job runs it alone with -OnlyEmergency.
  if (-not $SkipEmergency) {
    $p3['emergency'] = [ordered]@{}
    try {
      Log 'sending Ctrl+Shift+Q to the desktop'
      $global:deskStep = 'AppActivate host'
      $skScript = @'
param([int]$TargetPid)
Add-Type -AssemblyName System.Windows.Forms
$wshell = New-Object -ComObject WScript.Shell
$wshell.AppActivate($TargetPid) | Out-Null
Start-Sleep -Milliseconds 600
[System.Windows.Forms.SendKeys]::SendWait('^+q')
'@
      $skPath = Join-Path $logs 'sendkeys.ps1'
      Set-Content -LiteralPath $skPath -Value $skScript -Encoding UTF8
      $skOut = Join-Path $logs 'sendkeys.out.log'
      $skErr = Join-Path $logs 'sendkeys.err.log'
      $sp = Start-Process -FilePath 'powershell' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$skPath,'-TargetPid',[string]$procs['host'].Id) -PassThru -WindowStyle Hidden -RedirectStandardOutput $skOut -RedirectStandardError $skErr
      if ($sp.WaitForExit(20000)) {
        $p3['emergency']['shellExit'] = $sp.ExitCode
        Log ("the shell call returned, exit code " + $sp.ExitCode)
      } else {
        try { Stop-Process -Id $sp.Id -Force -ErrorAction SilentlyContinue } catch {}
        $p3['emergency']['shellTimedOut'] = $true
        Log 'the shell call did not return within 20s and was killed'
      }
      Start-Sleep -Seconds 4
      $p3['emergency']['controller'] = (Eval $ctlPort 'state' $null).value
      $p3['emergency']['host'] = (Eval $hostPort 'state' $null).value
      Shot $ctlPort '15-controller-after-emergency'
      Shot $hostPort '16-host-after-emergency'
      $p3['emergency']['ended'] = [bool]($p3['emergency']['controller'].sessionVisible -eq $false)
      Log ('the emergency shortcut ended the session: ' + $p3['emergency']['ended'])
    } catch { $p3['emergency']['error'] = "$_" ; Log ('emergency stage error: ' + $_) }
  }

  # Skipped in -OnlyEmergency mode, which exists to check the emergency
  # shortcut without paying for the rest of the run.
  if (-not $OnlyEmergency) {
    # settings light / dark
    $p3['settings'] = [ordered]@{}
    try {
      Eval $ctlPort 'settings-open' $null | Out-Null
      Start-Sleep -Milliseconds 600
      Shot $ctlPort '17-settings-light'
      $p3['settings']['themeLight'] = (Eval $ctlPort 'theme' 'light').value
      Start-Sleep -Milliseconds 500
      Shot $ctlPort '18-settings-dark'
      $p3['settings']['themeDark'] = (Eval $ctlPort 'theme' 'dark').value
      Eval $ctlPort 'settings-close' $null | Out-Null
      Start-Sleep -Milliseconds 400
      Shot $ctlPort '19-home-dark'
    } catch { $p3['settings']['error'] = "$_" }
  }

  # final logs
  $p3['hostLog'] = (Eval $hostPort 'get-log' $null).value
  $p3['controllerLog'] = (Eval $ctlPort 'get-log' $null).value
  $p3['hostFinalState'] = (Eval $hostPort 'state' $null).value
  $p3['controllerFinalState'] = (Eval $ctlPort 'state' $null).value
  try { $report['server']['healthAtEnd'] = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 3 } catch {}
} catch {
  $p3['error'] = "$_"
  Log "stage3 error: $_"
  DesktopShot '99-desktop-at-error'
}
$report['point3_session'] = $p3

# ---------------------------------------------------------------- 3b. verdict
# This job is the check that the built app actually works. It used to only write
# a report, so it could go green with nothing connected; now it fails when the
# core of the session did not happen.
$fail = @()
if (-not $p3['hostSawRequest']) { $fail += 'the host never saw the incoming request' }
if (-not $p3['approvalPanelAppeared']) { $fail += 'the in-app approval panel never appeared' }
$liveStats = $p3['controllerStatsFirstLive']
if (-not $liveStats) {
  $fail += 'the controller never reported a live session'
} elseif ($p3['animationStarted'] -and [int]$p3['framesDecodedSeen'] -le 0) {
  $fail += 'no video frames arrived at the controller even with a moving desktop'
}
if ($OnlyEmergency) {
  if (-not $p3['emergency']) { $fail += 'the emergency stage did not run' }
  elseif (-not $p3['emergency']['ended']) { $fail += 'the emergency shortcut did not end the session' }
}
if ($fail.Count -gt 0) {
  $msg = 'acceptance checks failed: ' + ($fail -join '; ')
  Log ('VERDICT: FAIL - ' + $msg)
  throw $msg
}
if ($OnlyEmergency) {
  Log 'VERDICT: PASS - the emergency shortcut ended the live session'
} else {
  Log 'VERDICT: PASS - the request arrived, the panel was answered, and video streamed'
}
if ($SkipEmergency) { Log 'NOTE: the emergency shortcut stage was left out of this run' }

# ---------------------------------------------------------------- 4. teardown + logs
Log '=== stage 4: collect logs and stop processes ==='
foreach ($w in $watchers) { Stop-Process -Id $w.Id -Force -ErrorAction SilentlyContinue }
foreach ($k in @($procs.Keys)) {
  try { if ($procs[$k] -and -not $procs[$k].HasExited) { Stop-Process -Id $procs[$k].Id -Force -ErrorAction SilentlyContinue } } catch {}
}
Start-Sleep -Seconds 2
# copy chrome logs and the app store file
$bases = @("$env:APPDATA", (Join-Path $env:RUNNER_TEMP 'ics-appdata-controller'))
$n = 0
foreach ($base in $bases) {
  if (-not (Test-Path $base)) { continue }
  $hits = Get-ChildItem -Path $base -Depth 3 -Filter 'chrome_debug.log' -ErrorAction SilentlyContinue
  foreach ($h in $hits) {
    $n = $n + 1
    Copy-Item -LiteralPath $h.FullName -Destination (Join-Path $logs ('chrome_debug_' + $n + '.log')) -Force -ErrorAction SilentlyContinue
  }
  $hits2 = Get-ChildItem -Path $base -Depth 3 -Filter 'ics-desk.json' -ErrorAction SilentlyContinue
  foreach ($h in $hits2) {
    $n = $n + 1
    Copy-Item -LiteralPath $h.FullName -Destination (Join-Path $logs ('store_' + $n + '.json')) -Force -ErrorAction SilentlyContinue
  }
}
Get-ChildItem -Path $logs -ErrorAction SilentlyContinue | ForEach-Object { Log ("log file: " + $_.Name + " " + $_.Length + " bytes") }

$report['finished'] = (Get-Date).ToString('o')

# ---------------------------------------------------------------- 4. report files
# Run #12 passed every acceptance check and then stopped dead right here: the
# step sat for ten minutes after the log listing and was killed by its cap, so
# the run failed on the write of its own report. The JSON is now built in a job
# with a bound, so a slow or stuck serialiser costs 90 seconds and a line in the
# log, not the run.
Log '=== stage 4b: write the report files ==='
$global:deskStep = 'report.json'
$jsonPath = Join-Path $art 'report.json'
try {
  $job = Start-Job -ScriptBlock {
    param($p, $o)
    $o | ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $p -Encoding UTF8
  } -ArgumentList $jsonPath, $report
  if (Wait-Job $job -Timeout 90) {
    Receive-Job $job -ErrorAction SilentlyContinue | Out-Null
    if (Test-Path $jsonPath) { Log ('report.json written: ' + (Get-Item $jsonPath).Length + ' bytes') }
    else { Log 'report.json job finished but wrote no file' }
  } else {
    Stop-Job $job -ErrorAction SilentlyContinue
    Log 'report.json did not finish within 90s and was dropped'
  }
  Remove-Job $job -Force -ErrorAction SilentlyContinue
} catch { Log ('report.json write failed: ' + $_) }

# markdown summary
$global:deskStep = 'report.md'
try {
  $md = @()
  $md += '# Ics Desk - Windows run report'
  $md += ''
  $md += 'Run at ' + (Get-Date).ToString('o') + ' on ' + $env0.computer + ' (' + $env0.os + ')'
  $md += ''
  $md += '## Environment'
  $md += '```'
  $md += ($env0 | ConvertTo-Json -Compress)
  $md += '```'
  $md += ''
  $md += '## Build'
  $md += '```'
  $md += ($report['build'] | ConvertTo-Json -Compress)
  $md += '```'
  $md += ''
  $md += '## Point 1: launch + device ID'
  $md += '```'
  $md += ($report['point1_launch_and_id'] | ConvertTo-Json -Depth 6 -Compress)
  $md += '```'
  $md += ''
  $md += '## Point 2/3/4: server, session, streaming, input'
  $md += '```'
  $md += ($report['point3_session'] | ConvertTo-Json -Depth 8 -Compress)
  $md += '```'
  $md += ''
  $md += '## Screenshots'
  $md += '```'
  $md += ((Get-ChildItem $shots -ErrorAction SilentlyContinue | ForEach-Object { $_.Name + ' ' + $_.Length }) -join "`n")
  $md += '```'
  Set-Content -LiteralPath (Join-Path $art 'report.md') -Value ($md -join "`n") -Encoding UTF8
  Log 'report.md written'
} catch { Log ('report.md write failed: ' + $_) }

# print the small text evidence into the job log
$global:deskStep = 'evidence print'
foreach ($f in @('report.md','logs/server-data.json','logs/store_1.json','logs/controller.err.log','logs/host.err.log','logs/packaged.err.log','logs/packaged-restart.err.log','logs/server.out.log')) {
  $fp = Join-Path $art $f
  if (Test-Path $fp) {
    Log ("===== BEGIN " + $f)
    Get-Content -LiteralPath $fp -TotalCount 120 | ForEach-Object { Write-Host $_ }
    Log ("===== END " + $f)
  }
}

$global:deskStep = 'teardown'
try { $hbTimer.Stop(); Unregister-Event -SourceIdentifier deskHb -ErrorAction SilentlyContinue } catch {}
if (Test-Path $global:deskHeartbeat) {
  $hbLines = Get-Content -LiteralPath $global:deskHeartbeat
  "heartbeat lines: $($hbLines.Count)"
  $hbLines | Select-Object -Last 20 | ForEach-Object { Write-Host $_ }
}
Log 'done'
