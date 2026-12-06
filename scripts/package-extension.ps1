<#
.SYNOPSIS
  Package the Chrome extension into dist/browser-intelligence-extension.zip
  for Web Store upload or sideloading (U-EXT-04).
#>
$ErrorActionPreference = "Stop"

$repoRoot = Split-Path $PSScriptRoot -Parent
$extDir = Join-Path $repoRoot "extension"
$distDir = Join-Path $repoRoot "dist"
$zipPath = Join-Path $distDir "browser-intelligence-extension.zip"

if (-not (Test-Path -LiteralPath (Join-Path $extDir "manifest.json"))) {
  throw "extension/manifest.json not found under $extDir"
}

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

# Stage a clean copy (no tests, no VCS/OS droppings) so the zip root IS the
# extension folder - the Web Store expects manifest.json at the zip root.
$staging = Join-Path $env:TEMP "browser-intelligence-extension-package"
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
Copy-Item -LiteralPath $extDir -Destination $staging -Recurse
Remove-Item -LiteralPath (Join-Path $staging "tests") -Recurse -Force -ErrorAction SilentlyContinue

Compress-Archive -LiteralPath $staging -DestinationPath $zipPath -Force
Remove-Item -LiteralPath $staging -Recurse -Force

Write-Host "Packaged: $zipPath"
