# Ics Desk - cross-network session test (one role per Windows runner).
#
# Two GitHub Actions Windows jobs run at the same time, each launching ONE
# instance of the packaged app against the deployed signaling server, so the
# two peers are genuinely different machines on different networks.
#
#   ROLE=host        the machine being controlled: waits for the permission
#                    dialog, accepts it, then measures while it streams.
#   ROLE=controller  types the host's device ID, connects, then measures.
#
# Both instances get a fixed device ID and secret written into their store
# before launch, so neither side has to discover the other's ID.
#
# Prints RESULT:<role>:<json> on stdout. The workflow log is the report.

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$role      = $env:ROLE
$server    = $env:SERVER
$exe       = $env:ICS_EXE
$duration  = if ($env:DURATION_SECS) { [int]$env:DURATION_SECS } else { 45 }
$port      = if ($env:CDP_PORT) { [int]$env:CDP_PORT } else { 9333 }
$hostId    = '111111111'
$ctlId     = '222222222'
$hostSec   = ('a1' * 32)
$ctlSec    = ('b2' * 32)

$myId   = if ($role -eq 'host') { $hostId } else { $ctlId }
$peerId = if ($role -eq 'host') { $ctlId } else { $hostId }
$mySec  = if ($role -eq 'host') { $hostSec } else { $ctlSec }

$result = [ordered]@{
  role = $role; server = $server; myId = $myId; peerId = $peerId
  startedAt = (Get-Date).ToString('o')
}

function Log([string]$m) { Write-Host ("[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss'), $m) }
function Say($o) { Write-Host ("RESULT:" + $role + ":" + ($o | ConvertTo-Json -Depth 10 -Compress)) }

# Note: do not name this function Node - PowerShell would resolve the bare
# command `node` back to the function and recurse until the call depth overflows.
$nodeExe = (Get-Command node -CommandType Application | Select-Object -First 1).Source
function RunNode([string[]]$a) {
  $o = & $nodeExe (Join-Path $PWD 'test\measure.js') @a 2>&1
  return (($o | ForEach-Object { "$_" }) -join "`n")
}
function Measure-Cmd([string[]]$a) {
  $raw = RunNode $a
  Log ("measure " + ($a -join ' ') + " -> " + ($raw -replace "\s+", ' '))
  try { return ($raw | ConvertFrom-Json) } catch { return [pscustomobject]@{ error = $raw } }
}
function CpuSeconds {
  $s = (Get-Process -Name 'Ics Desk' -ErrorAction SilentlyContinue | Measure-Object -Property CPU -Sum).Sum
  if ($null -eq $s) { return 0 } else { return [double]$s }
}

try {
  # ---- 1. locate the app
  $cand = @(Get-ChildItem -Path $env:RUNNER_TEMP -Recurse -Filter 'Ics Desk.exe' -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match 'win-unpacked' })
  if ($exe -and (Test-Path $exe)) { $exePath = $exe }
  elseif ($cand.Count) { $exePath = $cand[0].FullName }
  else { throw 'no packaged Ics Desk.exe found under RUNNER_TEMP' }
  $result.exe = $exePath
  Log "exe: $exePath"

  # ---- 2. seed identity + server + ICE list (no BOM: the app parses this with JSON.parse)
  $ud = Join-Path $env:APPDATA 'Ics Desk'
  New-Item -ItemType Directory -Force -Path $ud | Out-Null
  $cfg = Get-Content -Raw (Join-Path $PWD 'app\config.json') | ConvertFrom-Json
  $store = [ordered]@{
    id = $myId; secret = $mySec; server = $server
    ice = $cfg.ice; contacts = @(); name = "runner-$role"; theme = 'light'
  }
  $json = $store | ConvertTo-Json -Depth 6
  [System.IO.File]::WriteAllText((Join-Path $ud 'ics-desk.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
  $result.storePath = (Join-Path $ud 'ics-desk.json')
  Log "store seeded for $myId"

  # ---- 3. launch
  $p = Start-Process -FilePath $exePath -ArgumentList @("--remote-debugging-port=$port", '--enable-logging', '--v=0') -PassThru
  $result.pid = $p.Id
  $up = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 2
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 3 | Out-Null; $up = $true; break } catch {}
  }
  $result.devtoolsUp = $up
  Log "devtools up: $up"
  if (-not $up) { throw 'app never exposed the devtools endpoint' }
  Start-Sleep -Seconds 3
  $result.stateAfterLaunch = (Measure-Cmd @("$port", 'state'))

  # ---- 4. wait until both peers are registered on the signaling server
  $online = 0
  $healthOk = $false
  for ($i = 0; $i -lt 150; $i++) {
    try {
      $h = Invoke-RestMethod -Uri "$server/health" -TimeoutSec 5
      $online = [int]$h.online
      $healthOk = $true
      if ($online -ge 2) { break }
    } catch { Log "health failed: $_" }
    Start-Sleep -Seconds 2
  }
  $result.healthOk = $healthOk
  $result.onlineAtConnect = $online
  Log "signaling online peers: $online"
  if ($online -lt 2) { throw "only $online peer(s) registered on the signaling server" }

  Start-Sleep -Seconds 2

  if ($role -eq 'host') {
    # ---- 5a. accept the permission dialog
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $dlg = $null
    $deadline = (Get-Date).AddSeconds(150)
    $rootEl = [System.Windows.Automation.AutomationElement]::RootElement
    while ((Get-Date) -lt $deadline -and -not $dlg) {
      $kids = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($k in $kids) {
        try { $nm = $k.Current.Name; $cn = $k.Current.ClassName } catch { continue }
        if ($cn -eq '#32770' -and $nm -like '*Ics*') { $dlg = $k; break }
      }
      if (-not $dlg) { Start-Sleep -Milliseconds 700 }
    }
    $result.permissionDialogAppeared = [bool]$dlg
    if ($dlg) {
      $result.dialogTitle = $dlg.Current.Name
      $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
      $btns = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
      $names = @(); foreach ($b in $btns) { $names += $b.Current.Name }
      $result.dialogButtons = $names
      Log ("dialog buttons: " + ($names -join ' | '))
      $invoked = $false
      if ($btns.Count -ge 1) {
        try {
          $pat = $btns[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $pat.Invoke(); $invoked = $true; $result.invokedButton = $btns[0].Current.Name
        } catch { Log "invoke failed: $_" }
      }
      if (-not $invoked) { [System.Windows.Forms.SendKeys]::SendWait('{TAB}{ENTER}'); $result.invokedButton = 'keyboard-fallback' }
      Log "accepted via: $($result.invokedButton)"
    } else {
      Log 'no permission dialog within 150s'
    }
  } else {
    # ---- 5b. connect to the host
    $c = Measure-Cmd @("$port", 'connect', $peerId)
    $result.connectCall = $c
    Start-Sleep -Seconds 5
    $result.stateAfterConnect = (Measure-Cmd @("$port", 'state'))
    # the host may still have been accepting: retry once if the request failed
    if ($result.stateAfterConnect.peerId -eq $null) {
      Log 'peer id cleared after connect (server rejected); retrying once'
      Start-Sleep -Seconds 5
      $result.connectRetry = (Measure-Cmd @("$port", 'connect', $peerId))
    }
  }

  # ---- 6. measure the live session
  $cpu0 = CpuSeconds
  $t0 = Get-Date
  $m = Measure-Cmd @("$port", 'sample', '120', "$duration", '2000')
  $elapsed = ((Get-Date) - $t0).TotalSeconds
  $cpu1 = CpuSeconds
  $result.cpuSeconds = [math]::Round(($cpu1 - $cpu0), 2)
  $result.wallSeconds = [math]::Round($elapsed, 1)
  $result.cpuPercentOfOneCore = if ($elapsed -gt 0) { [math]::Round((($cpu1 - $cpu0) / $elapsed) * 100, 1) } else { $null }
  $result.measurement = $m
  $result.live = ($m.summary.connected -eq $true)

  $result.finalState = (Measure-Cmd @("$port", 'state'))
  $result.finishedAt = (Get-Date).ToString('o')
  Say $result
  if ($result.live) { exit 0 } else { exit 2 }
}
catch {
  $result.error = "$_"
  $result.finishedAt = (Get-Date).ToString('o')
  Log "ERROR: $_"
  Say $result
  exit 3
}
