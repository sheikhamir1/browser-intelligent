# One-click local setup: Docker (postgres + api + frontend) + native Ollama with GPU
#
# Usage:
#   .\scripts\local-setup.ps1
#
# What it does:
#   1. Checks if Ollama is installed (opens download page if not)
#   2. Starts Ollama if not running
#   3. Pulls required models from .env (or uses defaults)
#   4. Starts 3 Docker containers (dev profile): postgres, api-dev, frontend
#   5. Points the Dockerized API at the host daemon and restarts it to pick up .env
#
# GPU: Ollama runs natively on Windows, so it gets full GPU access automatically.

param(
    [switch]$ForcePullModels
)

$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  Browser Intelligence RAG - Local Setup" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

$repoRoot = Split-Path -Parent $PSScriptRoot

# ---------------------------------------------------------------------------
# 1. Check Ollama installation
# ---------------------------------------------------------------------------
Write-Host "[1/5] Checking Ollama installation..." -ForegroundColor Cyan

$ollamaCmd = Get-Command ollama -ErrorAction SilentlyContinue

if (-not $ollamaCmd) {
    Write-Host "  Ollama is NOT installed." -ForegroundColor Red
    Write-Host "  Opening download page..." -ForegroundColor Yellow
    Start-Process "https://ollama.ai/download"
    Write-Host ""
    Write-Host "  Please install Ollama, then run this script again." -ForegroundColor Yellow
    Write-Host ""
    exit 1
}

Write-Host "  Ollama found: $($ollamaCmd.Source)" -ForegroundColor Green

# ---------------------------------------------------------------------------
# 2. Start Ollama if not running
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "[2/5] Checking Ollama service..." -ForegroundColor Cyan

$ollamaRunning = $false
try {
    $response = Invoke-RestMethod -Uri "http://localhost:11434/api/version" -Method Get -TimeoutSec 2 -ErrorAction Stop
    Write-Host "  Ollama is running (version: $($response.version))" -ForegroundColor Green
    $ollamaRunning = $true
}
catch {
    Write-Host "  Ollama is not running. Starting it..." -ForegroundColor Yellow
    Start-Process -FilePath "ollama" -ArgumentList "serve" -WindowStyle Hidden
    Start-Sleep -Seconds 3
    
    try {
        $response = Invoke-RestMethod -Uri "http://localhost:11434/api/version" -Method Get -TimeoutSec 5 -ErrorAction Stop
        Write-Host "  Ollama started (version: $($response.version))" -ForegroundColor Green
        $ollamaRunning = $true
    }
    catch {
        Write-Host ""
        Write-Host "  ERROR: Failed to start Ollama automatically." -ForegroundColor Red
        Write-Host "  Please start it manually with: ollama serve" -ForegroundColor Yellow
        Write-Host "  Then run this script again." -ForegroundColor Yellow
        Write-Host ""
        exit 1
    }
}

# ---------------------------------------------------------------------------
# 2b. Detect Ollama model storage location
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "[2b/5] Detecting Ollama model storage..." -ForegroundColor Cyan

$ollamaModelsPath = $env:OLLAMA_MODELS

# Try to detect from Ollama desktop app config (common custom locations)
$possibleConfigPaths = @(
    "$env:APPDATA\Ollama\settings.json",
    "$env:LOCALAPPDATA\Ollama\settings.json",
    "$env:APPDATA\Ollama\config.json"
)

foreach ($configPath in $possibleConfigPaths) {
    if (Test-Path $configPath) {
        try {
            $config = Get-Content $configPath -Raw | ConvertFrom-Json
            if ($config.modelPath -and (Test-Path $config.modelPath)) {
                $ollamaModelsPath = $config.modelPath
                Write-Host "  Found model path from Ollama config: $ollamaModelsPath" -ForegroundColor Green
                break
            }
        }
        catch {
            # Ignore parse errors, fall back to other methods
        }
    }
}

# If still not set, check common custom locations
if (-not $ollamaModelsPath) {
    $commonPaths = @(
        "D:\Coding\Ollama Models",
        "D:\Ollama Models",
        "$env:USERPROFILE\Documents\Ollama Models"
    )
    
    foreach ($path in $commonPaths) {
        if (Test-Path $path) {
            $ollamaModelsPath = $path
            Write-Host "  Found existing model folder: $ollamaModelsPath" -ForegroundColor Green
            break
        }
    }
}

if ($ollamaModelsPath) {
    $env:OLLAMA_MODELS = $ollamaModelsPath
    Write-Host "  Models will be stored in: $ollamaModelsPath" -ForegroundColor Gray
}
else {
    Write-Host "  Using default model location" -ForegroundColor Gray
}

# ---------------------------------------------------------------------------
# 3. Read models from .env
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "[3/6] Reading models from .env..." -ForegroundColor Cyan

$envPath = Join-Path $repoRoot ".env"
if (-not (Test-Path $envPath)) {
    Write-Host "  ERROR: .env file not found." -ForegroundColor Red
    Write-Host "  Copy .env.example to .env and configure it first:" -ForegroundColor Yellow
    Write-Host "    copy .env.example .env" -ForegroundColor Gray
    Write-Host ""
    exit 1
}

$envContent = Get-Content $envPath
$llmModel = ""
$embeddingModel = ""
$llmProvider = ""
$embeddingProvider = ""

foreach ($line in $envContent) {
    if ($line -match "^OLLAMA_LLM_MODEL=(.+)$") { $llmModel = $matches[1].Trim().Trim('"').Trim("'") }
    if ($line -match "^OLLAMA_EMBEDDING_MODEL=(.+)$") { $embeddingModel = $matches[1].Trim().Trim('"').Trim("'") }
    if ($line -match "^LLM_PROVIDER=(.+)$") { $llmProvider = $matches[1].Trim().Trim('"').Trim("'") }
    if ($line -match "^EMBEDDING_PROVIDER=(.+)$") { $embeddingProvider = $matches[1].Trim().Trim('"').Trim("'") }
}

# Apply defaults if not set
if (-not $llmModel) { $llmModel = "llama3.1:8b" }
if (-not $embeddingModel) { $embeddingModel = "nomic-embed-text" }
if (-not $llmProvider) { $llmProvider = "gemini" }
if (-not $embeddingProvider) { $embeddingProvider = "gemini" }

Write-Host "  LLM provider:      $llmProvider" -ForegroundColor White
Write-Host "  Embedding provider: $embeddingProvider" -ForegroundColor White

if ($llmProvider -eq "ollama") {
    Write-Host "  LLM model:         $llmModel" -ForegroundColor White
}
if ($embeddingProvider -eq "ollama") {
    Write-Host "  Embedding model:   $embeddingModel" -ForegroundColor White
}

# ---------------------------------------------------------------------------
# 4. Pull models if needed
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "[4/6] Checking Ollama models..." -ForegroundColor Cyan

# Get list of installed models
$installedModels = @()
try {
    $tags = Invoke-RestMethod -Uri "http://localhost:11434/api/tags" -Method Get -TimeoutSec 5
    $installedModels = $tags.models | ForEach-Object { $_.name }
}
catch {
    Write-Host "  WARNING: Could not fetch installed models list" -ForegroundColor Yellow
}

Write-Host "  Installed: $($installedModels -join ', ')" -ForegroundColor Gray

if ($llmProvider -eq "ollama") {
    Write-Host "  Pulling LLM model '$llmModel'..." -ForegroundColor Yellow
    & ollama pull $llmModel
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  ERROR: Failed to pull LLM model" -ForegroundColor Red
        exit 1
    }
    Write-Host "  LLM model ready" -ForegroundColor Green
}

if ($embeddingProvider -eq "ollama") {
    Write-Host "  Pulling embedding model '$embeddingModel'..." -ForegroundColor Yellow
    & ollama pull $embeddingModel
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  ERROR: Failed to pull embedding model" -ForegroundColor Red
        exit 1
    }
    Write-Host "  Embedding model ready" -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# 5. Start Docker containers (dev profile: hot-reload api + vite)
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "[5/6] Starting Docker containers..." -ForegroundColor Cyan

Set-Location $repoRoot

# The Dockerized API reaches natively-running Ollama via the host gateway. The old
# docker-compose.local.yml override was folded into docker-compose.yml, so this .env
# key is the supported way to point the API at the host daemon.
$ollamaBaseUrl = "http://host.docker.internal:11434"
$envLines = Get-Content $envPath
if (-not ($envLines -match "^\s*OLLAMA_BASE_URL\s*=")) {
    Add-Content -Path $envPath -Value ""
    Add-Content -Path $envPath -Value "# Dockerized API -> native Ollama on the host"
    Add-Content -Path $envPath -Value "OLLAMA_BASE_URL=$ollamaBaseUrl"
    Write-Host "  Added OLLAMA_BASE_URL=$ollamaBaseUrl to .env" -ForegroundColor Gray
}

& docker compose --profile dev up -d --build postgres api-dev frontend
if ($LASTEXITCODE -ne 0) {
    Write-Host "  ERROR: Docker Compose failed" -ForegroundColor Red
    exit 1
}

Write-Host "  Recreating the API container so it re-reads .env..." -ForegroundColor Gray
docker compose up -d --force-recreate api-dev

# ---------------------------------------------------------------------------
# 6. Done
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "========================================" -ForegroundColor Green
Write-Host "  Setup Complete!" -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Green
Write-Host ""
Write-Host "  Frontend (Docker dev):  http://localhost:5176" -ForegroundColor Cyan
Write-Host "  API (Docker dev):       http://localhost:8004" -ForegroundColor Cyan
Write-Host "  Health:                 http://localhost:8004/api/health" -ForegroundColor Cyan
Write-Host "  Postgres:               http://localhost:5436 (shared Docker container, also used by native runs)" -ForegroundColor Cyan
Write-Host ""
Write-Host "  Ollama is running natively with GPU access." -ForegroundColor Green
Write-Host "  Docker containers have live-reload enabled (dev profile)." -ForegroundColor Gray
Write-Host ""
Write-Host "  To stop: docker compose --profile dev down" -ForegroundColor Gray
Write-Host ""
