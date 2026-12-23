param(
  [string]$OutDir = "",
  [string]$Version = "0.2.0",
  [string]$ServerUrl = "https://drive.whagons.com/cubby"
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if (-not $OutDir) {
  $OutDir = Join-Path $Root "dist\windows"
}

Push-Location $Root
try {
  cargo build --release -p cubby --bin whagons-drive
} finally {
  Pop-Location
}

$Stage = Join-Path $OutDir "WhagonsDrive-$Version-windows-x86_64"
if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path $Stage | Out-Null

Copy-Item (Join-Path $Root "target\release\whagons-drive.exe") (Join-Path $Stage "whagons-drive.exe")
@"
server_url = "$ServerUrl"
app_name = "Whagons Drive"
"@ | Set-Content -Encoding UTF8 (Join-Path $Stage "config.toml")

$Zip = Join-Path $OutDir "whagons-drive-windows-x64.zip"
if (Test-Path $Zip) { Remove-Item -Force $Zip }
Compress-Archive -Path "$Stage\*" -DestinationPath $Zip
Write-Host "Built $Zip"
