<#
  backup.ps1 - timestamped pg_dump of the local Postgres container.

  Why docker exec: the dump runs with the container's own pg_dump, so the server
  version always matches (nothing to install on the host) and the credentials
  stay inside the container instead of inside a script.

  Output: backups/browser-intelligence-<yyyyMMdd-HHMMss>.dump  (custom format,
  compressed; restore with scripts/restore.ps1 or pg_restore).

  Examples:
    .\scripts\backup.ps1                  # dump + keep the newest 7
    .\scripts\backup.ps1 -Keep 30         # monthly cadence
#>
param(
  [string]$Container = "bi-postgres",
  [string]$Database = "browser_intelligence",
  [string]$User = "postgres",
  [int]$Keep = 7,
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Write-Step([string]$Message) {
  if (-not $Quiet) { Write-Host "  $Message" }
}

# --- Preconditions ----------------------------------------------------------------
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw "docker is not on PATH - install Docker Desktop (the database runs in a container)."
}

$running = docker ps --filter "name=^$Container$" --format "{{.Names}}" 2>$null
if ($running -ne $Container) {
  throw "Container '$Container' is not running. Start it with: docker start $Container"
}

# The dump is staged inside the container because pg_dump must write somewhere:
# /tmp is always available in the pgvector image.
$staging = "/tmp/bi-backup.dump"

# --- Dump -------------------------------------------------------------------------
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outDir = Join-Path (Join-Path $PSScriptRoot "..") "backups"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$outFile = Join-Path $outDir "browser-intelligence-$stamp.dump"

Write-Step "Dumping '$Database' from container '$Container'..."
docker exec $Container pg_dump -U $User -d $Database -Fc -f $staging
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed (exit $LASTEXITCODE)." }

docker cp "${Container}:$staging" $outFile | Out-Null
if ($LASTEXITCODE -ne 0) { throw "docker cp failed (exit $LASTEXITCODE)." }
docker exec $Container rm -f $staging | Out-Null

# --- Verify -----------------------------------------------------------------------
$size = (Get-Item $outFile).Length
if ($size -lt 1024) {
  Remove-Item $outFile -Force
  throw "Dump looks empty ($size bytes) - refusing to keep it. Is the database initialised?"
}
$mb = [math]::Round($size / 1MB, 2)

# --- Retention --------------------------------------------------------------------
$all = Get-ChildItem -Path $outDir -Filter "browser-intelligence-*.dump" | Sort-Object LastWriteTime -Descending
$stale = $all | Select-Object -Skip $Keep
if ($stale) {
  $stale | Remove-Item -Force
  Write-Step "Retention: removed $($stale.Count) backup(s) older than the newest $Keep."
}

$printable = (Resolve-Path $outFile).Path
if (-not $Quiet) {
  # @() so an empty retention set reads as 0 rather than nothing under StrictMode.
  $remaining = @($all).Count - @($stale).Count
  Write-Host ""
  Write-Host "  Backup written: $printable ($mb MB)" -ForegroundColor Green
  Write-Host "  Total backups: $remaining in $((Resolve-Path $outDir).Path)" -ForegroundColor DarkGray
  Write-Host "  Restore with:  .\scripts\restore.ps1 -File `"$printable`"" -ForegroundColor DarkGray
}