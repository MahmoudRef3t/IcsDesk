# Full-screen animation for the host runner.
#
# A static desktop gives a screen-sharing encoder almost nothing to send, so
# frame rate and bitrate measured on it say nothing about the app. This paints
# a moving picture over the whole desktop so the host really produces frames.
#
#   powershell -File test/animate.ps1 [-Seconds 90]
param([int]$Seconds = 90)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.WindowState = 'Maximized'
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(12, 16, 28)
$form.ShowInTaskbar = $false

$state = @{ x = 0; y = 0; t = 0 }

$form.Add_Paint({
  param($sender, $e)
  $g = $e.Graphics
  $w = $form.ClientSize.Width
  $h = $form.ClientSize.Height
  if ($w -lt 2 -or $h -lt 2) { return }
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::FromArgb(12, 16, 28))

  # a large band that sweeps horizontally
  $x = [int](($state.t * 18) % ($w + 400)) - 400
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Rectangle($x, 0, 400, $h)),
    [System.Drawing.Color]::FromArgb(255, 40, 120, 220),
    [System.Drawing.Color]::FromArgb(255, 220, 60, 140),
    'Horizontal')
  $g.FillRectangle($brush, $x, 0, 400, $h)
  $brush.Dispose()

  # a bouncing disc
  $cx = [int](($w / 2) + [math]::Sin($state.t / 6) * ($w / 3))
  $cy = [int](($h / 2) + [math]::Cos($state.t / 5) * ($h / 3))
  $g.FillEllipse([System.Drawing.Brushes]::White, $cx - 60, $cy - 60, 120, 120)

  # a clock so the frame is never identical twice
  $font = New-Object System.Drawing.Font('Segoe UI', 48, [System.Drawing.FontStyle]::Bold)
  $g.DrawString((Get-Date).ToString('HH:mm:ss.fff'), $font, [System.Drawing.Brushes]::White, 40, 40)
  $font.Dispose()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 33           # ~30 fps
$timer.Add_Tick({
  $state.t = $state.t + 1
  $form.Invalidate()
})

$form.Add_Shown({
  $timer.Start()
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 5
  }
  $timer.Stop()
  $form.Close()
})

[System.Windows.Forms.Application]::Run($form)
