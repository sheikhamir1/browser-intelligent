# Docker stack launcher with automatic free-port selection (Windows host).
#
# Rule (AGENTS.md): never kill a process to free a port. Instead, if the base
# host port is busy, increment by 1 and retry until a port is free:
#   3002 busy -> 3003 -> 3004 -> ... until free.
# If this stack is already running, its existing published port is reused so
# repeated runs do not drift to a new port.
#
# Docker cannot express "base+1 until free" natively (the closest is a fixed
# range like "127.0.0.1:3000-3010:3000", which may pick 3047 before 3000), so
# this wrapper probes Windows and passes the chosen port through the env vars
# the compose file already reads (WEB_PORT, BACKEND_PORT, FRONTEND_PORT, MOCK_*).
#
# Usage:
#   .\scripts\docker-up.ps1                 # production (web on 3002+)
#   .\scripts\docker-up.ps1 -Mode dev       # hot-reload dev (api-dev host 8004+, vite 5176+)
#   .\scripts\docker-up.ps1 -Mode mock      # disposable clone (8004/3004/15434+)
#   .\scripts\docker-up.ps1 -NoBuild        # skip image rebuild
#   .\scripts\docker-up.ps1 -NoOpen         # do not open the browser
#   .\scripts\docker-up.ps1 -DryRun         # print the plan + ports, start nothing

[CmdletBinding()]
param(
    [ValidateSet('prod', 'dev', 'mock')]
    [string]$Mode = 'prod',

    [switch]$NoBuild,
    [switch]$NoOpen,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $RepoRoot

function Test-LoopbackPortFree {
    param([Parameter(Mandatory)][int]$Port)

    $listener = $null
    try {
        # Bind the wildcard, not just 127.0.0.1: on Windows a wildcard bind fails
        # if *anything* already owns the port on any interface, which is stricter
        # than Docker's loopback publish and avoids false "free" reports.
        $addr = [System.Net.IPAddress]::Any
        $listener = New-Object System.Net.Sockets.TcpListener($addr, $Port)
        # SO_EXCLUSIVEADDRUSE: without this .NET sets SO_REUSEADDR on Windows and
        # the bind would wrongly succeed even while another process owns the port.
        $listener.ExclusiveAddressUse = $true
        $listener.Start()
        return $true
    }
    catch {
        return $false
    }
    finally {
        if ($null -ne $listener) {
            try { $listener.Stop() } catch { }
        }
    }
}

function Find-FreePort {
    param(
        [Parameter(Mandatory)][int]$Start,
        [int]$Max = 500
    )

    $end = [Math]::Min($Start + $Max, 65535)
    for ($p = $Start; $p -lt $end; $p++) {
        if (Test-LoopbackPortFree -Port $p) {
            return $p
        }
    }
    throw "No free loopback port found in $Start..$($end - 1). " +
          "Set the matching env var explicitly, or use a Docker random port " +
          "('127.0.0.1::3002')."
}

function Get-RunningHostPort {
    param(
        [string[]]$ComposeArgs,
        [Parameter(Mandatory)][string]$Service,
        [Parameter(Mandatory)][int]$ContainerPort
    )

    $out = $null
    try {
        $out = & docker compose @ComposeArgs port $Service $ContainerPort 2>$null
    }
    catch {
        return $null
    }

    if (-not $out) { return $null }
    $line = [string]($out | Select-Object -First 1)
    $line = $line.Trim()
    if ($line -match ':(\d+)$') {
        return [int]$Matches[1]
    }
    return $null
}

# --- mode configuration -----------------------------------------------------
# Each probe: Env (compose var), Service (compose service), ContainerPort,
# Base (first candidate host port).

switch ($Mode) {
    'prod' {
        $composeArgs = @('-f', 'docker-compose.yml')
        $probes = @(
            [pscustomobject]@{ Env = 'WEB_PORT'; Service = 'web'; ContainerPort = 3002; Base = 3002 }
        )
        $primaryEnv = 'WEB_PORT'
        $primaryLabel = 'App'
        $extraServices = @()
    }
    'dev' {
        $composeArgs = @('-f', 'docker-compose.yml', '--profile', 'dev')
        $probes = @(
            [pscustomobject]@{ Env = 'API_DEV_PORT'; Service = 'api-dev'; ContainerPort = 8003; Base = 8004 },
            [pscustomobject]@{ Env = 'FRONTEND_PORT'; Service = 'frontend'; ContainerPort = 5176; Base = 5176 }
        )
        $primaryEnv = 'FRONTEND_PORT'
        $primaryLabel = 'Frontend'
        $extraServices = @('postgres', 'api-dev', 'frontend')
    }
    'mock' {
        $composeArgs = @('-p', 'bi-mock', '-f', 'docker-compose.mock.yml')
        $probes = @(
            [pscustomobject]@{ Env = 'MOCK_API_PORT'; Service = 'api'; ContainerPort = 8003; Base = 8004 },
            [pscustomobject]@{ Env = 'MOCK_WEB_PORT'; Service = 'web'; ContainerPort = 3002; Base = 3004 },
            [pscustomobject]@{ Env = 'MOCK_PG_PORT'; Service = 'postgres'; ContainerPort = 5432; Base = 15434 }
        )
        $primaryEnv = 'MOCK_WEB_PORT'
        $primaryLabel = 'App'
        $extraServices = @()
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.env'))) {
    throw "No .env at repo root. Create it once: Copy-Item .env.example .env"
}

# --- resolve ports ----------------------------------------------------------
Write-Host "Resolving free host ports ($Mode) ..." -ForegroundColor Cyan

$resolved = @{}
foreach ($probe in $probes) {
    $reuse = Get-RunningHostPort -ComposeArgs $composeArgs -Service $probe.Service -ContainerPort $probe.ContainerPort
    if ($null -ne $reuse) {
        $port = $reuse
        Write-Host ("  {0,-16} {1,5}  (already running - reusing)" -f $probe.Env, $port) -ForegroundColor DarkGray
    }
    else {
        $port = Find-FreePort -Start $probe.Base
        Write-Host ("  {0,-16} {1,5}  (base {2})" -f $probe.Env, $port, $probe.Base)
    }

    Set-Item -Path ("Env:" + $probe.Env) -Value ([string]$port)
    $resolved[$probe.Env] = $port
}

$primaryPort = $resolved[$primaryEnv]
$primaryUrl = "http://localhost:$primaryPort"

$upArgs = @('compose') + $composeArgs + @('up', '-d', '--force-recreate')
if (-not $NoBuild) { $upArgs += '--build' }
if ($extraServices.Count -gt 0) { $upArgs += $extraServices }

# --- start the stack --------------------------------------------------------
if ($DryRun) {
    Write-Host ""
    Write-Host "[DryRun] Would run: docker $($upArgs -join ' ')" -ForegroundColor Yellow
    Write-Host "[DryRun] Would open: $primaryUrl" -ForegroundColor Yellow
    Pop-Location
    return
}

Write-Host ""
Write-Host "Running: docker $($upArgs -join ' ')" -ForegroundColor Cyan

# Remove any stale containers from previous manual runs so compose can recreate them.
foreach ($stale in @('bi-postgres', 'bi-api', 'bi-web')) {
    $null = & docker rm -f $stale 2>$null
}

& docker @upArgs
if ($LASTEXITCODE -ne 0) {
    throw ("docker compose up failed (exit $LASTEXITCODE). If a port was taken " +
           "between probing and binding, just re-run this script - it will pick " +
           "the next free port. Do not kill the other process.")
}

# --- report -----------------------------------------------------------------
Write-Host ""
foreach ($probe in $probes) {
    $label =
        switch ($probe.Env) {
            'API_DEV_PORT' { 'API (dev)' }
            'MOCK_API_PORT' { 'API' }
            'MOCK_PG_PORT' { 'Postgres' }
            default { $primaryLabel }
        }
    $color = if ($probe.Env -eq $primaryEnv) { 'Green' } else { 'Gray' }
    Write-Host ("  {0,-9} http://localhost:{1}" -f $label, $resolved[$probe.Env]) -ForegroundColor $color
}

if ($Mode -eq 'dev') {
    Write-Host "  (Vite proxies /api to the dev API; open the Frontend URL.)" -ForegroundColor DarkGray
}
elseif ($Mode -eq 'prod') {
    Write-Host "  (App, /api, and /docs are all served from the App port.)" -ForegroundColor DarkGray
}
elseif ($Mode -eq 'mock') {
    Write-Host "  (Mock clone - throwaway data. Open the App URL.)" -ForegroundColor DarkGray
}

if (-not $NoOpen) {
    Start-Process $primaryUrl
}

$primaryProbe = $probes | Where-Object { $_.Env -eq $primaryEnv } | Select-Object -First 1
$displayCompose = if ($Mode -eq 'mock') { 'docker compose -p bi-mock -f docker-compose.mock.yml' } else { 'docker compose' }
Write-Host ""
Write-Host ("Chosen port is also visible via: {0} port {1} {2}" -f `
        $displayCompose, $primaryProbe.Service, $primaryProbe.ContainerPort) -ForegroundColor DarkGray

Pop-Location
