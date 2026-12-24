# Packs the staged app with Velopack: Setup.exe, which installs it for the user who runs it, and the
# package its updater puts in place of an older app.
# Usage: installer.ps1 <stage> <out-dir> [version], after stage.mjs. Makes tippi-setup.exe and
# tippi.nupkg. The version is the stage's own.
param([Parameter(Mandatory)] [string] $Stage, [Parameter(Mandatory)] [string] $Out, [string] $Version)
$ErrorActionPreference = 'Stop'
if (-not $Version) { $Version = (Get-Content "$Stage\build.json" | ConvertFrom-Json).version }
$Stage = Resolve-Path $Stage
Remove-Item -Recurse -Force $Out -ErrorAction SilentlyContinue
$Out = New-Item -ItemType Directory -Force $Out
$icon = Resolve-Path "$PSScriptRoot\..\build\icon\tippi.ico"
Push-Location "$PSScriptRoot\.."
try {
  dotnet tool restore
  if ($LASTEXITCODE) { throw 'Velopack could not be installed' }
  # The app talks to Velopack's updater itself (AppUpdate.cs), so it has none of its library. The
  # engine downloads whole packages, so it needs no deltas.
  # The ID is the folder it installs to, beside tippi's data, and what notifications go by.
  dotnet vpk pack --packId dev.tippi.tippi --aumid dev.tippi.tippi --packVersion $Version `
    --packTitle tippi --packAuthors tippi --packDir $Stage --mainExe tippi.exe --icon $icon `
    --runtime win10.0.17763-x64 --framework webview2 --shortcuts StartMenuRoot `
    --delta None --noPortable --skipVeloAppCheck --outputDir $Out
  if ($LASTEXITCODE) { throw 'Velopack could not pack the app' }
}
finally { Pop-Location }
Move-Item "$Out\*-Setup.exe" "$Out\tippi-setup.exe"
Move-Item "$Out\*-full.nupkg" "$Out\tippi.nupkg"
