# Installs an older app, updates it from a feed on this computer, and uninstalls it.
# Usage: update.ps1, after `pnpm build`, building the program and icon.ps1, with the keys of the
# engine's test/update-key.mjs.
$ErrorActionPreference = 'Stop'
$windows = Resolve-Path "$PSScriptRoot\.."
$work = Join-Path $env:TEMP "tippi-update-$PID"
New-Item -ItemType Directory $work | Out-Null
$env:TIPPI_HOME = "$work\data"
New-Item -ItemType Directory $env:TIPPI_HOME | Out-Null
New-Item "$env:TIPPI_HOME\setup-asked" | Out-Null
$env:UPDATES_URL = $env:TIPPI_UPDATES_URL = 'http://127.0.0.1:38210/'
$installed = "$env:LOCALAPPDATA\dev.tippi.tippi"
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sandbox = "HKLM:\SOFTWARE\tippi\Sandbox\$sid"

function Build([int] $Build) {
  $env:TIPPI_BUILD = $Build
  node "$windows\scripts\stage.mjs" "$work\stage$Build"
  if ($LASTEXITCODE) { throw "Build $Build could not be staged" }
  & "$windows\scripts\installer.ps1" "$work\stage$Build" "$work\app$Build" "0.0.$Build"
}

try {
  Build 1
  Build 4
  Set-Content "$work\broken.nupkg" 'not a package'

  $setup = Start-Process "$work\app1\tippi-setup.exe" '--silent' -PassThru -Wait
  if ($setup.ExitCode) { throw "Setup ended with $($setup.ExitCode)" }
  if (-not (Test-Path "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\tippi.lnk")) { throw 'No Start menu entry' }

  node "$windows\..\engine\test\update-app.mjs" win32-x64 "$work\stage4" "$work\app4\tippi.nupkg" `
    "$work\broken.nupkg" -- "$installed\current\tippi.exe"
  if ($LASTEXITCODE) { throw 'The updates failed' }

  # Commands still run sandboxed from the app's new folder, with tippi's window open.
  $helper = "$installed\current\engine\tippi-sandbox.exe"
  & $helper setup $sid
  Set-Content "$work\settings.txt" "--read`n$installed\current\engine`n--home`n$env:USERPROFILE"
  # Through Node and pipes, as the engine does: a command can't use this window's console.
  $run = 'const [helper, ...args] = process.argv.slice(1);' +
    'process.exit(require("child_process").spawnSync(helper, args).status)'
  node -e $run $helper run "$work\settings.txt" '--' "$env:SystemRoot\System32\cmd.exe" /c 'exit 7'
  if ($LASTEXITCODE -ne 7) { throw "The sandbox ended with $LASTEXITCODE" }

  $uninstall = Start-Process "$installed\Update.exe" 'uninstall --silent' -PassThru -Wait
  if ($uninstall.ExitCode) { throw "Uninstall ended with $($uninstall.ExitCode)" }
  if (Test-Path "$installed\current") { throw 'The app is still there' }
  if (Test-Path $sandbox) { throw 'The sandbox accounts are still there' }
  if (Test-Path 'HKCU:\Software\Classes\tippi') { throw 'tippi: links still go to the app' }
  if (-not (Test-Path "$env:TIPPI_HOME\engine.db")) { throw 'The chats and projects are gone' }
  Write-Output 'ok: it uninstalls, and keeps chats and projects'
}
finally {
  Get-Process tippi -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-Content "$env:TIPPI_HOME\logs\*.log" -ErrorAction SilentlyContinue
  Get-ChildItem $installed, $env:TEMP, "$env:LOCALAPPDATA\velopack" -Filter '*elopack*.log' -Recurse -Depth 1 -ErrorAction SilentlyContinue |
    ForEach-Object { Get-Content $_ -Tail 80 }
}
exit 0
