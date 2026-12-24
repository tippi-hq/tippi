# Starts the staged app as a user would and checks that its real engine and page come up.
# Usage: smoke.ps1 <app-folder> <screenshot.png>
param([Parameter(Mandatory)] [string] $App, [Parameter(Mandatory)] [string] $Screen)
$ErrorActionPreference = 'Stop'
$env:TIPPI_HOME = Join-Path $env:TEMP "tippi-smoke-$PID"
$log = Join-Path $env:TIPPI_HOME 'logs\engine.log'
$tippi = Start-Process (Resolve-Path "$App\tippi.exe") -PassThru
try {
  $deadline = (Get-Date).AddSeconds(60)
  while (-not ((Test-Path $log) -and (Select-String -Quiet '"event":"engine.ready"' $log))) {
    if ($tippi.HasExited -or (Get-Date) -gt $deadline) { throw 'The engine never got ready' }
    Start-Sleep -Milliseconds 500
  }
  # The page's own first requests are what it shows.
  Start-Sleep -Seconds 15
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms
  $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $picture = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
  [Drawing.Graphics]::FromImage($picture).CopyFromScreen($bounds.Location, [Drawing.Point]::Empty, $bounds.Size)
  $picture.Save((Join-Path (Get-Location) $Screen))
  if (-not (Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'")) { throw 'The page never opened' }
}
finally {
  Get-Content (Join-Path $env:TIPPI_HOME 'logs\app.log') -ErrorAction SilentlyContinue
  Get-Content $log -ErrorAction SilentlyContinue
  taskkill /PID $tippi.Id /T /F | Out-Null
}
exit 0
