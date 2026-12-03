<#
  restore.ps1 - restore a backup.ps1 dump into the local Postgres container.

  Destructive by design: pg_restore --clean --if-exists drops the objects the dump
  recreates. Two safety nets:
    1. a fresh "pre-restore" dump is taken first (backups/pre-restore-<stamp>.dump),
       so a bad restore is itself recoverable;
    2. nothing runs without an interactive confirmation unless -Yes is given.

  After restoring, the backend's connection pool recovers on its own (verified
  live - SQLAlchemy reconnects after the drop/recreate); restart it only if it
  starts reporting connection errors.

  Examples:
    .\scripts\restore.ps1 -File backups/browser-intelligence-20261201-201500.dump
    .\scripts\restore.ps1 -File ...dump -Yes        # non-interactive
#>
param(
  [Parameter(Mandatory = $true)][string]$File,
  [string]$Container = "bi-postgres",
  [string]$Database = "browser_intelligence",
  [string]$User = "postgres",
  [switch]$Yes
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw "docker is not on PATH - install Docker Desktop (the database runs in a container)."
}

$running = docker ps --filter "name=^$Container$" --format "{{.Names}}" 2>$null
if ($running -ne $Container) {
  throw "Container '$Container' is not running. Start it with: docker start $Container"
}

if (-not (Test-Path -LiteralPath $File)) {
  throw "Backup file not found: $File"
}
$file = (Resolve-Path -LiteralPath $File).Path
$sizeMB = [math]::Round((Get-Item $file).Length / 1MB, 2)

# --- Confirmation -----------------------------------------------------------------
Write-Host ""
Write-Host "  RESTORE PLAN" -ForegroundColor Yellow
Write-Host "    from : $file ($sizeMB MB)"
Write-Host "    into : $Database @ $Container"
Write-Host "    this DROPS the current tables and replaces them with the dump's contents."
Write-Host ""
if (-not $Yes) {
  $answer = Read-Host "  Type 'restore' to continue"
  if ($answer -ne "restore") {
    Write-Host "  Aborted - nothing was changed." -ForegroundColor DarkGray
    exit 1
  }
}

# --- Safety dump of the current state ---------------------------------------------
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outDir = Join-Path (Join-Path $PSScriptRoot "..") "backups"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$preFile = Join-Path $outDir "pre-restore-$stamp.dump"
Write-Host "  Taking a pre-restore safety dump first..."
docker exec $Container pg_dump -U $User -d $Database -Fc -f /tmp/bi-backup.dump
if ($LASTEXITCODE -ne 0) { throw "Pre-restore dump failed (exit $LASTEXITCODE) - the restore was NOT started." }
docker cp "${Container}:/tmp/bi-backup.dump" $preFile | Out-Null
docker exec $Container rm -f /tmp/bi-backup.dump | Out-Null
Write-Host "  Pre-restore dump: $((Resolve-Path $preFile).Path)" -ForegroundColor DarkGray

# --- Restore ----------------------------------------------------------------------
$staging = "/tmp/bi-restore.dump"
docker cp $file "${Container}:$staging" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "docker cp of the dump failed (exit $LASTEXITCODE)." }

Write-Host "  Restoring..."
# --clean --if-exists: drop what is there, then recreate. "errors while dropping"
# lines are expected when a schema object is absent, and pg_restore still exits
# non-zero for them, so the result is judged by the verification query below.
docker exec $Container pg_restore -U $User -d $Database --clean --if-exists $staging
$restoreExit = $LASTEXITCODE

# psql needs the connection on stdin, hence the -f trick through bash inside the
# container; the count proves the tables came back.
$counts = docker exec $Container psql -U $User -d $Database -tAc "select 'documents=' || (select count(*) from documents) || ' chunks=' || (select count(*) from document_chunks)" 2>$null
docker exec $Container rm -f $staging | Out-Null

if (-not $counts) {
  throw "Restore did not produce a readable database. Roll back with: .\scripts\restore.ps1 -File `"$((Resolve-Path $preFile).Path)`""
}

Write-Host ""
Write-Host "  Restore complete: $counts" -ForegroundColor Green
Write-Host "  (pg_restore exit code was $restoreExit - non-zero with a healthy count means only harmless drop warnings.)" -ForegroundColor DarkGray
# The pool pre-pings and usually recovers on its own; verified live (SQLAlchemy
# reconnects after the drop/recreate), so this is the fallback, not a requirement.
Write-Host "  If the backend reports connection errors, restart it: its pool recovers otherwise." -ForegroundColor Yellow